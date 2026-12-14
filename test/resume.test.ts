import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  defineActionType,
  emailAdapter,
  ExecuteError,
  Executor,
  executionKeyFor,
  MemoryApprovalStore,
  ProposalStore,
  Registry,
  SendTimeoutError,
  StoreError,
  type ActionAdapter,
  type Adapter,
  type Principal,
  type ProviderStatus,
} from '../src/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PROPOSED_AT = 1_700_000_000_000;
const DECIDED_AT = PROPOSED_AT + 2 * 60_000;
const EXECUTE_AT = PROPOSED_AT + 3 * 60_000;

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };

interface Delivery {
  readonly idempotencyKey: string;
  readonly providerRef: string;
}

interface ProviderOptions {
  readonly timeouts?: number;
  readonly commitOnTimeout?: boolean;
}

// Commits the message and then times out: the call answers nothing although the bytes are
// already on the provider's side.
class FlakyProvider {
  readonly delivered: Delivery[] = [];
  statusAnswer: 'as-delivered' | 'unknown' | 'throw' = 'as-delivered';
  readonly #byKey = new Map<string, Delivery>();
  readonly #commitOnTimeout: boolean;
  #timeouts: number;

  constructor(options: ProviderOptions = {}) {
    this.#timeouts = options.timeouts ?? 1;
    this.#commitOnTimeout = options.commitOnTimeout ?? true;
  }

  async deliver(_bytes: Uint8Array, idempotencyKey: string): Promise<string> {
    const seen = this.#byKey.get(idempotencyKey);
    if (seen !== undefined) {
      return seen.providerRef;
    }
    if (this.#timeouts > 0) {
      this.#timeouts -= 1;
      if (this.#commitOnTimeout) {
        this.#commit(idempotencyKey);
      }
      throw new SendTimeoutError('the provider did not answer within 10s');
    }
    return this.#commit(idempotencyKey).providerRef;
  }

  async status(idempotencyKey: string): Promise<ProviderStatus> {
    if (this.statusAnswer === 'throw') {
      throw new Error('the status endpoint is unreachable');
    }
    if (this.statusAnswer === 'unknown') {
      return { state: 'unknown', providerRef: null };
    }
    const seen = this.#byKey.get(idempotencyKey);
    return seen === undefined
      ? { state: 'not-sent', providerRef: null }
      : { state: 'sent', providerRef: seen.providerRef };
  }

  #commit(idempotencyKey: string): Delivery {
    const delivery: Delivery = {
      idempotencyKey,
      providerRef: `ref-${String(this.delivered.length + 1)}`,
    };
    this.delivered.push(delivery);
    this.#byKey.set(idempotencyKey, delivery);
    return delivery;
  }
}

function render(draft: Record<string, unknown>, target: string): Uint8Array {
  return encoder.encode(`To: ${target}\nSubject: ${String(draft.subject ?? '')}`);
}

function reconcilable(provider: FlakyProvider): Adapter {
  return {
    honoursIdempotencyKey: false,
    render,
    send: async (bytes, { executionKey }) => await provider.deliver(bytes, executionKey),
    queryStatus: async (executionKey) => await provider.status(executionKey),
  };
}

function blind(provider: FlakyProvider): Adapter {
  return {
    honoursIdempotencyKey: false,
    render,
    send: async (bytes, { executionKey }) => await provider.deliver(bytes, executionKey),
  };
}

function named(name: string, detail: string): Error {
  const error = new Error(detail);
  error.name = name;
  return error;
}

function coded(code: string, detail: string): Error {
  return Object.assign(new Error(detail), { code });
}

interface Flow {
  readonly store: MemoryApprovalStore;
  readonly executor: Executor;
  readonly approvalId: string;
}

async function flow(adapter: ActionAdapter): Promise<Flow> {
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: 10 * 60_000,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      maxBatch: 5,
      adapter,
    }),
  ]);
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  const desk = new ApprovalDesk(registry, proposals, { now: () => DECIDED_AT });
  const store = new MemoryApprovalStore();

  const proposal = await proposals.propose({
    type: 'email.send',
    target: 'ops@example.com',
    draft: { subject: 'Invoice 41' },
    window: { notBefore: PROPOSED_AT, notAfter: PROPOSED_AT + 15 * 60_000 },
    proposer: 'assistant-7',
  });
  const revision = proposals.latestRevision(proposal.id);
  const record = await store.recordApproval(
    desk.approve({
      proposalId: proposal.id,
      revision: revision.number,
      digest: revision.digest,
      approver: opsLead,
    }),
  );

  return {
    store,
    executor: new Executor(registry, proposals, store, { now: () => EXECUTE_AT }),
    approvalId: record.approvalId,
  };
}

