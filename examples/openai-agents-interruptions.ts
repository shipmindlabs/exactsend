// Wiring exactsend into the interruptions an OpenAI Agents JS run hands back.
//
// Nothing is imported from the Agents SDK: the shapes this wiring touches are declared here, so
// the file runs on Node alone with no dependencies installed.
//
//   node examples/openai-agents-interruptions.ts

import {
  actionAdapter,
  ApprovalDesk,
  DecisionWaiter,
  defineActionType,
  Executor,
  MemoryApprovalStore,
  ProposalStore,
  Registry,
  WaitError,
  WebhookAdapter,
  type DecisionLookup,
  type PolledDecision,
  type Principal,
  type WebhookFetch,
} from '../src/index.ts';

interface FunctionCall {
  readonly name: string;
  readonly callId: string;
  readonly arguments: string;
}

interface ToolApprovalItem {
  readonly type: 'tool_approval_item';
  readonly rawItem: FunctionCall;
}

// What run() hands back when a tool needs approval, and what the next run() continues from.
interface RunState {
  readonly interruptions: readonly ToolApprovalItem[];
  approve(item: ToolApprovalItem): void;
  reject(item: ToolApprovalItem): void;
}

const ASSISTANT = 'assistant-7';
const WINDOW_MS = 15 * 60_000;

const posted: string[] = [];
const post: WebhookFetch = async (_url, request) => {
  posted.push(new TextDecoder().decode(request.body));
  return { ok: true, status: 202, text: async () => `crm-${String(posted.length)}` };
};

const registry = new Registry([
  defineActionType({
    name: 'crm.note',
    reversible: false,
    ttlMs: 10 * 60_000,
    maxWindowMs: 60 * 60_000,
    approverRoles: ['ops-lead'],
    adapter: actionAdapter(
      new WebhookAdapter({
        url: 'https://crm.example.com/hooks/note',
        fetch: post,
        honoursIdempotencyKey: true,
      }),
    ),
  }),
]);

const proposals = new ProposalStore(registry);
const approvalDesk = new ApprovalDesk(registry, proposals);
const store = new MemoryApprovalStore();
const executor = new Executor(registry, proposals, store);

// The queue a human looks at. 'pending' is the honest answer until someone decides, and it never
// settles a wait.
class ReviewQueue implements DecisionLookup {
  readonly #decided = new Map<string, PolledDecision>();

  decisionFor(proposalId: string): PolledDecision {
    return this.#decided.get(proposalId) ?? { state: 'pending' };
  }

  async approve(proposalId: string, approver: Principal): Promise<void> {
    const revision = proposals.latestRevision(proposalId);
    const record = await store.recordApproval(
      approvalDesk.approve({
        proposalId,
        revision: revision.number,
        digest: revision.digest,
        approver,
      }),
    );
    this.#decided.set(proposalId, {
      state: 'approved',
      approvalId: record.approvalId,
      decidedBy: approver.id,
    });
  }

  reject(proposalId: string, approver: Principal, note: string): void {
    this.#decided.set(proposalId, { state: 'rejected', decidedBy: approver.id, note });
  }
}

const reviews = new ReviewQueue();
const waiter = new DecisionWaiter(registry, proposals, reviews);

// Injected only so the example finishes instantly; a real process leaves clock and sleep out.
const virtual = {
  at: Date.now(),
  read(): number {
    return virtual.at;
  },
  async advance(ms: number): Promise<void> {
    virtual.at += ms;
  },
};

interface Settled {
  readonly callId: string;
  readonly proposalId: string;
  readonly state: 'approved' | 'rejected' | 'parked';
}

type Notify = (proposalId: string, digest: string) => Promise<void> | void;

async function settleInterruptions(state: RunState, notify: Notify): Promise<Settled[]> {
  const settled: Settled[] = [];
  for (const item of state.interruptions) {
    const input = JSON.parse(item.rawItem.arguments) as Record<string, unknown>;
    const now = Date.now();
    const proposal = await proposals.propose({
      type: 'crm.note',
      target: String(input.contact),
      draft: { note: String(input.note) },
      window: { notBefore: now, notAfter: now + WINDOW_MS },
      proposer: ASSISTANT,
    });
    const revision = proposals.latestRevision(proposal.id);
    await notify(proposal.id, revision.digest);

    const outcome = await waiter.waitForDecision(proposal.id, {
      deadlineMs: 2 * 60_000,
      maxPolls: 120,
      intervalMs: 1_000,
      clock: virtual.read,
      sleep: virtual.advance,
    });

    if (outcome.state === 'approved' && outcome.approvalId !== null) {
      const execution = await executor.execute(outcome.approvalId);
      console.log(`${item.rawItem.callId}: ${execution.state} as ${String(execution.providerRef)}`);
      state.approve(item);
    } else {
      console.log(
        outcome.state === 'parked'
          ? `${item.rawItem.callId}: parked on ${String(outcome.reason)} after ${String(outcome.polls)} polls`
          : `${item.rawItem.callId}: rejected by ${String(outcome.decidedBy)}`,
      );
      state.reject(item);
    }
    settled.push({ callId: item.rawItem.callId, proposalId: proposal.id, state: outcome.state });
  }
  return settled;
}

function runState(items: readonly ToolApprovalItem[]): RunState & {
  readonly approved: string[];
  readonly rejected: string[];
} {
  const approved: string[] = [];
  const rejected: string[] = [];
  return {
    interruptions: items,
    approved,
    rejected,
    approve: (item) => {
      approved.push(item.rawItem.callId);
    },
    reject: (item) => {
      rejected.push(item.rawItem.callId);
    },
  };
}

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };
const theAssistant: Principal = { id: ASSISTANT, kind: 'agent', roles: ['assistant'] };

const state = runState([
  {
    type: 'tool_approval_item',
    rawItem: {
      name: 'addCrmNote',
      callId: 'call-1',
      arguments: JSON.stringify({ contact: 'contact-91', note: 'Renewal moved to March.' }),
    },
  },
  {
    type: 'tool_approval_item',
    rawItem: {
      name: 'addCrmNote',
      callId: 'call-2',
      arguments: JSON.stringify({ contact: 'contact-92', note: 'Asked for a discount.' }),
    },
  },
]);

let reviewed = false;
const settled = await settleInterruptions(state, async (proposalId, digest) => {
  console.log(`review ${proposalId} at digest ${digest}`);
  // Where a real wiring posts the digest to a reviewer, the first note is decided inline and the
  // second is the one nobody looks at.
  if (!reviewed) {
    reviewed = true;
    await reviews.approve(proposalId, opsLead);
  }
});

console.log('approved back into the run:', state.approved);
console.log('rejected back into the run:', state.rejected);
console.log('posted to the provider:', posted);

const parked = settled.find((entry) => entry.state === 'parked');
if (parked !== undefined) {
  try {
    waiter.reopen(parked.proposalId, { by: theAssistant });
  } catch (error) {
    if (error instanceof WaitError) {
      console.log('the assistant cannot reopen its own park:', error.code);
    }
  }
  waiter.reopen(parked.proposalId, { by: opsLead });
  console.log('reopened by a human, so the run may ask again');
}
