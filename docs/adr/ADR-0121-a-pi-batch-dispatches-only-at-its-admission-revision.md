# ADR-0121: A Pi batch dispatches only at its Admission Revision

## Status
Accepted (2026-12-02). Amends ADR-0115: it settles that ADR's Pi open question by refusing on a checkout move rather
than pinning Pi children. Closes loom#226.

## Context
The Pi parent admits a spawn batch once. Its `tool_call` guard checks that the plugin checkout still hashes to the
Runtime Revision the extension loaded. The installed subagent launcher then starts the batch's children over minutes,
and each child loads Loom from the checkout as it stands at that moment. A checkout that moves inside that window
hands every later child a different engine from the one its batch was admitted under.

In loom#226 a parallel session merged into the shared checkout during an 8-child review chunk. The spec-check child
had started before the merge, and it was captured. The 7 reviewer children started after the merge and died before
their Task prompt. The missing-slot branch of `pi/subagent-stop.ts` then terminally rejected each one's Run Directory
capture with `request-bound result N for <agent> was absent or unusable; no typed pre-prompt outcome exists; terminal
capture rejection`. That message named no cause, although the launcher had left `errorMessage`, `stopReason` and
`exitCode` at the slot (the #27 class, on the branch #27 did not fix). Each request then needed a new attempt.

The user decided not to change how Pi loads Loom: children keep loading the checkout, Loom does not load from the
Engine Store, and the subagent extension stays as it is. Both engine-side tiers ship.

## Options Considered
1. **Refuse every remaining child at dispatch, with one named cause (chosen).** It turns silent mid-batch kills into
   one typed, retriable refusal. The cost is that the batch does not complete: the operator must /reload, adopt the
   engine revision if the graph is pinned, and dispatch again.
2. **Pin each Pi child to the Admission Revision through its Materialized Engine.** Declined for now by the user's
   decision. It changes how Loom is installed under Pi, and since the extension's runtime handshake binds its own
   package root, the parent and every child would have to agree on one store copy. Option 1 leaves this option open.
3. **Rely on the readiness barrier.** It checks only emission children, and only after they start on the moved
   checkout. In #226 the children died without a typed pre-prompt outcome.
4. **Name the cause only (tier 2 alone).** The kills and their terminal rejections would remain.

## Decision
**Every child of a Pi batch is judged at dispatch against the batch's Admission Revision. After a move, that child
and every later child of the batch are refused before launch with one Checkout Move, and they stay retriable. Every
missing-slot rejection names what the launcher left at its slot.**

### Tier 1: one run, one revision
- **Typed admission.** `PiSpawnLifecyclePorts.admissionRevision` is an `EngineRevision`, parsed once from the loaded
  Runtime Revision. Every admitted batch is staged with the launch bridge as `{sessionId, toolCallId, admittedAt}`,
  whether or not it has emission launches; the ledger claim is `staged-launches`. `stage` takes the batch identity
  once, from that admission: a staged emission launch carries only its slot and expectation, so no launch can name
  another batch. Emission readiness binds the same `admittedAt`, so the untyped per-launch `revision` is gone.
- **One dispatch state per batch.** The bridge keeps each batch's `BatchDispatchRevision`: `open {admittedAt}` until
  a child is refused, then `refused {move, slots}`. The refused state reads its Admission Revision from the move
  (`admissionRevisionOf`), so the batch holds one copy of it. `slots` (`RefusedSlots`) is a non-empty tuple of the
  typed launch slots refused, each recorded once, so a refusal cannot name zero children. `checkout-moved` is minted
  only by `checkoutMoveBetween(admittedAt, now)`, which returns no move for equal revisions.
- **The guard is the resolve handshake.** For each child, just before it spawns the child, the launcher emits
  `resolve` on `loom:subagent-launch:v2` in the parent process. It does this for every child whose model it can name
  exactly, not only for emission children. For a child of a staged batch, the bridge (`pi/emission-launch-bridge.ts`)
  answers with the pure `judgeChildDispatch(batch, slot, observe)` (`engine/src/core/checkout-move.ts`), observing
  the checkout through `observeLoomCheckout`:
  - the same revision: the child is admitted (`{kind: "admitted"}`, which carries nothing);
  - another revision: `checkout-moved`, which names both revisions;
  - a checkout that cannot be hashed: `checkout-unreadable`, so the guard fails closed.

  A refusal is the batch's next dispatch state, with the child's slot added. The first refusal is sticky. Each later
  child of the batch gets the same cause without another hash, even if the checkout moves back.
- **One named cause.** The child is refused with
  `checkout moved: admitted at <X>, now <Y> — /reload and resume.`, followed by the exact `adopt-engine-revision`
  command. The launcher fails the child before spawn, so it runs no process and makes no model request.
- **Retriable.** At `tool_result`, `dispatchPiSubagentStop` calls the bridge's `settleToolCall`, which returns the
  batch's refusal and drops the staged batch in one step, so no caller can read the refusal after the batch is gone.
  `removeToolCall` remains only for rolling back an admission. The pure `disposeBatchSlots`
  (`engine/src/core/slot-disposition.ts`) then gives every slot of the batch one disposition, and renders the cause
  once:
  - `refused-before-launch` for a slot the guard refused, whatever came back at its index;
  - `settle` for a slot a result answers;
  - `missing` for any other slot.

  Each settlement step switches on that disposition. Settlement:
  - leads with `Loom refused N of M children of this batch before launch: <cause>`;
  - leaves the refused slots out of the missing-result reconciliation and out of the shared-fault guess;
  - never captures, rejects or applies a refused slot's result, so its issued request keeps its authority, and names
    the slot with a cause-neutral notice that points at the batch notice;
  - withdraws the Request Attempt Claim (ADR-0119) the slot's correlator took at admission
    (`withdrawRefusedAttemptClaims`), under the reserved item's own spawn identity, whether or not a result came back
    at its index. The child never received its task, the same fact that withdraws an `emission-startup-refused`
    child's claim; a claim that outlived it would refuse the retry as a duplicate spawn. A failed withdrawal is a
    processing error;
  - settles a refused implementation slot as unavailable, with `<agent> was refused before launch: <cause>`, which
    spends no retry budget.

### Tier 2: the diagnostic
- `piLauncherSignal` reads the raw slot into an ADT. The cases are:
  - `no-result`;
  - `no-signal`;
  - `signalled`, which holds a bounded, one-line `errorMessage`, `stopReason` and `exitCode`.
- `missingRunResultDiagnostics` puts that signal into both the processing error and the capture rejection, as in
  `… was absent or unusable (launcher: <errorMessage>; exitCode=1, stopReason=aborted); …`.
- `allRunResultsRejectedNote` covers a batch of two or more slots in which every slot was rejected that way. It names
  the pattern once, as a shared-infrastructure signature, and lists each distinct launcher cause.

### Claude Code has no such gap
- Its spawn gates run per `Task`/`Agent` call, immediately before that child starts. No batch admits children that
  start minutes later.
- A Claude Code subagent runs no Loom code of its own; every Loom decision about it runs in a hook.
- Every hook runs the graph's Materialized Engine (ADR-0115 Part 2). Without a copy, the write boundary refuses and
  the refusal reaches the orchestrator as a note (Part 1). A move therefore yields a named refusal, never a silent
  kill.

## Consequences
- A checkout move costs one batch, named once. Before this change it cost a terminal rejection and a new attempt for
  every child.
- An infrastructure kill can now be told from an agent contract failure in the tool result itself.
- Each child of a staged batch costs one runtime-domain hash in the parent. A refused batch hashes nothing more.
- A refused implementation slot settles through the TaskGraph write boundary. On a graph pinned to the admitted
  revision, ADR-0115 refuses that write after the move. The refusal is a processing error, and ADR-0115's recovery
  applies: adopt, the reservation is reclaimed once its agent is proven gone ([ADR-0123](ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md)), and the Task is dispatched again. In no
  case is the attempt terminally rejected.
- **Residual race, accepted.** Some windows stay open:
  - The child reads the checkout a few milliseconds after the dispatch check. If the checkout moves inside that
    window, an emission child is still caught by its readiness revision check, which yields the typed, retriable
    `emission-startup-refused`. A non-emission child is not caught.
  - A child the launcher cannot name a model for is not judged at dispatch.
  - On a Pi runtime with no extension event bus, no child is judged at dispatch.

  The batch-level admission guard and the TaskGraph write boundary still cover all of these.