test('the execution key is derived from the approval, not drawn at random', async () => {
  const run = await flow(
    actionAdapter(emailAdapter({ provider: new FlakyProvider({ timeouts: 0 }) })),
  );

  const execution = await run.executor.execute(run.approvalId);

  assert.match(execution.executionKey, /^[0-9a-f]{64}$/);
  assert.equal(execution.executionKey, await executionKeyFor(run.approvalId));
  assert.notEqual(await executionKeyFor('approval-a'), await executionKeyFor('approval-b'));
});

test('a send that times out leaves the execution unknown, never failed', async () => {
  const provider = new FlakyProvider();
  const run = await flow(actionAdapter(emailAdapter({ provider })));

  const execution = await run.executor.execute(run.approvalId);

  assert.equal(execution.state, 'unknown');
  assert.equal(execution.settledAt, null);
  assert.equal(execution.providerRef, null);
  assert.equal(execution.blocker, null);
  assert.match(execution.failure ?? '', /did not answer/);
  assert.equal(provider.delivered.length, 1);
  assert.equal((await run.store.getApproval(run.approvalId)).consumedAt, EXECUTE_AT);

  await assert.rejects(
    () => run.executor.execute(run.approvalId),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'already-consumed');
      return true;
    },
  );
  assert.equal(provider.delivered.length, 1);
});

const timeoutShapes: Array<{ label: string; error: unknown; failure: string }> = [
  {
    label: 'a TimeoutError by name',
    error: named('TimeoutError', 'the operation timed out'),
    failure: 'the operation timed out',
  },
  {
    label: 'an AbortError by name',
    error: named('AbortError', 'this operation was aborted'),
    failure: 'this operation was aborted',
  },
  {
    label: 'a socket ETIMEDOUT',
    error: coded('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:587'),
    failure: 'connect ETIMEDOUT 10.0.0.1:587',
  },
  {
    label: 'an undici headers timeout',
    error: coded('UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error'),
    failure: 'Headers Timeout Error',
  },
  {
    label: 'an undici body timeout',
    error: coded('UND_ERR_BODY_TIMEOUT', 'Body Timeout Error'),
    failure: 'Body Timeout Error',
  },
];

for (const { label, error, failure } of timeoutShapes) {
  test(`${label} is read as unknown, so the bytes are not called lost`, async () => {
    const run = await flow(
      actionAdapter({
        honoursIdempotencyKey: true,
        render,
        send: async () => {
          throw error;
        },
      }),
    );

    const execution = await run.executor.execute(run.approvalId);

    assert.equal(execution.state, 'unknown');
    assert.equal(execution.settledAt, null);
    assert.equal(execution.failure, failure);
  });
}

const failureShapes: Array<{ label: string; error: unknown; failure: string }> = [
  {
    label: 'a socket error that is not a timeout',
    error: coded('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.1:587'),
    failure: 'connect ECONNREFUSED 10.0.0.1:587',
  },
  {
    label: 'an error whose code is not a string',
    error: Object.assign(new Error('the gateway answered 504'), { code: 504 }),
    failure: 'the gateway answered 504',
  },
  {
    label: 'a thrown string',
    error: 'the provider hung up',
    failure: 'the provider hung up',
  },
  { label: 'a thrown null', error: null, failure: 'null' },
];

for (const { label, error, failure } of failureShapes) {
  test(`${label} is a failure, because nothing says the bytes may have landed`, async () => {
    const run = await flow(
      actionAdapter({
        honoursIdempotencyKey: true,
        render,
        send: async () => {
          throw error;
        },
      }),
    );

    const execution = await run.executor.execute(run.approvalId);

    assert.equal(execution.state, 'failed');
    assert.equal(execution.settledAt, EXECUTE_AT);
    assert.equal(execution.failure, failure);
  });
}

test('a provider that deduplicates is resent under the same key', async () => {
  const provider = new FlakyProvider();
  const run = await flow(actionAdapter(emailAdapter({ provider })));
  const unknown = await run.executor.execute(run.approvalId);

  const resumed = await run.executor.resume(unknown.executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.executionKey, unknown.executionKey);
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(resumed.settledAt, EXECUTE_AT);
  assert.equal(provider.delivered.length, 1);
  assert.equal((await run.store.executionsFor(run.approvalId)).length, 1);
});

