# PR #271 remediation — tests-only reopening under a waived regression

- Branch: `fix/270-tests-only-regression-waived` (peterstorm/loom PR #271, fixes #270)
- Scope: the whole PR diff against origin/main (23 files)
- Review run: `.claude/reviews/review-and-fix-runs/pr271-review-1` (result digest `1bd6eab9…39f9`)
- Policy publication: `.claude/reviews/review-and-fix-runs/pr271-disposition-1` (disposition digest `00d1eefd…6d93`)

## Surviving criticals

None (11 advisories, 0 surviving, 0 refuted). Defect family: `not-required`.

## Advisory dispositions

| Finding | Decision | Fix / reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | Add the reverse State File row: a required-regression tests-only Task whose stored Proof swaps `regression-test-pass` for `test-files-pass` is refused as a mismatch. |
| pr-test-analyzer-2 | accepted | Add a settlement-shell case with a pi-structured untrusted test result: settles `retry-required` with `proof:test-files-pass-unproven:run-missing`. |
| type-design-analyzer-1 | accepted | Narrow `judgeTestFilesPass`'s return type to a judge-only gap union excluding `ledger-unavailable`. |
| type-design-analyzer-2 | dismissed | `testFiles` mirrors the sibling `test-files-changed` obligation; the State File rejects drift against the re-derived Proof. |
| comment-analyzer-1 | accepted | The test asserts a nonexistent kind `new-tests-written`; assert `new-tests`. |
| comment-analyzer-2 | accepted | "a passing engine run" becomes "a passing trusted run" in `reopen-scope.ts` and `implementation-brief.ts`. |
| architecture-tech-lead-1 | deferred | Gap parser locality: joint deepen with I6. |
| architecture-tech-lead-2 | deferred | Single ledger-judgment union on `ObservedProofEvidence`: deepen session. |
| code-simplifier-1 | accepted | Build `regression` after the tests-only early return; `testsOnlyPassProof` uses `requiresRegression(policy)`. |
| code-simplifier-2 | accepted | Inline the positive safe-integer check and delete the single-caller `isNonNegativeSafeInteger`. |
| code-simplifier-3 | deferred | A shared `assertNever` touches ~10 modules outside scope. |

## Validation

- `npx vitest run tests/core/test-files-pass.test.ts tests/core/tests-only-reopening.test.ts tests/core/proof-failure-kind.test.ts tests/handlers/helpers/exact-implementation-settlement.test.ts tests/docs` (from `engine/`)
- `npx tsc --noEmit -p .` filtered to changed files
- `bun scripts/lint-project.ts`
- CI on the pushed commit
