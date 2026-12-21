import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  defineActionType,
  ExecuteError,
  Executor,
  executionKeyFor,
  MemoryApprovalStore,
  ProposalError,
  ProposalStore,
  Registry,
  SqliteApprovalStore,
  type ActionAdapter,
  type Adapter,
  type Approval,
  type ApprovalStore,
  type ExecuteErrorCode,
  type Principal,
  type ProviderStatus,
  type RenderRequest,
} from '../src/index.ts';

const encoder = new TextEncoder();
const PROPOSED_AT = 1_700_000_000_000;
const DECIDED_AT = PROPOSED_AT + 2 * 60_000;
const EXECUTE_AT = PROPOSED_AT + 3 * 60_000;
const TTL_MS = 10 * 60_000;

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };

// Recorded straight into the store, so the proposal it names was never proposed.
const orphan: Approval = Object.freeze({
  proposalId: 'proposal-nobody-proposed',
  revision: 1,
  digest: 'a'.repeat(64),
  approver: 'dana',
  decidedAt: DECIDED_AT,
  expiresAt: DECIDED_AT + TTL_MS,
});

function render(draft: Record<string, unknown>, target: string): Uint8Array {
  return encoder.encode(`To: ${target}\nSubject: ${String(draft.subject ?? '')}`);
}

interface Flow {
  readonly store: ApprovalStore;
  readonly executor: Executor;
  readonly clock: { now: number };

  propose(): Promise<string>;
}

function flow(adapter: ActionAdapter, store: ApprovalStore = new MemoryApprovalStore()): Flow {
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: TTL_MS,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      maxBatch: 5,
      adapter,
    }),
  ]);
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  const desk = new ApprovalDesk(registry, proposals, { now: () => DECIDED_AT });
  const clock = { now: EXECUTE_AT };

  return {
    store,
    clock,
    executor: new Executor(registry, proposals, store, { now: () => clock.now }),
    propose: async () => {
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
      return record.approvalId;
    },
  };
}

// The row a crash leaves behind: consumed and committed, with no result written for it.
async function openRow(run: Flow, startedAt = EXECUTE_AT): Promise<string> {
  const approvalId = await run.propose();
  const executionKey = await executionKeyFor(approvalId);
  await run.store.consumeAndRecordIntent(approvalId, executionKey, startedAt);
  return executionKey;
}

async function refuses(code: ExecuteErrorCode, run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ExecuteError);
    assert.equal(error.code, code);
    return true;
  });
}

test('an idempotency-key claim is read before any status query', async () => {
  let asked = 0;
  const run = flow(
    actionAdapter({
      honoursIdempotencyKey: true,
      render,
      send: async () => 'ref-1',
      queryStatus: async () => {
        asked += 1;
        return { state: 'sent', providerRef: 'ref-from-status' };
      },
    }),
  );
  const executionKey = await openRow(run);

  const resumed = await run.executor.resume(executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(asked, 0);
});

test('an adapter that claims nothing is parked, because silence is not a yes', async () => {
  let sends = 0;
  const run = flow({
    render: ({ draft, target }: RenderRequest) => render(draft, target),
    send: async () => {
      sends += 1;
      return 'ref-1';
    },
  } as unknown as ActionAdapter);
  const executionKey = await openRow(run);

  const parked = await run.executor.resume(executionKey);

  assert.equal(parked.state, 'parked');
  assert.equal(parked.blocker, 'needs-human');
  assert.equal(parked.settledAt, null);
  assert.equal(
    parked.failure,
    'email.send neither honours idempotency keys nor answers a status query',
  );
  assert.equal(sends, 0);
});

test('a resend the provider refuses settles the row as failed', async () => {
  const run = flow(
    actionAdapter({
      honoursIdempotencyKey: true,
      render,
      send: async () => {
        throw new Error('550 mailbox unavailable');
      },
    }),
  );
  const executionKey = await openRow(run);

  const failed = await run.executor.resume(executionKey);

  assert.equal(failed.state, 'failed');
  assert.equal(failed.failure, '550 mailbox unavailable');
  assert.equal(failed.settledAt, EXECUTE_AT);
  assert.equal(failed.startedAt, EXECUTE_AT);
  await refuses('not-resumable', () => run.executor.resume(executionKey));
});

test('a status query that throws something other than an Error still refuses', async () => {
  const run = flow(
    actionAdapter({
      honoursIdempotencyKey: false,
      render,
      send: async () => 'ref-1',
      queryStatus: async () => {
        throw 'the status endpoint hung up';
      },
    }),
  );
  const executionKey = await openRow(run);

  await assert.rejects(
    () => run.executor.resume(executionKey),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'status-unavailable');
      assert.match(error.message, /the status endpoint hung up/);
      return true;
    },
  );

  // Nothing was learned, so the row is left exactly as the crash left it.
  const still = await run.store.getExecution(executionKey);
  assert.equal(still.state, 'dispatching');
  assert.equal(still.settledAt, null);
  assert.equal(still.failure, null);
});

