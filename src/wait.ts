import type { Principal, PrincipalKind } from './approve.ts';
import type { ProposalStore } from './proposal.ts';
import type { Registry } from './registry.ts';

const DEFAULT_INTERVAL_MS = 1_000;

export type WaitErrorCode =
  | 'missing-bound'
  | 'invalid-bound'
  | 'deadline-over-ttl'
  | 'already-parked'
  | 'not-parked'
  | 'invalid-reopener'
  | 'agent-reopener';

export class WaitError extends Error {
  readonly code: WaitErrorCode;
  readonly path: string;
  readonly detail: string;

  constructor(code: WaitErrorCode, path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = 'WaitError';
    this.code = code;
    this.path = path;
    this.detail = detail;
  }
}

export type WaitReason = 'wait-deadline' | 'poll-cap';

export type WaitState = 'approved' | 'rejected' | 'parked';

export interface PendingDecision {
  readonly state: 'pending';
}

export interface ApprovedDecision {
  readonly state: 'approved';
  readonly approvalId: string;
  readonly decidedBy: string;
}

export interface RejectedDecision {
  readonly state: 'rejected';
  readonly decidedBy: string;
  readonly note?: string | null;
}

export type PolledDecision = PendingDecision | ApprovedDecision | RejectedDecision;

// What one poll asks: whether a human has decided this proposal yet. 'pending' is the honest
// answer while nobody has looked at the draft, and it never settles a wait.
export interface DecisionLookup {
  decisionFor(proposalId: string): PolledDecision | Promise<PolledDecision>;
}

export interface WaitOptions {
  readonly deadlineMs?: number;
  readonly maxPolls?: number;
  readonly intervalMs?: number;
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface WaitOutcome {
  readonly state: WaitState;
  readonly proposalId: string;
  readonly polls: number;
  readonly waitedMs: number;
  readonly approvalId: string | null;
  readonly decidedBy: string | null;
  readonly note: string | null;
  readonly reason: WaitReason | null;
}

export interface ParkedWait {
  readonly id: string;
  readonly proposalId: string;
  readonly reason: WaitReason;
  readonly detail: string;
  readonly polls: number;
  readonly waitedMs: number;
  readonly parkedAt: number;
  readonly reopenedBy: string | null;
  readonly reopenedAt: number | null;
}

export interface WaitReopening {
  readonly by: Principal;
}

export interface DecisionWaiterOptions {
  readonly now?: () => number;
}

interface ParkRequest {
  readonly proposalId: string;
  readonly reason: WaitReason;
  readonly detail: string;
  readonly polls: number;
  readonly startedAt: number;
  readonly parkedAt: number;
}

export class DecisionWaiter {
  readonly #registry: Registry;
  readonly #proposals: ProposalStore;
  readonly #decisions: DecisionLookup;
  readonly #now: () => number;
  readonly #parks = new Map<string, ParkedWait>();

  constructor(
    registry: Registry,
    proposals: ProposalStore,
    decisions: DecisionLookup,
    options: DecisionWaiterOptions = {},
  ) {
    this.#registry = registry;
    this.#proposals = proposals;
    this.#decisions = decisions;
    this.#now = options.now ?? (() => Date.now());
  }

  async waitForDecision(proposalId: string, options: WaitOptions): Promise<WaitOutcome> {
    const proposal = this.#proposals.get(proposalId);
    const deadlineMs = checkBound(options.deadlineMs, '$.deadlineMs', 'a deadline in milliseconds');
    const maxPolls = checkBound(options.maxPolls, '$.maxPolls', 'a poll cap');
    const intervalMs = checkInterval(options.intervalMs);
    const clock = options.clock ?? (() => Date.now());
    const sleep = options.sleep ?? realSleep;
    const ttlMs = this.#registry.policyFor(proposal.type).ttlMs;

    // An approval is worth nothing longer than its ttl, so a wait that outlives it would hand
    // back a decision the policy no longer backs.
    if (deadlineMs > ttlMs) {
      throw new WaitError(
        'deadline-over-ttl',
        '$.deadlineMs',
        `${String(deadlineMs)} ms is longer than the ${String(ttlMs)} ms a decision on ${proposal.type} stays good for`,
      );
    }

    const open = this.parkedFor(proposal.id);
    if (open !== null) {
      throw new WaitError(
        'already-parked',
        proposal.id,
        `this wait parked on ${open.reason} at ${String(open.parkedAt)} and is not polled again until a human reopens it`,
      );
    }

    const startedAt = clock();
    const deadlineAt = startedAt + deadlineMs;
    let polls = 0;

    for (;;) {
      const before = clock();
      if (before >= deadlineAt) {
        return this.#park({
          proposalId: proposal.id,
          reason: 'wait-deadline',
          detail: `no decision within ${String(deadlineMs)} ms`,
          polls,
          startedAt,
          parkedAt: before,
        });
      }

