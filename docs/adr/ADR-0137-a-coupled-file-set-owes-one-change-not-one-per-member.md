# ADR-0137: A coupled file set owes one change, not one per member

## Status
Accepted (2026-12-08). Amends ADR-0082 (its consequences) and ADR-0104 (the order in which an unchanged
declared artifact is judged).

## Context
ADR-0082 puts a package manifest and the lockfiles beside it on one Task: a Task that lists any member of the
set lists every member that any Task of the graph lists. Under the `changed` expectation, the Task's Proof owes
one `declared-artifact-changed` obligation per declared artifact (`scopeObligations` in
`engine/src/core/proof-obligations.ts`), and an artifact whose bytes did not change fails as
`declared-artifact-not-changed`. ADR-0104's freeze hold was the only exception.

The two rules together make some Tasks impossible. A Task that only edits `package.json` scripts changes no
dependency, so a correct lockfile stays byte-identical (`bun install --lockfile-only` leaves it as it was). The
lockfile is on the Task only because ADR-0082 put it there, yet its obligation fails on every attempt. A live
run (2026-12-08) lost attempt 1 of Task T3, which adds a `verify` script, to
`proof:declared-artifact-not-changed` on `bun.lock`. Several later Tasks of the same run had the same shape.

The coupling is about ownership: one Task owns the whole set, so no state between two Tasks' attempts is red.
It never meant that every member must change.

## Options Considered

1. **Leave coupled members out of obligation derivation.**
   - Pros: no new evidence shape.
   - Cons: the State File load re-derives each Task's obligations and requires an exact match, so every
     persisted graph with a coupled set would stop loading. A stored failed Proof would keep the old
     obligations, so its retry would stay stuck (the same reason ADR-0104 rejected this option).
2. **Satisfy an unchanged coupled member when the Task changed anything at all.**
   - Pros: the simplest rule.
   - Cons: a Task that edited only `src/` would pass its lockfile obligation while leaving the set it owns
     untouched. That says nothing about the set.
3. **Satisfy an unchanged member when another declared member of the same set changed (chosen).**
   - Pros: obligation derivation is unchanged, so persisted graphs and stored Proofs load as they are, and a
     stuck Task's retry re-evaluates the same obligations. The set still owes a change. The rule is symmetric:
     a lockfile-only change (a re-lock) satisfies an untouched manifest in the same way.
   - Cons: the Proof does not check the unchanged member's bytes. A manifest that changes a dependency while
     the lockfile is left stale passes this obligation. The Task's regression run is what catches that.

## Decision
**A `declared-artifact-changed` obligation on an unchanged member of a coupled file set is satisfied when
another member of the same set, also declared by the Task, changed. It is recorded with
`basis: { kind: "coupled-set-changed", changed }`, naming that member.**

- `coupledWith(path, other)` in `engine/src/core/coupled-file-sets.ts` decides membership. It holds when
  `other` is a different path with the same `coupledSetKey` as `path`, so it is symmetric, and a path that
  belongs to no set is coupled with nothing. A member in another directory is in another set and does not
  count.
- "Declared by the Task" means the artifact of another `declared-artifact-changed` obligation of the same
  Proof. `evaluateProofObligations` collects those artifacts once and passes them to the evaluator, so it
  needs no input beyond the Proof and the observed delta.
- `evaluateDeclaredArtifactChanged` judges in this order: a conformance violation fails as
  `declared-artifact-contract-violated`; a changed artifact is satisfied with plain evidence; an unchanged
  artifact held for its freeze is satisfied with `held-for-freeze` (ADR-0104); an unchanged coupled member is
  satisfied with `coupled-set-changed`, naming the first declared member of its set, in obligation order, whose
  bytes changed; anything else fails as `declared-artifact-not-changed`. When no member of a set changed, every
  member still fails.
- `basis` is one closed union, `DeclaredArtifactChangedBasis = FreezeHoldBasis | CoupledSetChangeBasis`. The
  evidence parser accepts `coupled-set-changed` only with exactly a non-empty `changed` that is coupled with the
  evidence's artifact. The Proof parser also requires `changed` to name a `declared-artifact-changed`
  obligation of the same Proof whose result shows a change: plain satisfied evidence, or a contract violation.
  A record whose named member is missing, unchanged or rescued itself does not load.
- The change is additive. Evidence without a `basis`, and with `held-for-freeze`, parses exactly as before, and
  no failure kind changes.

## Consequences

**Positive:**
- A Task that edits only `package.json` scripts, with its lockfile beside it, can settle. A stored failed Proof
  like T3's passes on retry once its other obligations are met.
- ADR-0082's coupling now owes what it was for: one change to the set, made by the one Task that owns it.
- No obligation, persisted graph or stored Proof changes shape.

**Negative:**
- For a rescued member the Proof records that its set changed, not that its own bytes did. A stale lockfile
  next to a changed dependency is caught by the Task's tests and install, not by this obligation.
- A lone lockfile Task (one that lists a lockfile and no manifest) gains nothing: there is no other declared
  member to change.
