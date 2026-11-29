import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  ApprovalError,
  BlockerBook,
  BlockerError,
  defineActionType,
  ProposalError,
  ProposalStore,
  Registry,
  type ApprovalWindow,
  type BlockerErrorCode,
  type Principal,
  type Revision,
} from '../src/index.ts';

const encoder = new TextEncoder();
const PROPOSED_AT = 1_700_000_000_000;
const RAISED_AT = PROPOSED_AT + 60_000;
const DECIDED_AT = PROPOSED_AT + 2 * 60_000;
const WINDOW: ApprovalWindow = { notBefore: PROPOSED_AT, notAfter: PROPOSED_AT + 15 * 60_000 };

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };
const assistant: Principal = { id: 'assistant-7', kind: 'agent', roles: ['assistant'] };

interface Board {
  readonly proposals: ProposalStore;
  readonly blockers: BlockerBook;
  readonly desk: ApprovalDesk;
}

interface Draft {
  readonly id: string;
  readonly revision: Revision;
}

function board(): Board {
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: 10 * 60_000,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      maxBatch: 5,
      adapter: actionAdapter({
        honoursIdempotencyKey: true,
        render: (draft, target) =>
          encoder.encode(`To: ${target}\nSubject: ${String(draft.subject ?? '')}`),
        send: async () => 'provider-ref-1',
      }),
    }),
  ]);
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  const blockers = new BlockerBook(proposals, { now: () => RAISED_AT });
  return {
    proposals,
    blockers,
    desk: new ApprovalDesk(registry, proposals, { now: () => DECIDED_AT, blockers }),
  };
}

async function draft(b: Board, subject: string): Promise<Draft> {
  const proposal = await b.proposals.propose({
    type: 'email.send',
    target: 'ops@example.com',
    draft: { subject },
    window: WINDOW,
    proposer: 'assistant-7',
  });
  return { id: proposal.id, revision: b.proposals.latestRevision(proposal.id) };
}

function itemOf(item: Draft): { proposalId: string; revision: number; digest: string } {
  return { proposalId: item.id, revision: item.revision.number, digest: item.revision.digest };
}

function refusesBlocker(code: BlockerErrorCode, run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof BlockerError);
    assert.equal(error.code, code);
    return true;
  });
}

function refusesApproval(path: string, open: readonly string[], run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApprovalError);
    assert.equal(error.code, 'open-blocker');
    assert.equal(error.path, path);
    assert.deepEqual(error.blockers, open);
    for (const id of open) {
      assert.ok(error.message.includes(id));
    }
    return true;
  });
}

test('any principal raises a blocker, an agent included', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');

  const blocker = b.blockers.addBlocker(invoice.id, {
    by: assistant,
    note: 'the total does not match the ledger',
  });

  assert.equal(blocker.proposalId, invoice.id);
  assert.equal(blocker.raisedBy, 'assistant-7');
  assert.equal(blocker.raisedByKind, 'agent');
  assert.equal(blocker.note, 'the total does not match the ledger');
  assert.equal(blocker.raisedAt, RAISED_AT);
  assert.equal(blocker.resolvedBy, null);
  assert.equal(blocker.resolvedAt, null);
  assert.deepEqual(b.blockers.openIds(invoice.id), [blocker.id]);
  assert.deepEqual(b.blockers.get(blocker.id), blocker);
});

test('an open blocker refuses the approval and names every open id', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const first = b.blockers.addBlocker(invoice.id, { by: assistant, note: 'total unconfirmed' });
  const second = b.blockers.addBlocker(invoice.id, { by: opsLead, note: 'wrong recipient' });

  refusesApproval('$.proposalId', [first.id, second.id], () =>
    b.desk.approve({ ...itemOf(invoice), approver: opsLead }),
  );
});