      const decision = await this.#decisions.decisionFor(proposal.id);
      polls += 1;

      if (decision.state === 'approved') {
        const outcome: WaitOutcome = {
          state: 'approved',
          proposalId: proposal.id,
          polls,
          waitedMs: clock() - startedAt,
          approvalId: decision.approvalId,
          decidedBy: decision.decidedBy,
          note: null,
          reason: null,
        };
        return Object.freeze(outcome);
      }
      if (decision.state === 'rejected') {
        const outcome: WaitOutcome = {
          state: 'rejected',
          proposalId: proposal.id,
          polls,
          waitedMs: clock() - startedAt,
          approvalId: null,
          decidedBy: decision.decidedBy,
          note: decision.note ?? null,
          reason: null,
        };
        return Object.freeze(outcome);
      }
      if (polls >= maxPolls) {
        const at = clock();
        return this.#park({
          proposalId: proposal.id,
          reason: 'poll-cap',
          detail: `no decision within ${String(maxPolls)} polls`,
          polls,
          startedAt,
          parkedAt: at,
        });
      }

      // Never sleeps past its own deadline: the last interval is shortened to what is left, so
      // the deadline holds instead of overshooting by up to one interval.
      const left = deadlineAt - clock();
      await sleep(left < intervalMs ? Math.max(left, 0) : intervalMs);
    }
  }

  parkedFor(proposalId: string): ParkedWait | null {
    for (const park of this.#parks.values()) {
      if (park.proposalId === proposalId && park.reopenedAt === null) {
        return park;
      }
    }
    return null;
  }

  reopen(proposalId: string, reopening: WaitReopening): ParkedWait {
    const by = checkReopener(reopening.by);
    if (by.kind === 'agent') {
      throw new WaitError(
        'agent-reopener',
        '$.by.kind',
        'only a human reopens a parked wait, and no option relaxes that',
      );
    }
    const park = this.parkedFor(proposalId);
    if (park === null) {
      throw new WaitError(
        'not-parked',
        String(proposalId),
        'no parked wait on this proposal is open, so there is nothing to reopen',
      );
    }
    const reopened: ParkedWait = Object.freeze({
      ...park,
      reopenedBy: by.id,
      reopenedAt: this.#now(),
    });
    this.#parks.set(reopened.id, reopened);
    return reopened;
  }

  #park(request: ParkRequest): WaitOutcome {
    const park: ParkedWait = Object.freeze({
      id: crypto.randomUUID(),
      proposalId: request.proposalId,
      reason: request.reason,
      detail: request.detail,
      polls: request.polls,
      waitedMs: request.parkedAt - request.startedAt,
      parkedAt: request.parkedAt,
      reopenedBy: null,
      reopenedAt: null,
    });
    this.#parks.set(park.id, park);

    const outcome: WaitOutcome = {
      state: 'parked',
      proposalId: park.proposalId,
      polls: park.polls,
      waitedMs: park.waitedMs,
      approvalId: null,
      decidedBy: null,
      note: null,
      reason: park.reason,
    };
    return Object.freeze(outcome);
  }
}

function checkBound(value: unknown, path: string, noun: string): number {
  if (value === undefined) {
    throw new WaitError(
      'missing-bound',
      path,
      `a bounded wait needs ${noun}, and there is no default`,
    );
  }
  if (!isPositiveInteger(value)) {
    throw new WaitError('invalid-bound', path, `${noun} must be a positive integer`);
  }
  return value;
}

function checkInterval(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_INTERVAL_MS;
  }
  if (!isPositiveInteger(value)) {
    throw new WaitError(
      'invalid-bound',
      '$.intervalMs',
      'intervalMs must be a positive integer number of milliseconds',
    );
  }
  return value;
}

function checkReopener(value: unknown): { readonly id: string; readonly kind: PrincipalKind } {
  if (typeof value !== 'object' || value === null) {
    throw new WaitError('invalid-reopener', '$.by', 'by must be a principal holding id and kind');
  }
  const record = value as Record<string, unknown>;
  const id = record.id;
  const kind = record.kind;

  if (typeof id !== 'string' || id.length === 0) {
    throw new WaitError(
      'invalid-reopener',
      '$.by.id',
      'id must be a non-empty string naming who reopened the wait',
    );
  }
  if (kind !== 'human' && kind !== 'agent') {
    throw new WaitError('invalid-reopener', '$.by.kind', "kind must be 'human' or 'agent'");
  }
  return { id, kind };
}

function realSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}
