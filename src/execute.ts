import type { ProviderStatus, RegisteredAdapter } from './adapters/types.ts';
import type { OpenBlockers } from './blockers.ts';
import type { Proposal, ProposalStore, Revision } from './proposal.ts';
import type { ActionAdapter, Registry } from './registry.ts';
import type { ApprovalStore, DispatchResult, ExecutionRecord } from './store/port.ts';

const EXECUTION_KEY_DOMAIN = 'exactsend/exec/v1\n';

const encoder = new TextEncoder();

const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export type ExecuteErrorCode =
  | 'approval-expired'
  | 'outside-window'
  | 'open-blocker'
  | 'render-drift'
  | 'superseded-revision'
  | 'already-consumed'
  | 'revision-already-sent'
  | 'unknown-revision'
  | 'not-resumable'
  | 'status-unavailable'
  | 'invalid-sweep-bound';

export class ExecuteError extends Error {
  readonly code: ExecuteErrorCode;
  readonly path: string;
  readonly blockers: readonly string[];

  constructor(
    code: ExecuteErrorCode,
    path: string,
    detail: string,
    blockers: readonly string[] = [],
  ) {
    super(`${path}: ${detail}`);
    this.name = 'ExecuteError';
    this.code = code;
    this.path = path;
    this.blockers = Object.freeze([...blockers]);
  }
}

// What an adapter throws when the provider call ran out of time. It answers nothing about
// the bytes, so the execution is recorded unknown rather than failed.
export class SendTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SendTimeoutError';
  }
}

export interface ExecutorOptions {
  readonly now?: () => number;
  readonly blockers?: OpenBlockers;
}

export interface SweepOptions {
  readonly olderThanMs: number;
}

// One row and exactly one outcome: either it settled, or a refusal says why it could not.
export interface SweptExecution {
  readonly executionKey: string;
  readonly execution: ExecutionRecord | null;
  readonly refusal: ExecuteErrorCode | null;
}

export interface SweepReport {
  readonly startedBefore: number;
  readonly swept: readonly SweptExecution[];
}

// Derived from the approval, never drawn at random: an execution that crashed between the
// commit and the result reuses exactly the key the provider already saw, and two approvals
// can never share one.
export async function executionKeyFor(approvalId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(EXECUTION_KEY_DOMAIN + approvalId),
  );
  return toHex(new Uint8Array(digest));
}

export class Executor {
  readonly #registry: Registry;
  readonly #proposals: ProposalStore;
  readonly #store: ApprovalStore;
  readonly #now: () => number;
  readonly #blockers: OpenBlockers | undefined;

  constructor(
    registry: Registry,
    proposals: ProposalStore,
    store: ApprovalStore,
    options: ExecutorOptions = {},
  ) {
    this.#registry = registry;
    this.#proposals = proposals;
    this.#store = store;
    this.#now = options.now ?? (() => Date.now());
    this.#blockers = options.blockers;
  }

