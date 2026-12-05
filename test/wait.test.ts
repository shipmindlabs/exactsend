import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionAdapter,
  DecisionWaiter,
  defineActionType,
  ProposalStore,
  Registry,
  WaitError,
  type DecisionLookup,
  type PolledDecision,
  type Principal,
} from '../src/index.ts';

const encoder = new TextEncoder();
const PROPOSED_AT = 1_700_000_000_000;
const REOPENED_AT = PROPOSED_AT + 30 * 60_000;
const TTL_MS = 10 * 60_000;

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };
const assistant: Principal = { id: 'assistant-7', kind: 'agent', roles: ['assistant'] };

class Desk implements DecisionLookup {
  polls = 0;
  readonly #answers: PolledDecision[];

  constructor(answers: readonly PolledDecision[] = []) {
    this.#answers = [...answers];
  }

  answer(decision: PolledDecision): void {
    this.#answers.push(decision);
  }

  async decisionFor(_proposalId: string): Promise<PolledDecision> {
    this.polls += 1;
    return this.#answers.shift() ?? { state: 'pending' };
  }
}

function fakeTime(): { slept: number[]; clock: () => number; sleep: (ms: number) => Promise<void> } {
  let at = PROPOSED_AT;
  const slept: number[] = [];
  return {
    slept,
    clock: () => at,
    sleep: async (ms: number) => {
      slept.push(ms);
      at += ms;
    },
  };
}

async function setup(
  answers: readonly PolledDecision[] = [],
): Promise<{ desk: Desk; waiter: DecisionWaiter; proposalId: string }> {
  const registry = new Registry([
    defineActionType({
      name: 'email.send',
      reversible: false,
      ttlMs: TTL_MS,
      maxWindowMs: 60 * 60_000,
      approverRoles: ['ops-lead'],
      adapter: actionAdapter({
        honoursIdempotencyKey: false,
        render: (draft, target) =>
          encoder.encode(`To: ${target}\nSubject: ${String(draft.subject ?? '')}`),
        send: async () => null,
      }),
    }),
  ]);
  const proposals = new ProposalStore(registry, { now: () => PROPOSED_AT });
  const desk = new Desk(answers);
  const waiter = new DecisionWaiter(registry, proposals, desk, { now: () => REOPENED_AT });
  const proposal = await proposals.propose({
    type: 'email.send',
    target: 'ops@example.com',
    draft: { subject: 'Invoice 41' },
    window: { notBefore: PROPOSED_AT, notAfter: PROPOSED_AT + 15 * 60_000 },
    proposer: 'assistant-7',
  });
  return { desk, waiter, proposalId: proposal.id };
}

function refuses(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof WaitError);
    assert.equal(error.code, code);
    return true;
  };
}

test('a wait needs both bounds, and neither has a default', async () => {
  const { waiter, desk, proposalId } = await setup();
  const time = fakeTime();

  await assert.rejects(
    () => waiter.waitForDecision(proposalId, { maxPolls: 3, clock: time.clock, sleep: time.sleep }),
    refuses('missing-bound'),
  );
  await assert.rejects(
    () =>
      waiter.waitForDecision(proposalId, {
        deadlineMs: 1_000,
        clock: time.clock,
        sleep: time.sleep,
      }),
    refuses('missing-bound'),
  );
  await assert.rejects(
    () =>
      waiter.waitForDecision(proposalId, {
        deadlineMs: 1_000,
        maxPolls: 0,
        clock: time.clock,
        sleep: time.sleep,
      }),
    refuses('invalid-bound'),
  );
  await assert.rejects(
    () =>
      waiter.waitForDecision(proposalId, {
        deadlineMs: TTL_MS + 1,
        maxPolls: 1,
        clock: time.clock,
        sleep: time.sleep,
      }),
    refuses('deadline-over-ttl'),
  );

  assert.equal(desk.polls, 0);
  assert.deepEqual(time.slept, []);
});

test('the deadline parks the wait, and the reason is stored', async () => {
  const { waiter, desk, proposalId } = await setup();
  const time = fakeTime();

  const outcome = await waiter.waitForDecision(proposalId, {
    deadlineMs: 1_000,
    maxPolls: 100,
    intervalMs: 400,
    clock: time.clock,
    sleep: time.sleep,
  });

  assert.equal(outcome.state, 'parked');
  assert.equal(outcome.reason, 'wait-deadline');
  assert.equal(outcome.polls, 3);
  assert.equal(outcome.waitedMs, 1_000);
  assert.equal(outcome.approvalId, null);
  assert.equal(desk.polls, 3);
  assert.deepEqual(time.slept, [400, 400, 200]);

  const parked = waiter.parkedFor(proposalId);
  assert.ok(parked !== null);
  assert.equal(parked.reason, 'wait-deadline');
  assert.equal(parked.polls, 3);
  assert.equal(parked.parkedAt, PROPOSED_AT + 1_000);
  assert.equal(parked.reopenedAt, null);
  assert.match(parked.detail, /1000 ms/);
});

