import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ApprovalDesk,
  ApprovalError,
  defineActionType,
  ProposalStore,
  Registry,
  type ActionAdapter,
  type ApprovalErrorCode,
  type BatchItem,
  type Principal,
  type RenderRequest,
} from '../src/index.ts';

const encoder = new TextEncoder();
const PROPOSED_AT = 1_700_000_000_000;
const DECIDED_AT = PROPOSED_AT + 2 * 60_000;
const TTL_MS = 10 * 60_000;

const adapter = {
  render: ({ draft }: RenderRequest) =>
    encoder.encode(`Subject: ${String(draft.subject ?? '')}`),
  send: async () => 'sent',
} as unknown as ActionAdapter;

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };

// Both types omit maxBatch, so they carry the default of 10.
function harness(overrides?: unknown): { proposals: ProposalStore; desk: ApprovalDesk } {
  let registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: TTL_MS,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      adapter,
    }),
    defineActionType({
      name: 'webhook.post',
      reversible: false,
      ttlMs: TTL_MS,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      adapter,
    }),
  ]);
  if (overrides !== undefined) {
    registry = registry.applyPolicyOverrides(overrides);
  }
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  return {
    proposals,
    desk: new ApprovalDesk(registry, proposals, { now: () => DECIDED_AT }),
  };
}

async function itemFor(
  proposals: ProposalStore,
  overrides: { type?: string; proposer?: string; subject?: string } = {},
): Promise<BatchItem> {
  const proposal = await proposals.propose({
    type: overrides.type ?? 'email.send',
    target: 'ops@example.com',
    draft: { subject: overrides.subject ?? 'Invoice 41' },
    window: { notBefore: PROPOSED_AT, notAfter: PROPOSED_AT + 15 * 60_000 },
    proposer: overrides.proposer ?? 'assistant-7',
  });
  const revision = proposals.latestRevision(proposal.id);
  return { proposalId: proposal.id, revision: revision.number, digest: revision.digest };
}

async function batchItems(proposals: ProposalStore, count: number): Promise<BatchItem[]> {
  const list: BatchItem[] = [];
  for (let index = 0; index < count; index += 1) {
    list.push(await itemFor(proposals, { subject: `Invoice ${String(index)}` }));
  }
  return list;
}

function at(list: readonly BatchItem[], index: number): BatchItem {
  const item = list[index];
  assert.ok(item);
  return item;
}

function refuses(code: ApprovalErrorCode, path: string, run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApprovalError);
    assert.equal(error.code, code);
    assert.equal(error.path, path);
    return true;
  });
}

test('a batch approves every listed item under one batchId', async () => {
  const { proposals, desk } = harness();
  const list = await batchItems(proposals, 3);

  const batch = desk.approveBatch({ items: list, approver: opsLead });

  assert.equal(batch.type, 'email.send');
  assert.equal(batch.approvals.length, 3);
  for (const [index, approval] of batch.approvals.entries()) {
    const item = at(list, index);
    assert.equal(approval.proposalId, item.proposalId);
    assert.equal(approval.revision, item.revision);
    assert.equal(approval.digest, item.digest);
    assert.equal(approval.approver, 'dana');
    assert.equal(approval.batchId, batch.batchId);
    assert.equal(approval.decidedAt, DECIDED_AT);
    assert.equal(approval.expiresAt, DECIDED_AT + TTL_MS);
  }
});

test('a single approval belongs to no batch', async () => {
  const { proposals, desk } = harness();
  const item = await itemFor(proposals);
  assert.equal(desk.approve({ ...item, approver: opsLead }).batchId, null);
});

test('eleven items are refused at the default batch size', async () => {
  const { proposals, desk } = harness();
  const list = await batchItems(proposals, 11);

  refuses('batch-too-large', '$.items', () =>
    desk.approveBatch({ items: list, approver: opsLead }),
  );

  assert.equal(
    desk.approveBatch({ items: list.slice(0, 10), approver: opsLead }).approvals.length,
    10,
  );
});