test('a blocker on another draft approves nothing of it, and this one through', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const reply = await draft(b, 'Invoice 42');
  b.blockers.addBlocker(reply.id, { by: assistant, note: 'total unconfirmed' });

  const approval = b.desk.approve({ ...itemOf(invoice), approver: opsLead });

  assert.equal(approval.proposalId, invoice.id);
  assert.equal(approval.decidedAt, DECIDED_AT);
  assert.deepEqual(b.blockers.openIds(invoice.id), []);
});

test('a blocked item refuses the batch at its index', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const reply = await draft(b, 'Invoice 42');
  const blocker = b.blockers.addBlocker(reply.id, { by: assistant, note: 'total unconfirmed' });

  refusesApproval('$.items[1].proposalId', [blocker.id], () =>
    b.desk.approveBatch({ items: [itemOf(invoice), itemOf(reply)], approver: opsLead }),
  );
});

test('a human resolving the blocker lets the approval through', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const blocker = b.blockers.addBlocker(invoice.id, { by: assistant, note: 'total unconfirmed' });

  const resolved = b.blockers.resolveBlocker(blocker.id, { by: opsLead });

  assert.equal(resolved.id, blocker.id);
  assert.equal(resolved.resolvedBy, 'dana');
  assert.equal(resolved.resolvedAt, RAISED_AT);
  assert.deepEqual(b.blockers.openIds(invoice.id), []);
  assert.equal(b.desk.approve({ ...itemOf(invoice), approver: opsLead }).approver, 'dana');
});

test('an agent cannot resolve the blocker it raised', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const blocker = b.blockers.addBlocker(invoice.id, { by: assistant, note: 'total unconfirmed' });

  refusesBlocker('agent-resolver', () => b.blockers.resolveBlocker(blocker.id, { by: assistant }));

  assert.deepEqual(b.blockers.openIds(invoice.id), [blocker.id]);
  assert.equal(b.blockers.get(blocker.id).resolvedAt, null);
});

test('a resolver without a name is refused', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const blocker = b.blockers.addBlocker(invoice.id, { by: assistant, note: 'total unconfirmed' });

  refusesBlocker('invalid-resolver', () =>
    b.blockers.resolveBlocker(blocker.id, { by: { id: '', kind: 'human', roles: ['ops-lead'] } }),
  );
  refusesBlocker('invalid-resolver', () =>
    b.blockers.resolveBlocker(blocker.id, { by: null as unknown as Principal }),
  );
  assert.deepEqual(b.blockers.openIds(invoice.id), [blocker.id]);
});

test('a blocker resolves once', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');
  const blocker = b.blockers.addBlocker(invoice.id, { by: assistant, note: 'total unconfirmed' });
  b.blockers.resolveBlocker(blocker.id, { by: opsLead });

  refusesBlocker('already-resolved', () => b.blockers.resolveBlocker(blocker.id, { by: opsLead }));
});

test('an id nobody raised cannot be read or resolved', async () => {
  const b = board();
  await draft(b, 'Invoice 41');

  refusesBlocker('unknown-blocker', () => b.blockers.get('blocker-nobody-raised'));
  refusesBlocker('unknown-blocker', () =>
    b.blockers.resolveBlocker('blocker-nobody-raised', { by: opsLead }),
  );
});

test('a blocker names a draft and says what is open', async () => {
  const b = board();
  const invoice = await draft(b, 'Invoice 41');

  refusesBlocker('invalid-note', () =>
    b.blockers.addBlocker(invoice.id, { by: assistant, note: '  ' }),
  );
  refusesBlocker('invalid-proposal', () =>
    b.blockers.addBlocker('', { by: assistant, note: 'total unconfirmed' }),
  );
  assert.throws(
    () => b.blockers.addBlocker('proposal-nobody-made', { by: assistant, note: 'unconfirmed' }),
    (error: unknown) => {
      assert.ok(error instanceof ProposalError);
      assert.equal(error.code, 'unknown-proposal');
      return true;
    },
  );
  assert.deepEqual(b.blockers.openIds(invoice.id), []);
});
