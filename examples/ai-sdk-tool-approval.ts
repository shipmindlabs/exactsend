// Wiring exactsend into the AI SDK's tool approval flow.
//
// Nothing is imported from the AI SDK: the shapes this wiring touches are declared here, so the
// file runs on Node alone with no dependencies installed.
//
//   node examples/ai-sdk-tool-approval.ts

import {
  actionAdapter,
  ApprovalDesk,
  ApprovalError,
  defineActionType,
  emailAdapter,
  Executor,
  FakeEmailProvider,
  MemoryApprovalStore,
  ProposalStore,
  Registry,
  type Principal,
} from '../src/index.ts';

interface ToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

// What a tool declared with needsApproval hands the UI: the call the model proposed, and the SDK's
// own id for the question being asked.
interface ToolApprovalRequest {
  readonly approvalId: string;
  readonly toolCall: ToolCall;
}

// What the UI sends back. The flag says a button was pressed, not who pressed it, so the approver
// is read from the session instead.
interface ToolApprovalResponse {
  readonly approvalId: string;
  readonly approved: boolean;
  readonly reason?: string;
}

interface Question {
  readonly proposalId: string;
  readonly revision: number;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

const ASSISTANT = 'assistant-7';
const WINDOW_MS = 15 * 60_000;

const provider = new FakeEmailProvider();

const registry = new Registry([
  defineActionType({
    name: 'email.send',
    reversible: false,
    ttlMs: 10 * 60_000,
    maxWindowMs: 60 * 60_000,
    approverRoles: ['ops-lead'],
    maxBatch: 5,
    adapter: actionAdapter(emailAdapter({ provider })),
  }),
]);

const proposals = new ProposalStore(registry);
const desk = new ApprovalDesk(registry, proposals);
const store = new MemoryApprovalStore();
const executor = new Executor(registry, proposals, store);

// The SDK's approvalId names the question, never the approval: what a human decides on is the
// revision and the digest kept here.
const asked = new Map<string, Question>();

async function ask(request: ToolApprovalRequest): Promise<Question> {
  const input = request.toolCall.input;
  const now = Date.now();
  const proposal = await proposals.propose({
    type: 'email.send',
    target: String(input.to),
    draft: { subject: String(input.subject), body: String(input.body) },
    window: { notBefore: now, notAfter: now + WINDOW_MS },
    proposer: ASSISTANT,
  });
  const revision = proposals.latestRevision(proposal.id);
  const question: Question = {
    proposalId: proposal.id,
    revision: revision.number,
    digest: revision.digest,
    bytes: revision.payload,
  };
  asked.set(request.approvalId, question);
  return question;
}

async function settle(response: ToolApprovalResponse, approver: Principal): Promise<string> {
  const question = asked.get(response.approvalId);
  if (question === undefined) {
    throw new Error(`${response.approvalId}: nothing was proposed for this question`);
  }
  if (!response.approved) {
    asked.delete(response.approvalId);
    return `not sent: ${response.reason ?? 'refused in the UI'}`;
  }

  // The digest the approver was shown, not the latest one: an edit that landed while they were
  // reading is refused as stale instead of being carried over.
  const approval = desk.approve({
    proposalId: question.proposalId,
    revision: question.revision,
    digest: question.digest,
    approver,
  });
  const record = await store.recordApproval(approval);
  const execution = await executor.execute(record.approvalId);
  asked.delete(response.approvalId);
  return `${execution.state} as ${String(execution.providerRef)}`;
}

const opsLead: Principal = { id: 'dana', kind: 'human', roles: ['ops-lead'] };
const theAssistant: Principal = { id: ASSISTANT, kind: 'agent', roles: ['assistant'] };

const question = await ask({
  approvalId: 'sdk-approval-1',
  toolCall: {
    toolCallId: 'call-1',
    toolName: 'sendEmail',
    input: { to: 'ops@example.com', subject: 'Invoice 41', body: 'Attached.' },
  },
});

console.log('digest to show the approver:', question.digest);
console.log(new TextDecoder().decode(question.bytes));

try {
  await settle({ approvalId: 'sdk-approval-1', approved: true }, theAssistant);
} catch (error) {
  if (error instanceof ApprovalError) {
    console.log('the assistant cannot settle its own question:', error.code);
  }
}

console.log(await settle({ approvalId: 'sdk-approval-1', approved: true }, opsLead));
console.log('deliveries the provider saw:', provider.delivered.length);
