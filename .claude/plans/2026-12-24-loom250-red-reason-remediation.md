# loom#250 remediation: a red of the contract Wave says why it failed

- Branch: feat/250-red-is-missing-behaviour. Scope: the files this branch changes against main, kind `all`.
- Review run: `.claude/reviews/review-and-fix-runs/red-1`. Seven reviewers, 2 surviving criticals, 19 advisories.
- Policy run: `.claude/reviews/review-and-fix-runs/red-1-disposition`, disposition digest `82f71509da0c0c1db7773c09b9d2b407fa2cfc9cae1f69db8494a26e8c7f6b08`. First Fix Round.

## Criticals (DECLARED)

- `group.assertion-named-in-text`: `code-reviewer-1`, `pr-test-analyzer-1`. Only the report's `type` was read for an assertion. Mocha writes no type and Node writes its own, so an honest assertion RED under either preset would have blocked its author. An assertion's name now counts wherever the failure writes it. Selected check: `project:failure-sign-repair`. Historical RED: "Mocha's assertion, named only in the text" and "Node's assertion, under Node's own type".
- Siblings: fast-check 3 names a property's cause in its own message (`Got …`), which the reader took for a missing cause. Repaired with it.
- Measured, not assumed: honest and broken tests were run under Mocha 11 and Node 22 with fast-check 3, and the reader classified all 24 as intended, as it does the earlier Vitest, Bun and Surefire reports.

## Advisories

All 19 accepted and repaired: a stale Skeleton does not count as the engine's stub; paths are compared by `samePlanPath`; the judge's caller must say which REDs are asked; `reportedFailure` is the one way to make a failure; an excused RED whose report states no cause is marked as not checked; the brief promises the check only where it runs; the comments and `docs/verification.md` say what the stop blocks beyond the gate; tests for Vitest JSON and stale records.

## Validation

Typecheck, lint, the docs tests and the direct suites, the mutants of each changed source file, then the Change Gate with `--base HEAD --fix`.