  async execute(approvalId: string): Promise<ExecutionRecord> {
    const approval = await this.#store.getApproval(approvalId);
    const proposal = this.#proposals.get(approval.proposalId);
    const revision = findRevision(proposal, approval.revision);
    const adapter = this.#registry.adapterFor(proposal.type);
    const now = this.#now();

    if (now > approval.expiresAt) {
      throw new ExecuteError(
        'approval-expired',
        approvalId,
        `this approval expired at ${String(approval.expiresAt)}, so it decides nothing now`,
      );
    }
    if (now < revision.window.notBefore || now > revision.window.notAfter) {
      throw new ExecuteError(
        'outside-window',
        approvalId,
        'the clock is outside the window the approver saw on this revision',
      );
    }

    // Read again here, not only at the desk: a blocker opened after the approval and before
    // the send refuses the execution with the approval still unspent.
    const open = this.#blockers?.openIds(proposal.id) ?? [];
    if (open.length > 0) {
      throw new ExecuteError(
        'open-blocker',
        approvalId,
        `this draft has open blockers only a human can resolve: ${open.join(', ')}`,
        open,
      );
    }

    // Rendering again before consuming: a template, footer or link rewrite that moved since
    // the decision renders to another digest, and that digest was never approved.
    const rendered = await this.#proposals.rerender(proposal.id, revision.number);
    if (rendered.digest !== approval.digest) {
      throw new ExecuteError(
        'render-drift',
        approvalId,
        `the draft now renders as ${rendered.digest}, not the approved ${approval.digest}`,
      );
    }

    const executionKey = await executionKeyFor(approvalId);

    // Read after the last await before consuming, so an edit that landed while the draft was
    // rendering still refuses the send.
    const latest = this.#proposals.latestRevision(proposal.id).number;
    if (latest > approval.revision) {
      throw new ExecuteError(
        'superseded-revision',
        approvalId,
        `revision ${String(latest)} replaced the approved revision ${String(approval.revision)}, so nothing was sent`,
      );
    }

    const intent = await this.#store.consumeAndRecordIntent(approvalId, executionKey, now);
    if (intent === null) {
      // The store refuses both cases the same way, and only the approval itself tells them
      // apart: one still unspent was refused because another approval spent the revision.
      const refused = await this.#store.getApproval(approvalId);
      if (refused.consumedAt === null) {
        throw new ExecuteError(
          'revision-already-sent',
          approvalId,
          `another approval of revision ${String(approval.revision)} already used its single send, so nothing was sent`,
        );
      }
      throw new ExecuteError(
        'already-consumed',
        approvalId,
        'an execution already consumed this approval, so nothing was sent',
      );
    }

    return await this.#store.recordDispatchResult(
      intent.executionKey,
      await this.#dispatch(adapter, proposal, revision, intent.executionKey),
    );
  }

  // Finishes an execution the provider never answered for. A resend is only one of the three
  // ways out, and never the first thing tried unless the provider deduplicates.
  async resume(executionKey: string): Promise<ExecutionRecord> {
    const execution = await this.#store.getExecution(executionKey);
    if (execution.state !== 'dispatching' && execution.state !== 'unknown') {
      throw new ExecuteError(
        'not-resumable',
        executionKey,
        `an execution in state ${execution.state} has nothing left to resolve`,
      );
    }
    const approval = await this.#store.getApproval(execution.approvalId);
    const proposal = this.#proposals.get(approval.proposalId);
    const revision = findRevision(proposal, approval.revision);
    const adapter = this.#registry.adapterFor(proposal.type);
    const capabilities = adapter as Partial<RegisteredAdapter>;

    if (capabilities.honoursIdempotencyKey === true) {
      return await this.#store.recordDispatchResult(
        executionKey,
        await this.#dispatch(adapter, proposal, revision, executionKey),
      );
    }

    const queryStatus = capabilities.queryStatus;
    if (queryStatus === undefined) {
      return await this.#park(
        execution.executionKey,
        execution.failure,
        `${proposal.type} neither honours idempotency keys nor answers a status query`,
      );
    }

    let status: ProviderStatus;
    try {
      status = await queryStatus.call(adapter, executionKey);
    } catch (error) {
      // Nothing was asked, so nothing is known: the row stays unknown and can be asked again.
      throw new ExecuteError(
        'status-unavailable',
        executionKey,
        `the provider could not be asked about this send: ${message(error)}`,
      );
    }

    if (status.state === 'sent') {
      return await this.#store.recordDispatchResult(executionKey, {
        state: 'delivered',
        settledAt: this.#now(),
        providerRef: status.providerRef,
      });
    }
    if (status.state === 'unknown') {
      return await this.#park(
        executionKey,
        execution.failure,
        `${proposal.type} answered unknown, so a resend could be a second delivery`,
      );
    }
    // not-sent is the only definite answer that lets the approved bytes go out again.
    return await this.#store.recordDispatchResult(
      executionKey,
      await this.#dispatch(adapter, proposal, revision, executionKey),
    );
  }

  // The rows reconciliation is owed: a process that crashed holds no execution keys, so the
  // store is the only place its open sends are named.
  async resumeOpen(options: SweepOptions): Promise<SweepReport> {
    const olderThanMs = checkSweepBound(options.olderThanMs);
    const startedBefore = this.#now() - olderThanMs;
    const open = await this.#store.openExecutions(startedBefore);
    const swept: SweptExecution[] = [];

    for (const row of open) {
      try {
        const execution = await this.resume(row.executionKey);
        swept.push(Object.freeze({ executionKey: row.executionKey, execution, refusal: null }));
      } catch (error) {
        // One row nobody could settle does not hold up every other open send, so the refusal
        // is reported against its own key and the sweep carries on.
        if (!(error instanceof ExecuteError)) {
          throw error;
        }
        swept.push(
          Object.freeze({
            executionKey: row.executionKey,
            execution: null,
            refusal: error.code,
          }),
        );
      }
    }

    return Object.freeze({ startedBefore, swept: Object.freeze(swept) });
  }

  async #dispatch(
    adapter: ActionAdapter,
    proposal: Proposal,
    revision: Revision,
    executionKey: string,
  ): Promise<DispatchResult> {
    try {
      // The stored bytes, not the ones just rendered: the approver's bytes go on the wire.
      const sent: unknown = await adapter.send({
        type: proposal.type,
        target: proposal.target,
        digest: revision.digest,
        executionKey,
        payload: revision.payload,
        attachments: revision.attachments,
      });
      return {
        state: 'sent',
        settledAt: this.#now(),
        providerRef: typeof sent === 'string' ? sent : null,
      };
    } catch (error) {
      if (isTimeout(error)) {
        return { state: 'unknown', settledAt: null, failure: message(error) };
      }
      return { state: 'failed', settledAt: this.#now(), failure: message(error) };
    }
  }

  async #park(
    executionKey: string,
    failure: string | null,
    detail: string,
  ): Promise<ExecutionRecord> {
    return await this.#store.recordDispatchResult(executionKey, {
      state: 'parked',
      settledAt: null,
      blocker: 'needs-human',
      failure: failure === null ? detail : `${failure} (${detail})`,
    });
  }
}

// Recognised by shape, not by wording: an ordinary Error whose message mentions a timeout is
// a failure like any other, because nothing about it says the bytes might have landed.
function isTimeout(error: unknown): boolean {
  if (error instanceof SendTimeoutError) {
    return true;
  }
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const shape = error as { name?: unknown; code?: unknown };
  if (shape.name === 'TimeoutError' || shape.name === 'AbortError') {
    return true;
  }
  return typeof shape.code === 'string' && TIMEOUT_CODES.has(shape.code);
}

// No default: a dispatching row younger than one provider call may be a send that has not come
// back yet, and resuming it would be the duplicate the key exists to prevent.
function checkSweepBound(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new ExecuteError(
      'invalid-sweep-bound',
      '$.olderThanMs',
      'olderThanMs must be a positive integer number of milliseconds, and there is no default',
    );
  }
  return value as number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findRevision(proposal: Proposal, number: number): Revision {
  for (const revision of proposal.revisions) {
    if (revision.number === number) {
      return revision;
    }
  }
  throw new ExecuteError(
    'unknown-revision',
    `${proposal.id}#${String(number)}`,
    'this proposal has no revision with that number',
  );
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}
