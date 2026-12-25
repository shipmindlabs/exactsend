import type { OpenBlockers } from './blockers.ts';
import type { Proposal, ProposalStore, Revision } from './proposal.ts';
import type { Registry } from './registry.ts';

export type ApprovalErrorCode =
  | 'invalid-approver'
  | 'unknown-revision'
  | 'agent-approver'
  | 'self-approval'
  | 'role-not-allowed'
  | 'superseded-revision'
  | 'stale-digest'
  | 'open-blocker'
  | 'invalid-batch'
  | 'batch-too-large'
  | 'mixed-action-types';

export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;
  readonly path: string;
  readonly detail: string;
  readonly blockers: readonly string[];

  constructor(
    code: ApprovalErrorCode,
    path: string,
    detail: string,
    blockers: readonly string[] = [],
  ) {
    super(`${path}: ${detail}`);
    this.name = 'ApprovalError';
    this.code = code;
    this.path = path;
    this.detail = detail;
    this.blockers = Object.freeze([...blockers]);
  }
}

export type PrincipalKind = 'human' | 'agent';

export interface Principal {
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly roles: readonly string[];
}

export interface ApprovalRequest {
  readonly proposalId: string;
  readonly revision: number;
  readonly digest: string;
  readonly approver: Principal;
}

export interface Approval {
  readonly proposalId: string;
  readonly revision: number;
  readonly digest: string;
  readonly approver: string;
  readonly decidedAt: number;
  readonly expiresAt: number;
  readonly batchId: string | null;
}

export interface BatchItem {
  readonly proposalId: string;
  readonly revision: number;
  readonly digest: string;
}

export interface BatchApprovalRequest {
  readonly items: readonly BatchItem[];
  readonly approver: Principal;
}

export interface BatchApproval {
  readonly batchId: string;
  readonly type: string;
  readonly approvals: readonly Approval[];
}

export interface ApprovalDeskOptions {
  readonly now?: () => number;
  readonly blockers?: OpenBlockers;
}

export class ApprovalDesk {
  readonly #registry: Registry;
  readonly #proposals: ProposalStore;
  readonly #now: () => number;
  readonly #blockers: OpenBlockers | undefined;

  constructor(registry: Registry, proposals: ProposalStore, options: ApprovalDeskOptions = {}) {
    this.#registry = registry;
    this.#proposals = proposals;
    this.#now = options.now ?? (() => Date.now());
    this.#blockers = options.blockers;
  }

  approve(request: ApprovalRequest): Approval {
    return this.#decide(request, checkApprover(request.approver), null, this.#now());
  }

  // One approval per listed item under a shared batchId, with every single-item rule applied to
  // each item. The items are the ones listed: there is no selector, no filter and no 'all', so a
  // proposal made after the batch was decided is not covered by it.
  approveBatch(request: BatchApprovalRequest): BatchApproval {
    const items = checkItems(request.items);
    const approver = checkApprover(request.approver);
    const type = this.#proposals.get(items[0]!.proposalId).type;
    const maxBatch = this.#registry.policyFor(type).maxBatch;

    if (items.length > maxBatch) {
      throw new ApprovalError(
        'batch-too-large',
        '$.items',
        `${String(items.length)} items is more than the ${String(maxBatch)} ${type} approves at once`,
      );
    }
    for (const [index, item] of items.entries()) {
      const itemType = this.#proposals.get(item.proposalId).type;
      if (itemType !== type) {
        throw new ApprovalError(
          'mixed-action-types',
          `$.items[${String(index)}].proposalId`,
          `a batch of ${type} cannot also approve ${itemType}, which carries its own policy`,
        );
      }
    }

    // One clock reading and one id for the whole batch, and nothing is handed back until every
    // item passed, so a refused item leaves no part of the batch decided.
    const batchId = crypto.randomUUID();
    const decidedAt = this.#now();
    const approvals: Approval[] = [];
    for (const [index, item] of items.entries()) {
      try {
        approvals.push(this.#decide(item, approver, batchId, decidedAt));
      } catch (error) {
        throw error instanceof ApprovalError ? atItem(error, index) : error;
      }
    }
    return Object.freeze({ batchId, type, approvals: Object.freeze(approvals) });
  }

  #decide(
    item: BatchItem,
    approver: Principal,
    batchId: string | null,
    decidedAt: number,
  ): Approval {
    const proposal = this.#proposals.get(item.proposalId);
    const revision = findRevision(proposal, item.revision);
    const policy = this.#registry.policyFor(proposal.type);

    if (approver.kind === 'agent') {
      throw new ApprovalError(
        'agent-approver',
        '$.approver.kind',
        'only a human can approve an action, and no option relaxes that',
      );
    }
    if (approver.id === proposal.proposer) {
      throw new ApprovalError(
        'self-approval',
        '$.approver.id',
        'the proposer cannot approve their own proposal',
      );
    }
    if (!approver.roles.some((role) => policy.approverRoles.includes(role))) {
      throw new ApprovalError(
        'role-not-allowed',
        '$.approver.roles',
        `none of these roles approves ${proposal.type}`,
      );
    }
    const latest = this.#proposals.latestRevision(proposal.id).number;
    if (revision.number !== latest) {
      throw new ApprovalError(
        'superseded-revision',
        `${proposal.id}#${String(revision.number)}`,
        `revision ${String(latest)} replaced this one, so it can no longer be approved`,
      );
    }
    if (item.digest !== revision.digest) {
      throw new ApprovalError(
        'stale-digest',
        '$.digest',
        `this is not the digest of revision ${String(revision.number)}, so it is not what was reviewed`,
      );
    }

    // Read when the decision is made, not when the draft was: a blocker opened while the
    // approver was reading still refuses the approval.
    const open = this.#blockers?.openIds(proposal.id) ?? [];
    if (open.length > 0) {
      throw new ApprovalError(
        'open-blocker',
        '$.proposalId',
        `this draft has open blockers only a human can resolve: ${open.join(', ')}`,
        open,
      );
    }

    return Object.freeze({
      proposalId: proposal.id,
      revision: revision.number,
      digest: revision.digest,
      approver: approver.id,
      decidedAt,
      expiresAt: decidedAt + policy.ttlMs,
      batchId,
    });
  }
}

