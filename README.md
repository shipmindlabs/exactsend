# exactsend

Human approval for an AI assistant's outbound actions that binds to the exact bytes sent to the
provider: single-use, time-limited approvals from someone other than the proposer, and
reconciliation with the provider before any retry.

exactsend does not send anything itself. It holds no connection, no queue and no credentials. It
decides whether an approved action may be sent, and when the answer is yes it hands the approved
bytes to the adapter registered for that action type and records what came back. Every refusal is
a code with a rule behind it, and the tables below list all of them.

An approval is only worth something if it names precisely what was approved. So the first piece is
the naming: a canonical encoding of a proposed action, and a SHA-256 digest over those bytes. The
rest of the flow refers to that digest.

## What an approval binds

- **One revision of one proposal, by digest.** The digest submitted with the decision has to be the
  digest of the revision named, so an edit that lands between reading and deciding is refused
  instead of carried over.
- **The rendered bytes, not the draft.** What the adapter produces — template, footer, rewritten
  links — is part of what was approved. Two renders of the same draft digest the same; a render
  that moved refuses with `render-drift` before anything is consumed.
- **One send.** Consumption is a single step that marks the approval spent and writes the execution
  row with it, so a second `execute` reads `already-consumed`. A second approval of the same
  revision does not buy a second send: it reads `revision-already-sent`.
- **A window and a TTL.** Expiry and the revision's window are both checked at execution time, not
  at decision time.
- **A named human other than the proposer,** holding a role the action type registered. An approver
  whose kind is `agent` is refused, and no option relaxes that.

## What it cannot promise

- **Consuming an approval and the provider send are not one transaction.** The approval is marked
  consumed and the execution row committed first; the provider call happens after that commit and
  its result is written as a second step. A crash in between leaves the row in `dispatching`, which
  is the honest state: the bytes may or may not be on the wire. `resume(executionKey)` settles that
  gap — resending under the same derived execution key when the provider deduplicates, asking the
  provider first when it does not, and parking the row for a human when neither is possible. It
  never guesses, because a guess is either a duplicate send or a lost one.
- **A digest is bytes, not meaning.** Strings are hashed as exact UTF-8 with no Unicode
  normalization, so `caf\u00e9` and `cafe\u0301` digest differently even though they look alike.
  Approving one does not approve the other, and nothing here will tell you the two were meant to be
  the same text.
- **`sent` is what the provider said, not what a recipient read.** `delivered` is an `unknown` that
  a later status query confirmed; it is not a read receipt, and `unknown` is an answer a provider is
  allowed to give.
- **Identity is the caller's.** A principal arrives as `{ id, kind, roles }` and is taken as given.
  The rules about humans, proposers and roles are enforced against that input; nobody is
  authenticated. A caller that fills in `kind: 'human'` for an agent has lied to the desk, and no
  check here can see it.
- **There is no adapter for social platforms.** Email and webhooks ship. A platform that carries its
  own approval semantics, rate limits and deletion rules needs an adapter written where that
  platform is understood.
- **It does not decide what to propose.** Whether an action is a good idea is the human's question;
  exactsend only makes sure the human answered it about these exact bytes.

### Every refusal has a code

Each stage throws its own error class carrying a `code` and the `path` of the offending value, and
every code it can throw is listed here:

