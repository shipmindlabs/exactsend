import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  defineActionType,
  executionKeyFor,
  Executor,
  MemoryApprovalStore,
  ProposalStore,
  Registry,
  SendTimeoutError,
  SqliteApprovalStore,
  type Adapter,
  type ApprovalStore,
  type Principal,
  type SendContext,
} from '../src/index.ts';

const encoder = new TextEncoder();

const APPROVER: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };

// Neither capability, so a resume that cannot be answered parks the row instead of resending.
class SilentAdapter implements Adapter {
  readonly honoursIdempotencyKey = false;
  timesOut = true;

  render(draft: Record<string, unknown>, target: string): Uint8Array {
    return encoder.encode(`${target}:${String(draft.note)}`);
  }

  async send(_bytes: Uint8Array, context: SendContext): Promise<string | null> {
    if (this.timesOut) {
      throw new SendTimeoutError('the provider did not answer in time');
    }
    return `ref-${context.executionKey.slice(0, 8)}`;
  }
}

function harness(store: ApprovalStore) {
  const adapter = new SilentAdapter();
  const registry = new Registry([
    defineActionType({
      name: 'crm.note',
      reversible: false,
      ttlMs: 10 * 60_000,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      adapter: actionAdapter(adapter),
    }),
  ]);
  const proposals = new ProposalStore(registry);
  const base = Date.now();
  let now = base;
  const clock = (): number => now;
  const desk = new ApprovalDesk(registry, proposals, { now: clock });

  return {
    adapter,
    base,
    executor: new Executor(registry, proposals, store, { now: clock }),
    at: (ms: number): void => {
      now = ms;
    },
    approve: async (note: string): Promise<string> => {
      const proposal = await proposals.propose({
        type: 'crm.note',
        target: 'contact-91',
        draft: { note },
        window: { notBefore: base, notAfter: base + 30 * 60_000 },
        proposer: 'assistant-7',
      });
      const revision = proposals.latestRevision(proposal.id);
      const record = await store.recordApproval(
        desk.approve({
          proposalId: proposal.id,
          revision: revision.number,
          digest: revision.digest,
          approver: APPROVER,
        }),
      );
      return record.approvalId;
    },
  };
}

interface Opened {
  readonly store: ApprovalStore;
  readonly close: () => void;
}

const stores: readonly { readonly name: string; readonly open: () => Opened }[] = [
  {
    name: 'memory',
    open: () => ({ store: new MemoryApprovalStore(), close: () => {} }),
  },
  {
    name: 'sqlite',
    open: () => {
      const store = new SqliteApprovalStore();
      return {
        store,
        close: () => {
          store.close();
        },
      };
    },
  },
];

for (const { name, open } of stores) {
  test(`${name}: openExecutions names every row the provider never answered for`, async (t) => {
    const { store, close } = open();
    t.after(close);
    const { adapter, base, executor, approve, at } = harness(store);

    const timedOut = await approve('Renewal moved to March.');
    const crashed = await approve('Asked for a discount.');
    const landed = await approve('Signed the renewal.');

    at(base + 1_000);
    const unknown = await executor.execute(timedOut);
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.settledAt, null);

    // A crash between the commit and the provider call: the intent is written, the result
    // never is, so the row stays dispatching with no process left holding its key.
    at(base + 2_000);
    const dispatching = await store.consumeAndRecordIntent(
      crashed,
      await executionKeyFor(crashed),
      base + 2_000,
    );
    assert.ok(dispatching !== null);
    assert.equal(dispatching.state, 'dispatching');

    at(base + 3_000);
    adapter.timesOut = false;
    assert.equal((await executor.execute(landed)).state, 'sent');

    assert.deepEqual(
      (await store.openExecutions()).map((row) => [row.executionKey, row.state]),
      [
        [unknown.executionKey, 'unknown'],
        [dispatching.executionKey, 'dispatching'],
      ],
    );

    // A dispatching row may be a call that has not come back yet, so the cutoff leaves it out.
    assert.deepEqual(
      (await store.openExecutions(base + 2_000)).map((row) => row.executionKey),
      [unknown.executionKey],
    );

    const parked = await executor.resume(unknown.executionKey);
    assert.equal(parked.state, 'parked');
    assert.deepEqual(
      (await store.openExecutions()).map((row) => row.executionKey),
      [dispatching.executionKey],
    );
  });
}
