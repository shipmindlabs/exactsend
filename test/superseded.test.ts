import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  ApprovalDesk,
  ApprovalError,
  defineActionType,
  emailAdapter,
  FakeEmailProvider,
  ProposalStore,
  Registry,
  type BatchItem,
  type Principal,
} from '../src/index.ts';

const PROPOSED_AT = 1_700_000_000_000;
const DECIDED_AT = PROPOSED_AT + 2 * 60_000;

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };

function harness() {
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: 10 * 60_000,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      maxBatch: 5,
      adapter: actionAdapter(emailAdapter({ provider: new FakeEmailProvider() })),
    }),
  ]);
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  const desk = new ApprovalDesk(registry, proposals, { now: () => DECIDED_AT });

  return {
    proposals,
    desk,
    propose: async (subject: string): Promise<BatchItem> => {
      const proposal = await proposals.propose({
        type: 'email.send',
        target: 'ops@example.com',
        draft: { subject },
        window: { notBefore: PROPOSED_AT, notAfter: PROPOSED_AT + 15 * 60_000 },
        proposer: 'assistant-7',
      });
      return latestItem(proposals, proposal.id);
    },
  };
}

function latestItem(proposals: ProposalStore, proposalId: string): BatchItem {
  const revision = proposals.latestRevision(proposalId);
  return { proposalId, revision: revision.number, digest: revision.digest };
}

function refusesSuperseded(path: string, run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ApprovalError);
    assert.equal(error.code, 'superseded-revision');
    assert.equal(error.path, path);
    return true;
  });
}

test('a revision an edit replaced cannot be approved with its own digest', async () => {
  const { proposals, desk, propose } = harness();
  const first = await propose('Invoice 41');
  await proposals.edit(first.proposalId, { subject: 'Invoice 42' });

  refusesSuperseded(`${first.proposalId}#1`, () => desk.approve({ ...first, approver: opsLead }));

  const current = latestItem(proposals, first.proposalId);
  assert.equal(desk.approve({ ...current, approver: opsLead }).revision, 2);
});

test('a revision a reschedule replaced cannot be approved either', async () => {
  const { proposals, desk, propose } = harness();
  const first = await propose('Invoice 41');
  await proposals.reschedule(first.proposalId, {
    notBefore: PROPOSED_AT,
    notAfter: PROPOSED_AT + 30 * 60_000,
  });

  refusesSuperseded(`${first.proposalId}#1`, () => desk.approve({ ...first, approver: opsLead }));
});

test('a superseded revision is refused as such before its digest is compared', async () => {
  const { proposals, desk, propose } = harness();
  const first = await propose('Invoice 41');
  await proposals.edit(first.proposalId, { subject: 'Invoice 42' });

  refusesSuperseded(`${first.proposalId}#1`, () =>
    desk.approve({ ...first, digest: '0'.repeat(64), approver: opsLead }),
  );
});

test('a batch names the item whose revision was superseded', async () => {
  const { proposals, desk, propose } = harness();
  const fresh = await propose('Invoice 41');
  const replaced = await propose('Invoice 42');
  await proposals.edit(replaced.proposalId, { subject: 'Invoice 43' });

  refusesSuperseded('$.items[1]', () =>
    desk.approveBatch({ items: [fresh, replaced], approver: opsLead }),
  );
});
