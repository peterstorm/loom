# ADR-0119: An issued request is spawned once, and may travel as its marker

## Status
Accepted (2026-12-02). Extends ADR-0099: its one identity reader and issuing-run rule gain the
`LOOM_REVIEW_REQUEST` marker's id-only arm and the Request Attempt Claim. Issue #258, slice 2.

## Context
A run-issued review request's task is the engine's own text, but the parent agent retypes it into the Agent
call: about 69 KB for 50 requests at one Wave gate. A retyped prompt that differs by one byte in its
markers is inadmittable. Since slice 1 the text is a pure function of protected state
(`renderIssuedRequestTask`), so the parent need not type it at all.

The same Wave gate showed a second defect. One reviewer request was spawned twice across two hand-spawned
chunks, and both children were accepted. Nothing in the run said that request already had a child: the
correlator write was idempotent for one child and silent about a second.

## Options Considered

1. **One durable claim per attempt, taken where both harnesses register a child (chosen).** The run
   directory's correlator write claims `transcripts/<slot>/attempt-<n>.spawned` under the slot's capture
   lock; read-only gates ask the same pure decision first.
   - Pros: one seam, one policy, atomic against concurrent writers on either harness.
   - Cons: Claude names its child only after the spawn returns, so its durable claim lands post-dispatch.
2. **A refusal in each harness's spawn path.**
   - Cons: two policies that drift, and neither is atomic against the other harness.
3. **Persist the emitted task bytes, and let the marker point at them.**
   - Cons: the slot is parent-writable, so "the engine authors the duties" stays untrue, and it adds a slot to
     the most guarded module to buy a guarantee a writable file cannot give.

## Decision
**A request attempt has at most one child, and a request's task may travel as `LOOM_REVIEW_REQUEST: <id>`,
expanded by recomposition.**

- **The policy.** `decideSpawnAttempt` (`engine/src/core/request-attempt.ts`) is pure and total. An unspawned
  attempt admits a spawn. The child the attempt already records, seen again, is `re-observed`. Any other
  spawn of a live, captured or terminally rejected attempt is `refused`, naming the state and its holder
  (`describeDuplicateSpawn`). A prospective spawn (no child yet) is never a re-observation. A retry is not a
  duplicate: attempt 2 is its own request id.
- **The claim.** `recordHarnessCorrelator` is the one write both harnesses register a child through. A
  byte-identical correlator replays before any claim. Otherwise it decides under the slot's capture lock and
  writes the claim exclusively before the correlator. `readRequestAttempt` reads the state (captured, then
  rejected, then the claim). `withdrawAttemptClaim` removes one child's claim from an unsettled attempt, for
  a child that never received its task, or one that ended and whose capture failed retriably
  (`captureHarnessResult`): the reservation still awaits a capture, so resume's re-spawn is admitted.
- **Pi.** `recordPiSpawnCorrelators` refuses a live attempt before any correlator is written, and hands each
  claim to the spawn ledger as a process-local `request-attempt` claim. An admission that rolls back before
  dispatch withdraws it. A launcher's proven pre-prompt refusal withdraws it too, so that request stays
  retriable by a new tool call.
- **Claude Code.** `validate-task-execution` asks `claudeDuplicateSpawnRefusal` before any veto or
  reservation, refusing the second spawn before a second child exists. Spawns in one message race that read;
  the correlator claim refuses the loser's correlation, so its result is never captured.
- **The marker.** `engine/src/core/review-request-marker.ts` is its one writer and reader (lint rule
  `.claude/linter/rules/inv-12-one-review-request-marker-parser.json`). The
  whole task must be exactly one canonical marker; any line claiming the token otherwise is `malformed`.
  `reviewRequestMarkerLicense` admits attempt 1 and the retries whose appendix words are a run-directory
  fact. Spec-check and security-verifier retries keep their text, because only their frame is knowable at a
  spawn boundary.
- **Resolution and expansion.** `resolveRequestIssuingRun` is ADR-0099's rule with an id-only arm: the
  explicit run, else the one session binding listing the id. None is `unknown`, several are `ambiguous` and
  named. `expandReviewRequest` (`handlers/helpers/programs/review-request.ts`) resolves the run, then checks
  the issued authority, the attempt, the agent and the license. It observes the appendix through
  `observeIssuedRetryAppendix`, which Pi's dispatch proof now shares, and recomposes with the issuing
  function. It refuses as `incoherent` unless the result's own markers bind the request and its digest.
- **Emission.** `emitRunAction` prints each licensed request's marker in place of its text under a parent in
  `Emission.reviewRequestExpanders`. Production uses `REVIEW_REQUEST_EXPANDING_HARNESSES`, empty until a
  harness ships its expansion (slices 3 and 4): a marker printed to a parent that cannot expand it would reach
  the child as its whole task.

## Consequences

**Positive:**
- The issue's duplicate is refused on both harnesses, with the request, its state and the child holding it.
- The marker's grammar, license, resolution and expansion are decided once, before either harness wires it.
- Pi's dispatch proof and the expansion observe a retry's appendix through one function.

**Negative:**
- An attempt spawned before this change has a correlator but no claim, so it reads `unspawned`: a duplicate
  spawn of it is admitted once, and capture stays first-writer-wins.
- A Claude child that loses a same-message race still runs; only its correlation and capture are refused.
- A failed withdrawal leaves a claim that refuses that request until the run issues its retry. The failure is
  reported as the admission's cleanup failure or in the capture outcome, never dropped. A retriable failure
  met before the child's correlator resolves (the run directory unreadable) cannot withdraw at all.
- Nothing prints the marker yet; the transcription cost remains until slices 3 and 4 add expanders.