test('a tightened maxBatch refuses a batch the registered type would allow', async () => {
  const { proposals, desk } = harness({ 'email.send': { maxBatch: 2 } });
  const list = await batchItems(proposals, 3);

  refuses('batch-too-large', '$.items', () =>
    desk.approveBatch({ items: list, approver: opsLead }),
  );
  assert.equal(
    desk.approveBatch({ items: list.slice(0, 2), approver: opsLead }).approvals.length,
    2,
  );
});

test('one stale item refuses the whole batch', async () => {
  const { proposals, desk } = harness();
  const list = await batchItems(proposals, 3);
  const second = at(list, 1);
  await proposals.edit(second.proposalId, { subject: 'Invoice 1 corrected' });
  const stale: BatchItem = {
    proposalId: second.proposalId,
    revision: 2,
    digest: second.digest,
  };

  refuses('stale-digest', '$.items[1].digest', () =>
    desk.approveBatch({ items: [at(list, 0), stale, at(list, 2)], approver: opsLead }),
  );

  // The other items are still approvable, so no part of the batch was decided.
  assert.equal(
    desk.approveBatch({ items: [at(list, 0), at(list, 2)], approver: opsLead }).approvals
      .length,
    2,
  );
});

test('a revision the item proposal does not hold refuses the batch', async () => {
  const { proposals, desk } = harness();
  const item = await itemFor(proposals);

  refuses('unknown-revision', '$.items[0]', () =>
    desk.approveBatch({ items: [{ ...item, revision: 2 }], approver: opsLead }),
  );
});

test('a batch mixing action types is refused', async () => {
  const { proposals, desk } = harness();
  const email = await itemFor(proposals);
  const hook = await itemFor(proposals, { type: 'webhook.post' });

  refuses('mixed-action-types', '$.items[1].proposalId', () =>
    desk.approveBatch({ items: [email, hook], approver: opsLead }),
  );
});

test('an agent approver refuses the batch at the item that names it', async () => {
  const { proposals, desk } = harness();
  const list = await batchItems(proposals, 2);

  refuses('agent-approver', '$.items[0].approver.kind', () =>
    desk.approveBatch({
      items: list,
      approver: { id: 'reviewer-bot', kind: 'agent', roles: ['ops-lead'] },
    }),
  );
});

test('an item the approver proposed refuses the batch', async () => {
  const { proposals, desk } = harness();
  const mine = await itemFor(proposals);
  const theirs = await itemFor(proposals, { proposer: 'dana' });

  refuses('self-approval', '$.items[1].approver.id', () =>
    desk.approveBatch({ items: [mine, theirs], approver: opsLead }),
  );
});

test('a batch has no selector to stand in for its items', () => {
  const { desk } = harness();

  refuses('invalid-batch', '$.items', () =>
    desk.approveBatch({ items: 'all' as unknown as BatchItem[], approver: opsLead }),
  );
  refuses('invalid-batch', '$.items', () =>
    desk.approveBatch({ items: [], approver: opsLead }),
  );
  refuses('invalid-batch', '$.items[0].digest', () =>
    desk.approveBatch({
      items: [{ proposalId: 'p1', revision: 1 } as unknown as BatchItem],
      approver: opsLead,
    }),
  );
});

test('a proposal created after the batch is not covered by it', async () => {
  const { proposals, desk } = harness();
  const list = await batchItems(proposals, 2);
  const batch = desk.approveBatch({ items: list, approver: opsLead });

  const reply = await itemFor(proposals, { subject: 'Re: Invoice 41' });
  assert.ok(batch.approvals.every((approval) => approval.proposalId !== reply.proposalId));

  const own = desk.approve({ ...reply, approver: opsLead });
  assert.equal(own.proposalId, reply.proposalId);
  assert.equal(own.batchId, null);
});
