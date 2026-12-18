import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  defineActionType,
  ExecuteError,
  Executor,
  MemoryApprovalStore,
  ProposalStore,
  Registry,
  SendTimeoutError,
  type Adapter,
  type SweepOptions,
} from '../src/index.ts';

const encoder = new TextEncoder();

const TTL_MS = 10 * 60_000;

const DANA = { id: 'dana', kind: 'human' as const, roles: ['ops-lead'] };

function harness(adapter: Adapter) {
  const clock = { at: 1_000 };
  const now = () => clock.at;
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: TTL_MS,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      adapter: actionAdapter(adapter),
    }),
  ]);
  const proposals = new ProposalStore(registry);
  const desk = new ApprovalDesk(registry, proposals, { now });
  const store = new MemoryApprovalStore();
  const executor = new Executor(registry, proposals, store, { now });

  const approve = async (subject: string): Promise<string> => {
    const proposal = await proposals.propose({
      type: 'email.send',
      target: 'ops@example.com',
      draft: { subject, body: 'Attached.' },
      window: { notBefore: clock.at, notAfter: clock.at + 30 * 60_000 },
      proposer: 'assistant-7',
    });
    const revision = proposals.latestRevision(proposal.id);
    const record = await store.recordApproval(
      desk.approve({
        proposalId: proposal.id,
        revision: revision.number,
        digest: revision.digest,
        approver: DANA,
      }),
    );
    return record.approvalId;
  };

  return { clock, store, executor, approve };
}

function render(draft: Record<string, unknown>, target: string): Uint8Array {
  return encoder.encode(`To: ${target}\nSubject: ${String(draft.subject)}`);
}

test('a sweep settles every open row, and one that cannot be asked does not stop the rest', async () => {
  const unreachable = new Set<string>();
  const sends: string[] = [];
  const queried: string[] = [];
  let timeout = true;

  const adapter: Adapter = {
    honoursIdempotencyKey: false,
    render,
    send: async (_bytes, { executionKey }) => {
      if (timeout) {
        throw new SendTimeoutError('the provider ran out of time');
      }
      sends.push(executionKey);
      return `ref-${String(sends.length)}`;
    },
    queryStatus: async (executionKey) => {
      queried.push(executionKey);
      if (unreachable.has(executionKey)) {
        throw new Error('the status endpoint refused the connection');
      }
      return { state: 'not-sent', providerRef: null };
    },
  };

  const { clock, store, executor, approve } = harness(adapter);
  const first = await executor.execute(await approve('Invoice 41'));
  clock.at += 1_000;
  const second = await executor.execute(await approve('Invoice 42'));
  assert.equal(first.state, 'unknown');
  assert.equal(second.state, 'unknown');

  unreachable.add(first.executionKey);
  timeout = false;
  clock.at += 60_000;

  const report = await executor.resumeOpen({ olderThanMs: 30_000 });

  assert.equal(report.startedBefore, clock.at - 30_000);
  assert.deepEqual(
    report.swept.map((entry) => entry.executionKey),
    [first.executionKey, second.executionKey],
  );
  assert.equal(report.swept[0]?.refusal, 'status-unavailable');
  assert.equal(report.swept[0]?.execution, null);
  assert.equal(report.swept[1]?.refusal, null);
  assert.equal(report.swept[1]?.execution?.state, 'sent');

  // Only the row the provider called not-sent went out again.
  assert.deepEqual(sends, [second.executionKey]);
  assert.deepEqual(queried, [first.executionKey, second.executionKey]);
  assert.equal((await store.getExecution(first.executionKey)).state, 'unknown');
});

test('the cutoff leaves a row younger than one provider call out of the sweep', async () => {
  const adapter: Adapter = {
    honoursIdempotencyKey: true,
    render,
    send: async () => {
      throw new SendTimeoutError('the provider ran out of time');
    },
  };

  const { clock, executor, approve } = harness(adapter);
  const open = await executor.execute(await approve('Invoice 41'));
  assert.equal(open.state, 'unknown');

  const early = await executor.resumeOpen({ olderThanMs: 5 * 60_000 });
  assert.deepEqual(early.swept, []);

  clock.at += 6 * 60_000;
  const later = await executor.resumeOpen({ olderThanMs: 5 * 60_000 });
  assert.equal(later.swept.length, 1);
  assert.equal(later.swept[0]?.executionKey, open.executionKey);
  assert.equal(later.swept[0]?.execution?.state, 'unknown');
});

test('a sweep without a bound is refused rather than resuming everything open', async () => {
  const adapter: Adapter = {
    honoursIdempotencyKey: true,
    render,
    send: async () => 'ref-1',
  };

  const { executor } = harness(adapter);

  await assert.rejects(
    () => executor.resumeOpen({} as SweepOptions),
    (error: unknown) => {
      assert.ok(error instanceof ExecuteError);
      assert.equal(error.code, 'invalid-sweep-bound');
      assert.equal(error.path, '$.olderThanMs');
      return true;
    },
  );
});
