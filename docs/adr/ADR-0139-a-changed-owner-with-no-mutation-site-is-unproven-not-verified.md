# ADR-0139: A changed owner with no mutation site is unproven, not verified

## Status
Accepted (2026-12-09). Amends [ADR-0036](ADR-0036-deterministic-mutation-plan-over-changed-owner-lines.md).

## Context
ADR-0036 restricts mutation to the owner's lines changed in the Wave, with six fixed operators. Its consequences
accept that "a changed line with no construct the six operators rewrite yields zero mutants and passes. The
verdict says so, but the line goes unchecked." The verdict was recorded as
`{ "kind": "verified", "generated": 0, "killed": 0, …, "ownerChangedInWave": true }`. Only a suffix on the
rendered summary told it apart from a run that proved something.

A real run showed the gap. A new owner module (a retention policy) arrived in a Wave, so every line of it was
changed. The Wave base was read correctly: the owner did not exist there. The module held only constants
built with arithmetic (`24 * 60 * 60`) and functions with concise arrow bodies (`=> before(now, X)`). None of
the six operators has a site there. Arithmetic is not an operator, and return-value replacement rewrites only
`return` statements. The plan held zero candidates, and two owned Invariants were recorded as `verified`. Gate
evidence, status JSON and any reader that branches on `kind` saw verified mutation for an owner that no mutant
had ever touched.

The defect is the recorded outcome, not the plan. The base, the changed-line set and the operator set all
behaved as ADR-0036 specifies.

## Options Considered

1. **A distinct `unproven` mutation verdict that does not block (chosen)**
   - Pros: the record says what happened. No reader can take it for evidence, and the gate still passes an
     owner that the matrix test cannot be strengthened against.
   - Cons: a new wire variant, so every consumer that matches on the kind must handle it.

2. **`unproven` that blocks the Wave**
   - Pros: no owner passes without a mutant.
   - Cons: there is nothing to strengthen. The only remedy is a mutation exemption, which is plan drift after
     population (re-population resets every Task). A Wave that adds a constants module would always stop on a
     finding no Task can fix.

3. **Keep `verified` with zero mutants and improve the wording only**
   - Cons: the recorded kind stays false. Status JSON, completion results and receipts would still say
     verified.

4. **Add operators (arithmetic, concise-arrow return replacement) so such owners get mutants**
   - Pros: more of the owner is checked.
   - Cons: it widens the operator set that ADR-0036 fixed, and it changes the mutant set and the time bound
     of every owner. It is a separate decision. Some owners would still have no site, so option 1 is needed
     anyway.

## Decision
**A changed owner whose mutation plan has no mutant, after a green baseline, records
`{ "kind": "unproven", "reason": "no-mutable-construct" }`. It blocks nothing, and it is never `verified`.**

- **Type.** `MutationVerdict` gains `Readonly<{ kind: "unproven"; reason: MutationUnprovenReason }>`, where
  `MutationUnprovenReason = "no-mutable-construct"` (`core/owner-verification/types.ts`).
- **Producer.** `tally` in `verdict.ts` returns it when `plan.mutants` is empty. That happens exactly when
  `plan.candidates` is zero, because the cap is at least one. It runs after the result-drift and
  infrastructure checks, so a red baseline or an infrastructure failure still decides first. An owner
  unchanged in the Wave keeps `verified` with `ownerChangedInWave: false`, which already says why no mutant
  ran.
- **Blocking.** `invariantVerdictFailures` maps `unproven` to no finding, as for `exempt`. The reason: the
  matrix test has no mutant to kill, and the only alternative is an exemption that resets the run.
- **Visibility.** `renderMutationVerdict` prints `mutation unproven: no construct the six operators rewrite
  on the owner's changed lines, so no mutant ran; only coverage and the baseline speak for it`. Status, the
  Task owner check and the gate evidence all print that one wording. Status JSON carries the variant as is.
- **Legacy reads.** A persisted `verified` run with `generated: 0` and `ownerChangedInWave: true` still
  parses to the same value. Accepted receipts check their digest against the canonical re-serialization of
  what they parse, so a rewrite would break them. `verifiedMutationOf` still mints that shape for the parser,
  but no new run produces it, and its rendering keeps the "(no mutable construct …)" suffix.
- **Parser.** `parseMutationVerdict` accepts `unproven` with exactly `kind` and a known `reason`, and its
  refusal names all five kinds.

## Consequences

**Positive:**
- A recorded `verified` mutation half now always means at least one mutant ran (or the owner did not change).
- An owner with nothing to mutate passes the gate visibly unproven, and is not silently counted as proven.
- Old completion results and receipts load unchanged.

**Negative:**
- An unproven owner's behaviour is still unchecked by mutation. Coverage and the green baseline are the only
  evidence for it.
- Constants arithmetic and concise arrow bodies remain unmutated. Extending the operators (option 4) is left
  for its own decision.
- Consumers outside the engine that switch on the mutation kind must learn the fifth variant.