// A refused item refuses the batch, and the refusal names which item it was while keeping the
// code the single-item rule gave it.
function atItem(error: ApprovalError, index: number): ApprovalError {
  const base = `$.items[${String(index)}]`;
  const path = error.path.startsWith('$.') ? `${base}${error.path.slice(1)}` : base;
  return new ApprovalError(error.code, path, error.detail, error.blockers);
}

function findRevision(proposal: Proposal, number: number): Revision {
  for (const revision of proposal.revisions) {
    if (revision.number === number) {
      return revision;
    }
  }
  throw new ApprovalError(
    'unknown-revision',
    `${proposal.id}#${String(number)}`,
    'this proposal has no revision with that number',
  );
}

function checkItems(value: unknown): readonly BatchItem[] {
  if (!Array.isArray(value)) {
    throw new ApprovalError(
      'invalid-batch',
      '$.items',
      'items must be an array naming each proposal, revision and digest to approve',
    );
  }
  const list = value as unknown[];
  if (list.length === 0) {
    throw new ApprovalError('invalid-batch', '$.items', 'a batch approves at least one item');
  }
  const copies: BatchItem[] = [];
  let index = 0;
  for (const entry of list) {
    const path = `$.items[${String(index)}]`;
    if (typeof entry !== 'object' || entry === null) {
      throw new ApprovalError(
        'invalid-batch',
        path,
        'an item must be an object holding proposalId, revision and digest',
      );
    }
    const record = entry as Record<string, unknown>;
    const proposalId = record.proposalId;
    const revision = record.revision;
    const digest = record.digest;

    if (typeof proposalId !== 'string' || proposalId.length === 0) {
      throw new ApprovalError(
        'invalid-batch',
        `${path}.proposalId`,
        'proposalId must be a non-empty string naming one proposal',
      );
    }
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) {
      throw new ApprovalError(
        'invalid-batch',
        `${path}.revision`,
        'revision must be the number of the revision that was reviewed',
      );
    }
    if (typeof digest !== 'string' || digest.length === 0) {
      throw new ApprovalError(
        'invalid-batch',
        `${path}.digest`,
        'digest must be the digest of that revision',
      );
    }
    copies.push(Object.freeze({ proposalId, revision: revision as number, digest }));
    index += 1;
  }
  return Object.freeze(copies);
}

function checkApprover(value: unknown): Principal {
  if (typeof value !== 'object' || value === null) {
    throw new ApprovalError(
      'invalid-approver',
      '$.approver',
      'approver must be a principal holding id, kind and roles',
    );
  }
  const record = value as Record<string, unknown>;
  const id = record.id;
  const kind = record.kind;
  const roles = record.roles;

  if (typeof id !== 'string' || id.length === 0) {
    throw new ApprovalError(
      'invalid-approver',
      '$.approver.id',
      'id must be a non-empty string naming who decided',
    );
  }
  if (!isPrincipalKind(kind)) {
    throw new ApprovalError(
      'invalid-approver',
      '$.approver.kind',
      "kind must be 'human' or 'agent'",
    );
  }
  if (!Array.isArray(roles)) {
    throw new ApprovalError(
      'invalid-approver',
      '$.approver.roles',
      'roles must be an array of role names',
    );
  }
  const list = roles as unknown[];
  if (list.some((role) => typeof role !== 'string' || role.length === 0)) {
    throw new ApprovalError(
      'invalid-approver',
      '$.approver.roles',
      'every role must be a non-empty string',
    );
  }
  return Object.freeze({ id, kind, roles: Object.freeze([...(list as string[])]) });
}

function isPrincipalKind(value: unknown): value is PrincipalKind {
  return value === 'human' || value === 'agent';
}