test('a not-sent answer whose resend fails replaces the timeout message', async () => {
  const run = flow(
    actionAdapter({
      honoursIdempotencyKey: false,
      render,
      send: async () => {
        throw new Error('550 mailbox unavailable');
      },
      queryStatus: async () => ({ state: 'not-sent', providerRef: null }),
    }),
  );
  const executionKey = await openRow(run);
  await run.store.recordDispatchResult(executionKey, {
    state: 'unknown',
    settledAt: null,
    failure: 'the provider did not answer within 10s',
  });

  const failed = await run.executor.resume(executionKey);

  assert.equal(failed.state, 'failed');
  assert.equal(failed.failure, '550 mailbox unavailable');
  assert.equal(failed.settledAt, EXECUTE_AT);
});

class CountingAdapter implements Adapter {
  readonly honoursIdempotencyKey = false;
  #asked = 0;

  get asked(): number {
    return this.#asked;
  }

  render(draft: Record<string, unknown>, target: string): Uint8Array {
    return render(draft, target);
  }

  async send(): Promise<string> {
    return 'ref-1';
  }

  // Reads private state, so a query called with the wrong receiver would throw here.
  async queryStatus(): Promise<ProviderStatus> {
    this.#asked += 1;
    return { state: 'not-sent', providerRef: null };
  }
}

test('a class adapter is asked as itself, not as a loose function', async () => {
  const adapter = new CountingAdapter();
  const run = flow(actionAdapter(adapter));
  const executionKey = await openRow(run);

  const resumed = await run.executor.resume(executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.providerRef, 'ref-1');
  assert.equal(adapter.asked, 1);
});

test('an open row is reconciled even after the approval it spent has expired', async () => {
  const run = flow(
    actionAdapter({ honoursIdempotencyKey: true, render, send: async () => 'ref-1' }),
  );
  const executionKey = await openRow(run);

  // An expired approval buys no new send, but a send already made still has to be settled.
  run.clock.now = DECIDED_AT + TTL_MS + 60_000;
  const resumed = await run.executor.resume(executionKey);

  assert.equal(resumed.state, 'sent');
  assert.equal(resumed.settledAt, run.clock.now);
  assert.equal(resumed.startedAt, EXECUTE_AT);
});

test('a row started exactly at the cutoff is not swept yet', async (t) => {
  const store = new SqliteApprovalStore();
  t.after(() => {
    store.close();
  });
  const run = flow(
    actionAdapter({ honoursIdempotencyKey: true, render, send: async () => 'ref-1' }),
    store,
  );
  const executionKey = await openRow(run);
  run.clock.now = EXECUTE_AT + 1_000;

  const held = await run.executor.resumeOpen({ olderThanMs: 1_000 });
  assert.equal(held.startedBefore, EXECUTE_AT);
  assert.deepEqual(held.swept, []);
  assert.equal((await store.getExecution(executionKey)).state, 'dispatching');

  const swept = await run.executor.resumeOpen({ olderThanMs: 999 });
  assert.equal(swept.startedBefore, EXECUTE_AT + 1);
  assert.equal(swept.swept.length, 1);
  assert.equal(swept.swept[0]?.executionKey, executionKey);
  assert.equal(swept.swept[0]?.execution?.state, 'sent');
  assert.equal(swept.swept[0]?.refusal, null);
});

test('an error that is not a refusal ends the sweep', async () => {
  const run = flow(
    actionAdapter({ honoursIdempotencyKey: true, render, send: async () => 'ref-1' }),
  );
  const ghost = await run.store.recordApproval(orphan);
  await run.store.consumeAndRecordIntent(ghost.approvalId, 'ghost-key', EXECUTE_AT - 1_000);
  const executionKey = await openRow(run);
  run.clock.now = EXECUTE_AT + 60_000;

  await assert.rejects(
    () => run.executor.resumeOpen({ olderThanMs: 1_000 }),
    (error: unknown) => {
      assert.ok(error instanceof ProposalError);
      assert.equal(error.code, 'unknown-proposal');
      return true;
    },
  );

  // The sweep stopped at the oldest row, so the one behind it was never touched.
  assert.equal((await run.store.getExecution(executionKey)).state, 'dispatching');
  assert.equal((await run.store.getExecution('ghost-key')).state, 'dispatching');
});