test('a provider that cannot deduplicate is asked before anything is resent', async () => {
  const provider = new FlakyProvider();
  const run = await flow(actionAdapter(reconcilable(provider)));
  const unknown = await run.executor.execute(run.approvalId);
  assert.equal(unknown.state, 'unknown');

  const resumed = await run.executor.resume(unknown.executionKey);

  assert.equal(resumed.state, 'delivered');
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(resumed.settledAt, EXECUTE_AT);
  assert.equal(provider.delivered.length, 1);
});

test('a status answer of sent without a reference still reads as delivered', async () => {
  const run = await flow(
    actionAdapter({
      honoursIdempotencyKey: false,
      render,
      send: async () => {
        throw new SendTimeoutError('the provider did not answer within 10s');
      },
      queryStatus: async (): Promise<ProviderStatus> => ({ state: 'sent', providerRef: null }),
    }),
  );
  const unknown = await run.executor.execute(run.approvalId);

  const resumed = await run.executor.resume(unknown.executionKey);

  assert.equal(resumed.state, 'delivered');
  assert.equal(resumed.providerRef, null);
  assert.equal(resumed.settledAt, EXECUTE_AT);
  // The row is settled on what the provider said, so the timeout message it replaces is gone.
  assert.equal(resumed.failure, null);
});

test('only a definite not-found resends the approved bytes', async () => {
  const provider = new FlakyProvider({ commitOnTimeout: false });
  const run = await flow(actionAdapter(reconcilable(provider)));
  const unknown = await run.executor.execute(run.approvalId);
  assert.equal(unknown.state, 'unknown');
  assert.equal(provider.delivered.length, 0);

  const resumed = await run.executor.resume(unknown.executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(provider.delivered.length, 1);
});

test('a resend that times out again leaves one row that can be resumed again', async () => {
  const provider = new FlakyProvider({ timeouts: 2, commitOnTimeout: false });
  const run = await flow(actionAdapter(emailAdapter({ provider })));
  const first = await run.executor.execute(run.approvalId);
  assert.equal(first.state, 'unknown');

  const second = await run.executor.resume(first.executionKey);
  assert.equal(second.state, 'unknown');
  assert.equal(second.settledAt, null);
  assert.equal(second.executionKey, first.executionKey);
  assert.equal(second.startedAt, first.startedAt);

  const third = await run.executor.resume(first.executionKey);
  assert.equal(third.state, 'sent');
  assert.equal(third.providerRef, 'ref-1');
  assert.equal(provider.delivered.length, 1);
  assert.equal((await run.store.executionsFor(run.approvalId)).length, 1);
});

test('a resend carries the approved bytes, not a render that moved since', async () => {
  const delivered: Uint8Array[] = [];
  let footer = '';
  const run = await flow(
    actionAdapter({
      honoursIdempotencyKey: true,
      render: (draft, target) =>
        encoder.encode(`To: ${target}\nSubject: ${String(draft.subject ?? '')}${footer}`),
      send: async (bytes) => {
        delivered.push(new Uint8Array(bytes));
        if (delivered.length === 1) {
          throw new SendTimeoutError('the provider did not answer within 10s');
        }
        return 'ref-1';
      },
    }),
  );
  const unknown = await run.executor.execute(run.approvalId);
  assert.equal(unknown.state, 'unknown');

  footer = '\nX-Footer: added after the decision';
  const resumed = await run.executor.resume(unknown.executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[1], delivered[0]);
  assert.equal(decoder.decode(delivered[1]), 'To: ops@example.com\nSubject: Invoice 41');
});

test('a row left dispatching by a crash is resumed under the same key', async () => {
  const provider = new FlakyProvider({ timeouts: 0 });
  const run = await flow(actionAdapter(emailAdapter({ provider })));
  const executionKey = await executionKeyFor(run.approvalId);
  const intent = await run.store.consumeAndRecordIntent(
    run.approvalId,
    executionKey,
    EXECUTE_AT,
  );
  assert.equal(intent?.state, 'dispatching');

  const resumed = await run.executor.resume(executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.startedAt, EXECUTE_AT);
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(provider.delivered.length, 1);
  assert.equal(provider.delivered[0]?.idempotencyKey, executionKey);
});

test('a dispatching row parked for a human carries only the reason it was parked', async () => {
  const provider = new FlakyProvider({ timeouts: 0 });
  const run = await flow(actionAdapter(blind(provider)));
  const executionKey = await executionKeyFor(run.approvalId);
  await run.store.consumeAndRecordIntent(run.approvalId, executionKey, EXECUTE_AT);

  const parked = await run.executor.resume(executionKey);

  assert.equal(parked.state, 'parked');
  assert.equal(parked.blocker, 'needs-human');
  assert.equal(parked.settledAt, null);
  assert.equal(
    parked.failure,
    'email.send neither honours idempotency keys nor answers a status query',
  );
  assert.equal(provider.delivered.length, 0);
});

test('a provider that answers unknown parks the execution for a human', async () => {
  const provider = new FlakyProvider();
  provider.statusAnswer = 'unknown';
  const run = await flow(actionAdapter(reconcilable(provider)));
  const unknown = await run.executor.execute(run.approvalId);

  const parked = await run.executor.resume(unknown.executionKey);

  assert.equal(parked.state, 'parked');
  assert.equal(parked.blocker, 'needs-human');
  assert.equal(parked.settledAt, null);
  assert.match(parked.failure ?? '', /did not answer/);
  assert.match(
    parked.failure ?? '',
    /\(email\.send answered unknown, so a resend could be a second delivery\)$/,
  );
  assert.equal(provider.delivered.length, 1);
});

test('an adapter with neither capability parks the execution for a human', async () => {
  const provider = new FlakyProvider();
  const run = await flow(actionAdapter(blind(provider)));
  const unknown = await run.executor.execute(run.approvalId);

  const parked = await run.executor.resume(unknown.executionKey);

  assert.equal(parked.state, 'parked');
  assert.equal(parked.blocker, 'needs-human');
  assert.equal(provider.delivered.length, 1);

  await assert.rejects(
    () => run.executor.resume(unknown.executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'not-resumable');
      return true;
    },
  );
  assert.equal(provider.delivered.length, 1);
});