| error | refusals |
| --- | --- |
| `CanonicalError` | [what the encoding refuses](#what-it-refuses) |
| `RegistryError` | [registry refusals](#registry-refusals) |
| `ProposalError` | [proposal refusals](#proposal-refusals) |
| `ApprovalError` | [approval refusals](#approval-refusals) |
| `BlockerError` | [blocker refusals](#blocker-refusals) |
| `WaitError` | [wait refusals](#wait-refusals) |
| `ExecuteError` | [execution refusals](#execution-refusals) |
| `StoreError` | `unknown-approval`, `unknown-execution`, `duplicate-execution-key` |

## Status

This phase ships the action digest, the action type registry, proposals that hold the rendered wire
bytes, the approval decision itself, batch approvals over listed items, the adapters that render and
send, blockers that hold a draft until a named human clears them, single-use consumption at
execution time, in memory or on `node:sqlite`, reconciliation with the provider before any retry, a
sweep over the executions a crash left open, and a bounded wait that parks an action nobody decided
on instead of hanging.

## Usage

```ts
import { actionDigest, canonicalBytes, CanonicalError } from 'exactsend';

const action = { to: 'ops@example.com', subject: 'Invoice 41', minorUnits: 1200 };

const digest = await actionDigest(action); // 64 lowercase hex characters
const bytes = canonicalBytes(action); // what the digest was taken over

try {
  await actionDigest({ amount: 12.5 });
} catch (error) {
  if (error instanceof CanonicalError) {
    console.error(error.code, error.path); // NON_INTEGER_NUMBER $.amount
  }
}
```

## The encoding

- Every encoding starts with the domain label `exactsend/v1\n`, so a digest from this scheme cannot
  be replayed as a digest from another one.
- Object keys are sorted by UTF-16 code units, so key order never changes a digest.
- Strings are encoded as exact UTF-8 with no Unicode normalization. `caf\u00e9` and `cafe\u0301`
  look alike and digest differently, because they are different bytes on the wire.
- Numbers are safe integers only. Pass money as minor units or as a string.
- Every value is tagged and length-prefixed, so no two different inputs can produce the same byte
  stream by shifting a boundary.

## What it refuses

Refusals throw `CanonicalError` with a `code` and the `path` of the offending value.

| code | refused value |
| --- | --- |
| `NON_INTEGER_NUMBER` | `12.5`, `NaN`, `Infinity` |
| `UNSAFE_INTEGER` | integers beyond `2^53 - 1` |
| `UNDEFINED` | `undefined`, including as a property value |
| `FUNCTION` | functions |
| `SYMBOL` | symbols |
| `BIGINT` | `1n` |
| `DATE` | `Date` |
| `MAP` / `SET` | `Map`, `Set` |
| `CLASS_INSTANCE` | anything that is not a plain object or array |
| `LONE_SURROGATE` | strings with an unpaired surrogate |
| `CIRCULAR_REFERENCE` | a value that contains itself |

The lone surrogate case is the subtle one: `TextEncoder` silently turns an unpaired surrogate into
U+FFFD, so two different strings would otherwise share a digest.

## Action types

An action type exists because code registers it, never because configuration mentions it.

```ts
import { defineActionType, Registry } from 'exactsend';

const emailSend = defineActionType({
  name: 'email.send',
  reversible: false,
  ttlMs: 10 * 60_000,
  maxWindowMs: 60 * 60_000,
  approverRoles: ['ops-lead', 'finance'],
  maxBatch: 5,
  adapter: emailAdapter,
});

const registry = new Registry([emailSend]);
```

Every registered type requires approval. `reversible` says only whether a sent action can be taken
back, which later phases use to decide how hard reconciliation has to work.

A name nobody registered has no policy to read, so it reads as its own worst case, and there is no
adapter to run it with:

```ts
registry.policyFor('email.sned');
// { registered: false, reversible: false, approvalRequired: true, executable: false, ... }

registry.adapterFor('email.sned'); // RegistryError: unknown-action-type
```

### Overrides may only tighten

`applyPolicyOverrides` takes parsed JSON against a closed schema — `ttlMs`, `approverRoles` and
`maxBatch` per registered type — and returns a new registry. Nothing else is accepted, so
configuration can never name a command, a module or a path:

```ts
const tightened = registry.applyPolicyOverrides({
  'email.send': { ttlMs: 60_000, approverRoles: ['finance'], maxBatch: 2 },
});
```

A longer TTL, an added role, a larger batch or a `reversible` flag are refused rather than applied.

### Registry refusals

Refusals throw `RegistryError` with a `code` and the `path` of the offending value.

| code | refused |
| --- | --- |
| `duplicate-action-type` | two definitions registering the same name |
| `invalid-action-type` | a definition whose own fields do not hold together |
| `unknown-action-type` | resolving an adapter for a name no code registers |
| `invalid-overrides` | overrides that are not a JSON object of type names |
| `unknown-override-type` | an override for a name that is not registered |
| `unknown-override-key` | any key outside `ttlMs`, `approverRoles`, `maxBatch` |
| `reversible-not-overridable` | a `reversible` flag in configuration |
| `invalid-override-value` | a value of the wrong type or outside its range |
| `ttl-not-tightened` | a TTL longer than the registered one |
| `role-not-registered` | an approver role the code never registered |
| `batch-not-tightened` | a batch larger than the registered one |

## Adapters

An adapter owns both halves of one action type: it renders the bytes the provider will receive, and
it sends exactly those bytes.

```ts
import { actionAdapter, emailAdapter, FakeEmailProvider } from 'exactsend';

const provider = new FakeEmailProvider();
const adapter = actionAdapter(emailAdapter({ provider }));
// ... then defineActionType({ name: 'email.send', adapter, ... })
```

`Adapter` is the shape you write: `render(draft, target)`, `send(bytes, { executionKey })`, a
`honoursIdempotencyKey` claim and an optional `queryStatus(executionKey)`. `actionAdapter` turns it
into what the registry takes, so an adapter never has to know about revisions or approvals — it is
handed the approved bytes and the key to send them under.

`honoursIdempotencyKey` is a claim about the provider, not about the header: sending an
`Idempotency-Key` is not the same as the endpoint deduplicating on it, so the claim belongs to
whoever knows the endpoint. Reconciliation reads it to decide whether a retry under the same
execution key is safe or has to be asked about first. `queryStatus` answers `sent`, `not-sent` or
`unknown`, and `unknown` is an honest answer a provider is allowed to give.

`emailAdapter({ provider, template })` renders a template to UTF-8 bytes and delivers them with the
execution key as the provider's idempotency key. `FakeEmailProvider` is that provider in memory: it
keeps every delivery for a test to read, and answers a repeated key with the reference it already
gave instead of delivering twice.

`WebhookAdapter` is the generic one. It renders `{ target, draft }` as JSON with sorted keys, so two
drafts differing only in key order render the same bytes and digest the same, and POSTs those bytes
with `Content-Type: application/json` and `Idempotency-Key: <executionKey>` through an injected
`fetch`. A response that is not `ok` throws, which the executor records as a failed execution.

```ts
import { WebhookAdapter } from 'exactsend';

const hook = actionAdapter(
  new WebhookAdapter({
    url: 'https://example.com/hooks/send',
    fetch: post, // (url, { method, headers, body }) => { ok, status, text() }
    honoursIdempotencyKey: true,
  }),
);
```

Only email and webhooks ship here. A platform with its own approval semantics needs its own
adapter, written where that platform is understood. There is deliberately no social adapter: what
`sent` means on such a platform, and what happens on a delete or an edit, is a decision for whoever
runs that account, not a default this library should pick.

## Proposals

A proposal is a rendered action, not a draft. `propose` asks the type's adapter to render the final
bytes the provider will receive — template, signature, unsubscribe footer, rewritten links — and
stores them as revision 1. An adapter therefore implements `render(request)` next to `send(action)`.

```ts
import { ProposalStore } from 'exactsend';

const proposals = new ProposalStore(registry);

const proposal = await proposals.propose({
  type: 'email.send',
  target: 'ops@example.com',
  draft: { subject: 'Invoice 41', body: 'Attached.' },
  attachments: [{ filename: 'invoice-41.pdf', bytes: pdf }],
  window: { notBefore: Date.now(), notAfter: Date.now() + 15 * 60_000 },
  proposer: 'assistant-7',
});

const [revision] = proposal.revisions;
revision.payload; // the exact bytes that will go out
revision.digest; // what an approver will be approving
```

The digest covers the type, the target, the SHA-256 of the payload bytes, the attachment SHA-256
values in their order, and the window `{ notBefore, notAfter }`. It does not cover the draft: a
footer the adapter adds is part of what gets approved, and two renders of the same draft digest the
same. A window wider than the type's `maxWindowMs` is refused rather than clamped.

`edit(proposalId, draft)` and `reschedule(proposalId, window)` re-render and append revision n+1
with its own digest. An earlier revision is never mutated, so an approval of revision 1 can never be
read as an approval of revision 2.

### Proposal refusals

Refusals throw `ProposalError` with a `code` and the `path` of the offending value.

| code | refused |
| --- | --- |
| `unknown-proposal` | an id no proposal has |
| `invalid-target` | a target that is not a non-empty string |
| `invalid-proposer` | a proposer that is not a non-empty string |
| `invalid-draft` | a draft that is not a plain object |
| `invalid-attachment` | an attachment without a filename or without `Uint8Array` bytes |
| `invalid-window` | a window outside `{ notBefore, notAfter }`, out of order, or not epoch milliseconds |
| `window-too-wide` | a window wider than the type's `maxWindowMs` |
| `adapter-cannot-render` | an adapter with no `render`, so there are no bytes to approve |
| `invalid-payload` | a `render` that returns something other than `Uint8Array` |

## Approvals

An approval is a decision by a human other than the proposer, holding a role the action type
allows, over the digest of one revision.

```ts
import { ApprovalDesk } from 'exactsend';

const desk = new ApprovalDesk(registry, proposals);
const revision = proposals.latestRevision(proposal.id);

const approval = desk.approve({
  proposalId: proposal.id,
  revision: revision.number,
  digest: revision.digest,
  approver: { id: 'dana', kind: 'human', roles: ['ops-lead'] },
});

approval.approver; // 'dana'
approval.decidedAt; // read from the clock the desk was built with
approval.expiresAt; // decidedAt + the type's ttlMs
```

The submitted digest has to be the digest of that revision, so a reviewer approves what they saw: a
digest from revision 1 does not approve revision 2, and an edit that lands between reading and
deciding is refused instead of being carried over.

An approver whose kind is `agent` is refused, and no option relaxes that. The proposer cannot
approve their own proposal even while holding an allowed role. A desk takes its clock as
`new ApprovalDesk(registry, proposals, { now })`, so expiry is testable.

### Batches, and what a batch cannot be

`approveBatch` decides several items at once: one approval per listed item, all of them sharing a
`batchId` and one reading of the clock.

```ts
const batch = desk.approveBatch({
  items: [
    { proposalId: first.id, revision: 1, digest: firstDigest },
    { proposalId: second.id, revision: 2, digest: secondDigest },
  ],
  approver: { id: 'dana', kind: 'human', roles: ['ops-lead'] },
});

batch.batchId; // shared by every approval the batch produced
batch.type; // the one action type the batch approves
batch.approvals; // one approval per listed item, in the order they were listed
```

Every single-item rule is applied to every item: its digest has to be the digest of the revision it
names, the approver has to be a human other than that item's proposer, and the roles have to be the
type's. A batch is all-or-nothing. A refused item refuses the batch, naming the item index
alongside the code the single-item rule gave it, and nothing is handed back, so no part of the batch
was decided:

```ts
desk.approveBatch({ items: [fresh, stale], approver: dana });
// ApprovalError: stale-digest at $.items[1].digest
```

What a batch cannot be is a standing permission. `items` names each proposal, revision and digest:
there is no selector, no filter and no `all` argument, so the batch covers exactly what the approver
had in front of them. A proposal created afterwards — a reply that arrives a second later — is not
in the batch and needs its own approval. A batch above the type's `maxBatch` (10 unless the type
says otherwise, and an override may only tighten it) is refused rather than truncated, and a batch
mixing action types is refused too, because each type carries its own TTL, roles and batch size. A
single `approve` belongs to no batch, so its `batchId` is null.

### Approval refusals

Refusals throw `ApprovalError` with a `code` and the `path` of the offending value. In a batch the
path is prefixed with the index of the item that was refused.

| code | refused |
| --- | --- |
| `invalid-approver` | an approver without an id, a known kind or a list of roles |
| `unknown-revision` | a revision number this proposal does not have |
| `agent-approver` | an approver whose kind is `agent` |
| `self-approval` | an approver whose id is the proposer |
| `role-not-allowed` | an approver holding none of the type's `approverRoles` |
| `superseded-revision` | a revision an edit or a reschedule has replaced |
| `stale-digest` | a digest that is not the digest of that revision |
| `open-blocker` | a draft with a blocker no human has resolved |
| `invalid-batch` | `items` that is not a non-empty array of proposal, revision and digest |
| `batch-too-large` | more items than the type's `maxBatch` |
| `mixed-action-types` | items that are not all of one action type |

## Blockers

A blocker is an open question on a draft. While one is open the draft is not approvable and not
sendable, and a named human is the only one who can clear it.

```ts
import { BlockerBook } from 'exactsend';

const blockers = new BlockerBook(proposals);
const desk = new ApprovalDesk(registry, proposals, { blockers });
const executor = new Executor(registry, proposals, store, { blockers });

const blocker = blockers.addBlocker(proposal.id, {
  by: { id: 'assistant-7', kind: 'agent', roles: ['assistant'] },
  note: 'the total does not match the ledger',
});

blockers.openIds(proposal.id); // [blocker.id]
blockers.resolveBlocker(blocker.id, { by: { id: 'dana', kind: 'human', roles: ['ops-lead'] } });
```

Raising one needs no authority: any principal may do it, agents included, because noticing that
something is wrong is not the same as deciding it is settled. Clearing one does need authority, so
`resolveBlocker` takes a human principal with a non-empty id and refuses an `agent` with
`agent-resolver` — the agent that raised a blocker cannot clear its own way through, and no option
relaxes that. A blocker resolves once, and a second attempt reads as `already-resolved`.

`approve` and `approveBatch` read the open blockers when the decision is made, not when the draft
was written, so a blocker opened while the approver was reading still refuses the approval with
`open-blocker`. The refusal names the ids that are open, both in its message and on
`error.blockers`, so the desk can say what has to be resolved. In a batch it also names the index of
the blocked item, and nothing is handed back, so no part of the batch was decided.

`execute` reads them again. A blocker opened after the approval and before the send refuses the
execution with `open-blocker` before anything is consumed: the approval stays unspent, the provider
is never called, and the same approval still buys its one send once a human has resolved the
blocker.

A desk or an executor built without `{ blockers }` has no book to read, so nothing is blocked. The
book takes its clock as `new BlockerBook(proposals, { now })`, and `addBlocker` names a draft that
exists, so an id no proposal has refuses with `ProposalError: unknown-proposal`.

### Blocker refusals

Refusals throw `BlockerError` with a `code` and the `path` of the offending value.

| code | refused |
| --- | --- |
| `invalid-proposal` | a proposalId that is not a non-empty string |
| `invalid-raiser` | a raiser without an id, a known kind or a list of roles |
| `invalid-note` | a note that is empty or only whitespace |
| `unknown-blocker` | an id no blocker has |
| `invalid-resolver` | a resolver without an id, a known kind or a list of roles |
| `agent-resolver` | a resolver whose kind is `agent` |
| `already-resolved` | a blocker a human already resolved |

## Waiting for a decision

An assistant that proposed something has to wait for a human, and a wait with no end is a queue
that silently grows. `waitForDecision` is bounded on both sides at once: a deadline in wall-clock
milliseconds and a cap on how many times the decision is asked for. Both are required, and neither
has a default.

```ts
import { DecisionWaiter } from 'exactsend';

let now = Date.now();
const waiter = new DecisionWaiter(registry, proposals, decisions);

const outcome = await waiter.waitForDecision(proposal.id, {
  deadlineMs: 5 * 60_000,
  maxPolls: 60,
  intervalMs: 5_000,
  clock: () => now,
  sleep: async (ms) => {
    now += ms;
  },
});

outcome.state; // 'approved', 'rejected' or 'parked'
outcome.reason; // 'wait-deadline' or 'poll-cap' when parked, null otherwise
outcome.polls; // how many times the decision was asked for
outcome.waitedMs; // what the injected clock says the wait cost
```

`decisions` is a `DecisionLookup`: one method, `decisionFor(proposalId)`, answering `pending`,
`approved` or `rejected`. `pending` is the honest answer while nobody has looked at the draft, and
it never settles a wait. An `approved` answer carries the approval id the rest of the flow executes
against; a `rejected` one carries who decided and an optional note.

A deadline longer than the type's `ttlMs` is refused with `deadline-over-ttl` rather than accepted.
An approval is worth nothing longer than its TTL, so a wait that outlives it could only hand back a
decision the policy no longer backs. `intervalMs` defaults to 1000 ms, and the last sleep is
shortened to whatever is left of the deadline, so the deadline holds instead of overshooting by up
to one interval. A decision that arrives on the last allowed poll is returned, not parked: the cap
is read after the answer, not before it.

Both the clock and the sleep are injected, so a test runs the deadline hit, the cap hit and a
decision on the last allowed poll without waiting for real time. Left out, they fall back to
`Date.now` and `setTimeout`.

### Parking, and who reopens it

Either bound running out parks the action instead of returning a pending answer the caller would
have to interpret. A park keeps the reason it was parked for, the detail naming the bound that ran
out, the poll count and the waited time, and the proposal is not polled again: a second
`waitForDecision` on it refuses `already-parked`.

```ts
waiter.parkedFor(proposal.id); // the open park, or null
waiter.reopen(proposal.id, { by: { id: 'dana', kind: 'human', roles: ['ops-lead'] } });
```

Reopening is a human act: a `by` whose kind is `agent` is refused with `agent-reopener`, and no
option relaxes that. The assistant that ran out of patience does not get to grant itself another
round of polling. Once a human has reopened it, the proposal can be waited on again under fresh
bounds. The waiter takes its own clock for the reopening as
`new DecisionWaiter(registry, proposals, decisions, { now })`.

### Wait refusals

Refusals throw `WaitError` with a `code` and the `path` of the offending value.

| code | refused |
| --- | --- |
| `missing-bound` | a wait without `deadlineMs` or without `maxPolls` |
| `invalid-bound` | a bound or interval that is not a positive integer |
| `deadline-over-ttl` | a deadline longer than the type's `ttlMs` |
| `already-parked` | a proposal whose wait is parked and no human has reopened |
| `not-parked` | reopening a proposal with no open park |
| `invalid-reopener` | a `by` without an id or without a known kind |
| `agent-reopener` | a reopener whose kind is `agent` |

## Execution

An approval buys one send. `execute(approvalId)` reads the recorded approval, checks that it has not
expired, that the clock is inside the approved revision's window and that no blocker is open, and
only then consumes it.

Before consuming, it has the adapter render the stored draft again. A template, footer or link
rewrite that moved since the decision renders to another digest, and that digest was never
approved, so `execute` refuses `render-drift`, the provider is never called and the approval stays
unspent. When the render still reproduces the approved digest, the bytes stored with the revision go
out — not the ones just rendered, which are the same bytes only as long as nothing drifted.

An `edit` or `reschedule` after the approval refuses the send with `superseded-revision`, again with
the approval unspent and the provider never called: the proposer replaced those bytes, so the new
revision needs its own approval. `resume` does not apply that rule, because a row that is already
dispatching may be on the wire and still has to be settled.

`ApprovalStore.consumeAndRecordIntent(approvalId, executionKey, now)` is the single step that makes
the send legitimate: it marks the approval consumed only where it was not already consumed, and
writes an execution row in state `dispatching` with it. If the approval was already spent, no row
changes, so `execute` refuses `already-consumed` and the provider is never called. Two concurrent
calls on one approval therefore give one send and one refusal.

One revision buys one send however many people approved it. When another approval of the same
proposal and revision was already consumed, no row changes either: `execute` refuses
`revision-already-sent`, the provider is never called and this approval stays unspent.

```ts
import { Executor, MemoryApprovalStore } from 'exactsend';

const store = new MemoryApprovalStore();
const { approvalId } = await store.recordApproval(approval);

const executor = new Executor(registry, proposals, store);
const execution = await executor.execute(approvalId);

execution.executionKey; // the key the provider call carried, stable for reconciliation
execution.state; // 'sent', 'failed' or 'unknown'
execution.providerRef; // whatever the adapter returned to name the send
```

The adapter's `send` receives the approved bytes, their digest and the `executionKey`, so a provider
that accepts an idempotency key can be given one.

The send itself is not atomic with the store. The provider call happens after that commit, and its
result is written as a second step, so a crash in between leaves a row in `dispatching` — the honest
state, because the bytes may or may not be on the wire and only reconciliation with the provider can
tell. A provider error is recorded as `failed` for the same reason instead of being thrown back as
something to retry: the approval stays consumed.

### The execution key

The execution key is not drawn at random. It is the hex SHA-256 of `exactsend/exec/v1\n` followed by
the approval id, so an execution that crashed between the commit and the result reuses exactly the
key the provider already saw, and two approvals can never share one:

```ts
import { executionKeyFor } from 'exactsend';

await executionKeyFor(approvalId); // 64 lowercase hex characters, the same on every attempt
```

Because consumption is read before the key, a second `execute` on one approval reads as
`already-consumed` rather than as a clash with its own first attempt.

### A timeout is unknown, not failed

A provider that refuses said something: nothing landed. A provider that ran out of time said
nothing at all, so the bytes may already be on its side. Those are different facts, and the
execution row keeps them apart.

An adapter reports the second one by throwing `SendTimeoutError`. A `TimeoutError`, an `AbortError`
and the usual socket codes (`ETIMEDOUT`, `UND_ERR_HEADERS_TIMEOUT` and friends) are read the same
way. It is recognised by shape, never by wording: an ordinary `Error` whose message happens to
mention a timeout is a failure like any other, because nothing about it says the bytes might have
landed.

| state | what it means |
| --- | --- |
| `dispatching` | the row is committed and the provider call has not come back |
| `sent` | the provider answered, and `providerRef` names the send |
| `failed` | the provider refused, so nothing is on its side |
| `unknown` | the call ran out of time, so the bytes may or may not have landed |
| `delivered` | an `unknown` a status query later confirmed |
| `parked` | an `unknown` nothing but a human can resolve; `blocker` is `needs-human` |

`settledAt` stays null for `dispatching`, `unknown` and `parked`: the execution is still open.

### Reconciliation before any retry

`resume(executionKey)` finishes an execution the provider never answered for. A resend is only one
of the three ways out, and never the first thing tried unless the provider deduplicates:

```ts
const unknown = await executor.execute(approvalId); // state 'unknown', settledAt null
const resolved = await executor.resume(unknown.executionKey);
```

- An adapter that claims `honoursIdempotencyKey` is resent under the same execution key. The
  provider recognises the key and answers with the reference it already gave, so a delivery that
  landed is not repeated.
- Otherwise the provider is asked first. `sent` records `delivered` with the reference it names and
  sends nothing. `unknown` parks the row, because a resend could be a second delivery. `not-sent` is
  the only definite answer that lets the approved bytes go out again.
- An adapter with neither capability parks the row straight away: there is no way to tell, and
  guessing is a duplicate send or a lost one.

A `queryStatus` that cannot be reached refuses with `status-unavailable` and leaves the row
`unknown`, so it can be asked again later. Nothing was learned, so nothing is written.

A parked row carries `blocker: 'needs-human'` and the original timeout message alongside the reason
it was parked. It is settled as far as `resume` is concerned: asking again refuses `not-resumable`,
which is also what a `sent`, `failed` or `delivered` row answers.

### The rows a crash left open

A process that crashed holds no execution keys, so the only place its open sends are named is the
store. `resumeOpen` reads them, oldest first, and resumes each one exactly as `resume` would:

```ts
const report = await executor.resumeOpen({ olderThanMs: 5 * 60_000 });

report.startedBefore; // the cutoff the rows were read against
report.swept; // one entry per row, in the order they were read
```

`olderThanMs` is required and has no default. A `dispatching` row younger than one provider call may
be a send that has not come back yet rather than one that never will, so a sweep over everything
open could resume a call still in flight — the duplicate the execution key exists to prevent. The
cutoff is read from the executor's clock, and a bound that is not a positive integer is refused with
`invalid-sweep-bound`.

Each entry names one row and exactly one outcome: `execution` holds what the row settled to and
`refusal` is null, or `refusal` holds the code that refused it and `execution` is null. A row the
provider could not be asked about refuses with `status-unavailable` and stays `unknown`, and the
sweep carries on to the next row, so one provider that cannot be reached does not hold up every
other open send. Only an `ExecuteError` is read that way; anything else ends the sweep.

### Stores

`ApprovalStore` is a port with two implementations, and one contract suite holds both to the same
behaviour. `MemoryApprovalStore` keeps everything in process. `SqliteApprovalStore` persists through
the built-in `node:sqlite` module, so durability costs no runtime dependency:

```ts
import { Executor, SqliteApprovalStore } from 'exactsend';

const store = new SqliteApprovalStore('approvals.db'); // ':memory:' when no path is given
// ... same Executor, same contract
store.close();
```

A numbered migration creates `proposals`, `revisions`, `approvals`, `executions` and `blockers`, and
records itself in a `migrations` table, so reopening a file applies nothing twice. This phase writes
approvals and executions only; the other tables are there for the proposals that later phases
persist.

Consumption is one `BEGIN IMMEDIATE` transaction: the `UPDATE` that marks the approval consumed has
to change exactly one row, the execution row is inserted with it, and any error rolls the whole
transaction back. Taking the write lock before the first read is what makes check-then-write safe
across connections, so two processes on one database file still get one send and one
`already-consumed`, or one `revision-already-sent` when each holds its own approval of the revision.

### Execution refusals

Refusals throw `ExecuteError` with a `code` and the `path` of the offending value.

| code | refused |
| --- | --- |
| `approval-expired` | an approval whose `expiresAt` has passed |
| `outside-window` | a clock outside the approved revision's window |
| `open-blocker` | a draft with a blocker opened before the send |
| `render-drift` | a draft that no longer renders to the approved digest |
| `superseded-revision` | an approval of a revision an edit or a reschedule has since replaced |
| `already-consumed` | an approval an execution already spent |
| `revision-already-sent` | an unspent approval of a revision another approval already spent |
| `unknown-revision` | an approval naming a revision the proposal does not hold |
| `not-resumable` | an execution that is settled or parked, so nothing is left to resolve |
| `status-unavailable` | a provider that could not be asked, leaving the row `unknown` |
| `invalid-sweep-bound` | a sweep whose `olderThanMs` is not a positive integer |

The store refuses with `StoreError`: `unknown-approval` for an id it does not hold,
`unknown-execution` for an unknown execution key, and `duplicate-execution-key` for a key it has
already written.

## Examples

`examples/` wires exactsend into the two approval flows an assistant usually already has. Neither
file installs anything: the SDK shapes they touch are declared locally as plain interfaces, so both
run on Node alone.

```sh
node examples/ai-sdk-tool-approval.ts
node examples/openai-agents-interruptions.ts
```

- `ai-sdk-tool-approval.ts` maps the AI SDK's `approvalId` — which names the question, never the
  approval — onto the proposal, revision and digest a human decides on, and shows the assistant
  being refused when it tries to settle its own question.
- `openai-agents-interruptions.ts` turns each `tool_approval_item` into a proposal, waits under both
  bounds, executes the one a reviewer approved and parks the one nobody looked at, then shows that
  only a human reopens that park.

## A note on regulation

An assistant that writes to candidates — sourcing, scheduling, declining — may be part of a system
falling under Annex III point 4 of the EU AI Act, which covers employment, worker management and
access to self-employment. Obligations for those systems apply from 2 December 2027. exactsend is a
library and makes no compliance claim: nothing here establishes that an obligation is met, and
nothing here is legal advice. What it does is leave a record of which human approved which exact
bytes, when, and what the provider said afterwards.

## Development

Requires Node >= 22.18, which runs the TypeScript sources directly. There are no runtime
dependencies.

```sh
npm install
npm test
npm run typecheck
```

---

Maintained by [Shipmind Labs](https://shipmindlabs.com).
