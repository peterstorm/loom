# ADR-0140: A runtime seam a later Wave writes is checked at the first GREEN judgement

## Status
Accepted (2026-12-09). Amends [ADR-0088](ADR-0088-acceptance-tests-run-through-declared-runtime-seams.md) and
[ADR-0109](ADR-0109-acceptance-support-modules-count-toward-the-runtime-seam-check.md).

## Context
ADR-0088 refuses a contract's Acceptance Freeze unless every acceptance file names every declared runtime seam in
code, and ADR-0109 counts the file's Acceptance Support Modules. A live run showed three gaps.

The run planned a Teams ingress contract with 13 runtime seams: the messages route, the bot token verifier, the
Redis stores and queues, the token-service, OBO and broker clients, and the bot connector. Its contract Task ran in
Wave 2. The plan routed the acceptance test through a shared test world that a Task of Wave 7 writes, and the
production modules holding the seams were written in Waves 7 to 15.

1. **The brief never said so.** The contract Task's implementation brief listed the types file, the acceptance
   files and the statement, but not the runtime seams or the rule that the acceptance file must reach them.
2. **The refusal came last.** The seam check ran only in the completion commit: after the whole review batch (23
   reviewers) and the advisory decision. The Wave Gate start already refuses on full-tier lint before it claims a
   Run Directory, but not on seams.
3. **The rule could not be met honestly.** A contract frozen RED in Wave 2 cannot name a seam whose module does not
   exist until Wave 7. A static import of a missing module is a collection error, which a RED freeze refuses, and it
   fails `tsc`. The writer could only name the seams in dead code, which ADR-0088 already admits proves nothing.

## Options Considered

1. **Defer the gap to a later Wave's pending owner, and persist the deferral on the contract (chosen).**
   - Pros: the freeze proceeds when the world is genuinely written later. The State File says which seams are
     still owed and to whom. A contract that met the rule at its freeze is never checked again, as before.
   - Cons: a new optional contract field. Each acceptance file needs a support module that exists at the freeze,
     even if it is only a stub.
2. **Defer, but recompute at each gate whether a deferral is owed.**
   - Cons: a gate cannot tell a contract that met the rule at its freeze from one that deferred. It would have to
     re-check every seamed contract at its first GREEN judgement, which changes ADR-0109's settled behaviour for
     contracts frozen under the strict rule. Nothing in the state would show the check is still owed.
3. **Move the seam check to the first GREEN judgement for every contract.**
   - Cons: a contract written against an existing world would lose the early refusal ADR-0088 gives it.
4. **Keep the rule, and have plans write the world in the contract Wave.**
   - Cons: it forces a wave order onto the plan to suit a check. The world and its production modules really are
     later work.

## Decision
**At a RED freeze, a seam gap is deferred, not refused, when an existing Acceptance Support Module of that
acceptance file is in the file_list of a Task in a later Wave that has not settled. The deferral is persisted on
the contract, and the engine checks every seam strictly at the first Wave Gate that judges the contract GREEN.**

- **One pure decision.** `decideRuntimeSeams` in `engine/src/core/acceptance-contract/runtime-seams.ts` returns
  `satisfied`, `deferred { deferral }` or `refused { gaps }`. A `strict` check refuses every gap. A `deferrable`
  check at Wave W defers the gaps of a file when one of its support modules is in the file_list of a Task whose
  Wave is greater than W and whose status is not `completed`. If any gap has no such owner, it refuses, naming only
  the gaps that could not defer.
- **Which check a gate owes.** `gateRuntimeSeamCheck` picks one per contract:
  - The contract Wave's RED freeze gets a deferrable check.
  - The first gate after a Contract Revision gets a deferrable check when the contract still carries a deferral and
    no covered Requirement is due yet. Otherwise it gets a strict check.
  - A frozen contract that carries a deferral gets a strict check at the first gate where any of its covered
    Requirements is due (the contract's first GREEN judgement).
  - Anything else owes no seam check, so a frozen contract is not re-read, as in ADR-0109.
- **Persisted.** `runtimeSeamDeferral?: { wave, files: NonEmpty<{ path, seams: NonEmpty<symbol>, owners:
  NonEmpty<{ task, wave, module }> }> }` sits on the contract. `wire.ts` parses it strictly. It must sit beside
  declared seams, on a contract that is not awaiting red. Each path must be an acceptance file, listed once. Each
  seam must be one of the declared symbols, listed once. Each owner must be unique and in a later Wave than the
  deferral. A State File without the field loads unchanged. The stamp writes the field when it defers and drops it
  when a strict check passes.
- **Refusal wording.** The freeze and the re-stamp refuse with ADR-0109's sentence. The first GREEN judgement
  refuses that Wave Gate's completion with
  `CT-n: its deferred runtime-seam check is due at this first GREEN judgement (ADR-0140); acceptance tests must run
  through the production path; '<file>' and its support modules (…) do not reference runtime seam <symbol> (<source>)`.
- **Contract Revision.** A revision of a contract that carries a deferral may defer again, against the current
  Wave. A revision of any other contract is strict, as before.
- **Start preflight.** `prepareWaveGateFacadeStart` observes the contracts' acceptance files and support modules
  before it claims a Run Directory and applies the same per-contract judgement, `judgeGateRuntimeSeams`. A seam
  refusal blocks the start, naming the same gaps, before any reviewer spawns. The completion re-judges at its
  commit, because the bytes may change in between.
- **Brief.** The contract Task's brief lists its runtime seams, the rule, what counts as a support module, and how
  a deferral is earned. A Task that owns a deferral is told which seams its support module must name, and by when.
- **Status.** `helper contract-status` prints each deferred file, its seams and its owners.

## Consequences

**Positive:**
- A contract whose world a later Wave builds can freeze RED honestly. Its seams are still enforced, at the first
  gate where its tests must pass.
- A seam refusal that cannot be deferred now blocks the Wave Gate start, before the review batch spends anything.
- A contract that meets the rule at its freeze behaves exactly as before: same refusal, same text, never
  re-checked.

**Negative:**
- Each deferred acceptance file needs a support module that exists at the freeze, such as a typed stub that throws
  until implemented, and that the later Task lists in its file_list. A world imported from outside the acceptance
  file's own directory is not a support module, so it cannot earn a deferral.
- An owner Task moved to an earlier Wave after the deferral keeps the deferral. The strict check at the first GREEN
  judgement still decides.
- A deferred contract whose covered Requirements never fall due is never re-checked. Plan binding requires every
  covered Requirement to be claimed, and status shows the deferral.
