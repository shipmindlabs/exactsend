export { emailAdapter, FakeEmailProvider } from './adapters/email.ts';
export type {
  DeliveredEmail,
  EmailAdapter,
  EmailAdapterOptions,
  EmailProvider,
  EmailTemplate,
} from './adapters/email.ts';
export { actionAdapter } from './adapters/types.ts';
export type {
  Adapter,
  ProviderState,
  ProviderStatus,
  RegisteredAdapter,
  SendContext,
} from './adapters/types.ts';
export { WebhookAdapter } from './adapters/webhook.ts';
export type {
  WebhookAdapterOptions,
  WebhookFetch,
  WebhookRequest,
  WebhookResponse,
} from './adapters/webhook.ts';
export { ApprovalDesk, ApprovalError } from './approve.ts';
export type {
  Approval,
  ApprovalDeskOptions,
  ApprovalErrorCode,
  ApprovalRequest,
  BatchApproval,
  BatchApprovalRequest,
  BatchItem,
  Principal,
  PrincipalKind,
} from './approve.ts';
export { BlockerBook, BlockerError } from './blockers.ts';
export type {
  Blocker,
  BlockerBookOptions,
  BlockerErrorCode,
  BlockerRequest,
  BlockerResolution,
  OpenBlockers,
} from './blockers.ts';
export { actionDigest, canonicalBytes, CanonicalError } from './canonical.ts';
export type { CanonicalErrorCode } from './canonical.ts';
export { ExecuteError, executionKeyFor, Executor, SendTimeoutError } from './execute.ts';
export type {
  ExecuteErrorCode,
  ExecutorOptions,
  SweepOptions,
  SweepReport,
  SweptExecution,
} from './execute.ts';
export { ProposalError, ProposalStore } from './proposal.ts';
export type {
  ActionRenderer,
  ApprovalWindow,
  Attachment,
  AttachmentRecord,
  Proposal,
  ProposalErrorCode,
  ProposalInput,
  ProposalStoreOptions,
  RenderedRevision,
  RenderRequest,
  Revision,
  RevisionReason,
} from './proposal.ts';
export { defineActionType, Registry, RegistryError } from './registry.ts';
export type {
  ActionAdapter,
  ActionPolicy,
  ActionType,
  ActionTypeSpec,
  RegistryErrorCode,
} from './registry.ts';
export { MemoryApprovalStore } from './store/memory.ts';
export { StoreError } from './store/port.ts';
export type {
  ApprovalRecord,
  ApprovalStore,
  DispatchResult,
  ExecutionBlocker,
  ExecutionRecord,
  ExecutionState,
  StoreErrorCode,
} from './store/port.ts';
export { SqliteApprovalStore } from './store/sqlite.ts';
export { DecisionWaiter, WaitError } from './wait.ts';
export type {
  ApprovedDecision,
  DecisionLookup,
  DecisionWaiterOptions,
  ParkedWait,
  PendingDecision,
  PolledDecision,
  RejectedDecision,
  WaitErrorCode,
  WaitOptions,
  WaitOutcome,
  WaitReason,
  WaitReopening,
  WaitState,
} from './wait.ts';