test('a status query that cannot be reached leaves the row unknown', async () => {
  const provider = new FlakyProvider();
  provider.statusAnswer = 'throw';
  const run = await flow(actionAdapter(reconcilable(provider)));
  const unknown = await run.executor.execute(run.approvalId);

  await assert.rejects(
    () => run.executor.resume(unknown.executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'status-unavailable');
      return true;
    },
  );

  const still = await run.store.getExecution(unknown.executionKey);
  assert.equal(still.state, 'unknown');
  assert.equal(still.settledAt, null);
  assert.match(still.failure ?? '', /did not answer/);
  assert.equal(provider.delivered.length, 1);

  // Nothing was written, so the same row can be asked about again once the endpoint answers.
  provider.statusAnswer = 'as-delivered';
  const resumed = await run.executor.resume(unknown.executionKey);
  assert.equal(resumed.state, 'delivered');
  assert.equal(provider.delivered.length, 1);
});

test('a settled execution has nothing to resume', async () => {
  const provider = new FlakyProvider({ timeouts: 0 });
  const run = await flow(actionAdapter(emailAdapter({ provider })));
  const execution = await run.executor.execute(run.approvalId);
  assert.equal(execution.state, 'sent');

  await assert.rejects(
    () => run.executor.resume(execution.executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'not-resumable');
      return true;
    },
  );
  assert.equal(provider.delivered.length, 1);
});

test('a delivered row is settled as far as resume is concerned', async () => {
  const provider = new FlakyProvider();
  const run = await flow(actionAdapter(reconcilable(provider)));
  const unknown = await run.executor.execute(run.approvalId);
  const delivered = await run.executor.resume(unknown.executionKey);
  assert.equal(delivered.state, 'delivered');

  await assert.rejects(
    () => run.executor.resume(unknown.executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'not-resumable');
      return true;
    },
  );
  assert.equal(provider.delivered.length, 1);
});

test('a failed row says the provider refused, so there is nothing to reconcile', async () => {
  const run = await flow(
    actionAdapter({
      honoursIdempotencyKey: true,
      render,
      send: async () => {
        throw new Error('550 mailbox unavailable');
      },
    }),
  );
  const execution = await run.executor.execute(run.approvalId);
  assert.equal(execution.state, 'failed');

  await assert.rejects(
    () => run.executor.resume(execution.executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'not-resumable');
      return true;
    },
  );
});

test('an ordinary error is still a failure, however it is worded', async () => {
  const adapter = actionAdapter({
    honoursIdempotencyKey: true,
    render,
    send: async () => {
      throw new Error('provider timeout');
    },
  });
  const run = await flow(adapter);

  const execution = await run.executor.execute(run.approvalId);

  assert.equal(execution.state, 'failed');
  assert.equal(execution.failure, 'provider timeout');
  assert.equal(execution.settledAt, EXECUTE_AT);
});

test('an execution key the store does not hold cannot be resumed', async () => {
  const run = await flow(actionAdapter(emailAdapter({ provider: new FlakyProvider() })));

  await assert.rejects(
    () => run.executor.resume('a-key-nobody-sent'),
    (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.code, 'unknown-execution');
      return true;
    },
  );
});
