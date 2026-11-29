import type { Principal, PrincipalKind } from './approve.ts';
import type { ProposalStore } from './proposal.ts';

export type BlockerErrorCode =
  | 'invalid-proposal'
  | 'invalid-raiser'
  | 'invalid-note'
  | 'unknown-blocker'
  | 'invalid-resolver'
  | 'agent-resolver'
  | 'already-resolved';

export class BlockerError extends Error {
  readonly code: BlockerErrorCode;
  readonly path: string;
  readonly detail: string;

  constructor(code: BlockerErrorCode, path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = 'BlockerError';
    this.code = code;
    this.path = path;
    this.detail = detail;
  }
}

export interface Blocker {
  readonly id: string;
  readonly proposalId: string;
  readonly raisedBy: string;
  readonly raisedByKind: PrincipalKind;
  readonly note: string;
  readonly raisedAt: number;
  readonly resolvedBy: string | null;
  readonly resolvedAt: number | null;
}

export interface BlockerRequest {
  readonly by: Principal;
  readonly note: string;
}

export interface BlockerResolution {
  readonly by: Principal;
}

// What the desk and the executor read: the ids of the blockers still open on one draft.
export interface OpenBlockers {
  openIds(proposalId: string): readonly string[];
}

export interface BlockerBookOptions {
  readonly now?: () => number;
}

export class BlockerBook implements OpenBlockers {
  readonly #proposals: ProposalStore;
  readonly #now: () => number;
  readonly #blockers = new Map<string, Blocker>();

  constructor(proposals: ProposalStore, options: BlockerBookOptions = {}) {
    this.#proposals = proposals;
    this.#now = options.now ?? (() => Date.now());
  }

  // Any principal may raise one, agents included: noticing that something is wrong needs no
  // authority, while clearing it does.
  addBlocker(proposalId: string, request: BlockerRequest): Blocker {
    const proposal = this.#proposals.get(checkProposalId(proposalId));
    const by = checkPrincipal(request.by, 'invalid-raiser');
    const note = checkNote(request.note);
    const blocker: Blocker = Object.freeze({
      id: crypto.randomUUID(),
      proposalId: proposal.id,
      raisedBy: by.id,
      raisedByKind: by.kind,
      note,
      raisedAt: this.#now(),
      resolvedBy: null,
      resolvedAt: null,
    });
    this.#blockers.set(blocker.id, blocker);
    return blocker;
  }

  resolveBlocker(blockerId: string, resolution: BlockerResolution): Blocker {
    const current = this.#blocker(blockerId);
    const by = checkPrincipal(resolution.by, 'invalid-resolver');

    if (by.kind === 'agent') {
      throw new BlockerError(
        'agent-resolver',
        '$.by.kind',
        'only a named human resolves a blocker, and no option relaxes that',
      );
    }
    if (current.resolvedAt !== null) {
      throw new BlockerError(
        'already-resolved',
        String(blockerId),
        `${String(current.resolvedBy)} resolved this blocker at ${String(current.resolvedAt)}`,
      );
    }

    const resolved: Blocker = Object.freeze({
      ...current,
      resolvedBy: by.id,
      resolvedAt: this.#now(),
    });
    this.#blockers.set(resolved.id, resolved);
    return resolved;
  }

  get(blockerId: string): Blocker {
    return this.#blocker(blockerId);
  }

  openFor(proposalId: string): readonly Blocker[] {
    const open: Blocker[] = [];
    for (const blocker of this.#blockers.values()) {
      if (blocker.proposalId === proposalId && blocker.resolvedAt === null) {
        open.push(blocker);
      }
    }
    return Object.freeze(open);
  }

  openIds(proposalId: string): readonly string[] {
    return Object.freeze(this.openFor(proposalId).map((blocker) => blocker.id));
  }

  #blocker(blockerId: string): Blocker {
    const blocker = this.#blockers.get(blockerId);
    if (blocker === undefined) {
      throw new BlockerError(
        'unknown-blocker',
        String(blockerId),
        'no blocker with this id was raised',
      );
    }
    return blocker;
  }
}

function checkProposalId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BlockerError(
      'invalid-proposal',
      '$.proposalId',
      'proposalId must be a non-empty string naming the draft that is blocked',
    );
  }
  return value;
}

function checkNote(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BlockerError(
      'invalid-note',
      '$.note',
      'note must be a non-empty string saying what is open',
    );
  }
  return value;
}

function checkPrincipal(value: unknown, code: 'invalid-raiser' | 'invalid-resolver'): Principal {
  if (typeof value !== 'object' || value === null) {
    throw new BlockerError(code, '$.by', 'by must be a principal holding id, kind and roles');
  }
  const record = value as Record<string, unknown>;
  const id = record.id;
  const kind = record.kind;
  const roles = record.roles;

  if (typeof id !== 'string' || id.length === 0) {
    throw new BlockerError(code, '$.by.id', 'id must be a non-empty string naming who acts');
  }
  if (!isPrincipalKind(kind)) {
    throw new BlockerError(code, '$.by.kind', "kind must be 'human' or 'agent'");
  }
  if (!Array.isArray(roles)) {
    throw new BlockerError(code, '$.by.roles', 'roles must be an array of role names');
  }
  const list = roles as unknown[];
  if (list.some((role) => typeof role !== 'string' || role.length === 0)) {
    throw new BlockerError(code, '$.by.roles', 'every role must be a non-empty string');
  }
  return Object.freeze({ id, kind, roles: Object.freeze([...(list as string[])]) });
}

function isPrincipalKind(value: unknown): value is PrincipalKind {
  return value === 'human' || value === 'agent';
}