test('the poll cap parks the wait with its own reason', async () => {
  const { waiter, desk, proposalId } = await setup();
  const time = fakeTime();

  const outcome = await waiter.waitForDecision(proposalId, {
    deadlineMs: TTL_MS,
    maxPolls: 3,
    intervalMs: 1_000,
    clock: time.clock,
    sleep: time.sleep,
  });

  assert.equal(outcome.reason, 'poll-cap');
  assert.equal(outcome.polls, 3);
  assert.equal(outcome.waitedMs, 2_000);
  assert.equal(desk.polls, 3);
  assert.deepEqual(time.slept, [1_000, 1_000]);
  assert.match(waiter.parkedFor(proposalId)?.detail ?? '', /3 polls/);
});

test('a decision arriving on the last allowed poll is a decision', async () => {
  const { waiter, desk, proposalId } = await setup([
    { state: 'pending' },
    { state: 'pending' },
    { state: 'approved', approvalId: 'approval-1', decidedBy: 'dana' },
  ]);
  const time = fakeTime();

  const outcome = await waiter.waitForDecision(proposalId, {
    deadlineMs: TTL_MS,
    maxPolls: 3,
    intervalMs: 1_000,
    clock: time.clock,
    sleep: time.sleep,
  });

  assert.equal(outcome.state, 'approved');
  assert.equal(outcome.approvalId, 'approval-1');
  assert.equal(outcome.decidedBy, 'dana');
  assert.equal(outcome.polls, 3);
  assert.equal(outcome.reason, null);
  assert.equal(desk.polls, 3);
  assert.equal(waiter.parkedFor(proposalId), null);
});

test('a rejection settles the wait as surely as an approval', async () => {
  const { waiter, proposalId } = await setup([
    { state: 'rejected', decidedBy: 'dana', note: 'the total does not match the ledger' },
  ]);
  const time = fakeTime();

  const outcome = await waiter.waitForDecision(proposalId, {
    deadlineMs: TTL_MS,
    maxPolls: 3,
    clock: time.clock,
    sleep: time.sleep,
  });

  assert.equal(outcome.state, 'rejected');
  assert.equal(outcome.decidedBy, 'dana');
  assert.equal(outcome.note, 'the total does not match the ledger');
  assert.equal(outcome.polls, 1);
  assert.deepEqual(time.slept, []);
});

test('a parked proposal is not polled again until a human reopens it', async () => {
  const { waiter, desk, proposalId } = await setup();
  const first = fakeTime();

  const parked = await waiter.waitForDecision(proposalId, {
    deadlineMs: 1_000,
    maxPolls: 1,
    clock: first.clock,
    sleep: first.sleep,
  });
  assert.equal(parked.reason, 'poll-cap');
  assert.equal(desk.polls, 1);

  const second = fakeTime();
  await assert.rejects(
    () =>
      waiter.waitForDecision(proposalId, {
        deadlineMs: 1_000,
        maxPolls: 1,
        clock: second.clock,
        sleep: second.sleep,
      }),
    refuses('already-parked'),
  );
  assert.equal(desk.polls, 1);

  assert.throws(() => waiter.reopen(proposalId, { by: assistant }), refuses('agent-reopener'));
  assert.equal(waiter.parkedFor(proposalId)?.reason, 'poll-cap');

  const reopened = waiter.reopen(proposalId, { by: opsLead });
  assert.equal(reopened.reopenedBy, 'dana');
  assert.equal(reopened.reopenedAt, REOPENED_AT);
  assert.equal(reopened.reason, 'poll-cap');
  assert.equal(waiter.parkedFor(proposalId), null);

  desk.answer({ state: 'approved', approvalId: 'approval-1', decidedBy: 'dana' });
  const third = fakeTime();
  const decided = await waiter.waitForDecision(proposalId, {
    deadlineMs: 1_000,
    maxPolls: 1,
    clock: third.clock,
    sleep: third.sleep,
  });

  assert.equal(decided.state, 'approved');
  assert.equal(desk.polls, 2);
  assert.throws(() => waiter.reopen(proposalId, { by: opsLead }), refuses('not-parked'));
});
