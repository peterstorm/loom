# PR #391 remediation: review-and-fix round 1

- **Branch:** `fix/379-test-fixture-classification`. Worktree: `~/dev/claude-plugins/loom-379-fixture-classification`.
- **Scope:** the PR's 42 files, as frozen by the review. The plan file `2026-12-14-issue-379-test-support-files.md` was left out by the engine as a record.
- **Review run:** `.claude/reviews/review-and-fix-runs/run.pr391-r1`, result digest `a645f24e…c2df`. Seven reviewers ran. pr-test-analyzer's first attempt was refused because one finding named a file outside the scope; its retry was admitted.
- **Policy publication:** `run.pr391-policy1`, disposition digest `11e36e81…ad26`.

## Critical findings

None survived, and none was refuted. The defect family is `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix or reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | Comments-only reopening with a fixture: the live scope round-trips, the dispatch names the fixture, and the settled Proof loads (`comments-only-reopening.test.ts`). A mutation check confirmed the settled test fails when the support exclusion is removed. |
| pr-test-analyzer-2 | accepted | Judge-level tests for `judgeRedThenGreen` and `judgeGreenBaseline`: examples, plus a property that an epoch judges the same with its fixture writes removed. |
| pr-test-analyzer-3 | accepted | New `skeleton-production-files.test.ts` pins that the Skeleton production files keep Test Support Files. |
| pr-test-analyzer-4 | accepted | `test-file-task-proof.test.ts`: `[test, fixture]` is a Test-File Task, `[fixture]` alone owes I6, and the rootless case owes I6. |
| type-design-analyzer-1 | accepted | `ScopedFileList` replaces the positional `fileList`/`deleted`/`support` lists in `partitionsFileList` and the `parse*Scope` functions. `scopedFileListOf` derives `support` from the frozen era. |
| type-design-analyzer-2 | accepted | Branded `SupportRootPrefix`, minted only by `supportRootPrefixOf`. Both manifest parsers and `TestSupportRoot` use it. Example and property tests cover it. |
| type-design-analyzer-3 | deferred | The partition shape predates this PR. Making it opaque touches every hand-built classification outside the scope. Tracked in loom#392. |
| type-design-analyzer-4 | deferred | Single-sourcing needs the era in `deriveTaskImplementationDispatch` (6 production and ~24 test callers outside the scope). Tracked in loom#392. |
| comment-analyzer-1 | accepted | `testSupportFilesLines` moved above the ADR-0134 docblock, which again sits on `deletedTestFilesLines`. |
| comment-analyzer-2 | accepted | The ADR, `FrozenTestFiles` and the manifest docs now say that `source` names the suffix source; roots are admitted only under an operator file. |
| comment-analyzer-3 | accepted | The `productionFiles` comment is rewritten as separate sentences, with no change-history wording. |
| architecture-tech-lead-1 | deferred | Same root cause as type-design-analyzer-4 (loom#392). |
| architecture-tech-lead-2 | accepted | Same fix as type-design-analyzer-1. |
| architecture-tech-lead-3 | accepted | The classifier owns `nonTestFiles`, and `productionFiles` reads it. |
| code-simplifier-1 | accepted | Same fix as comment-analyzer-1. |
| code-simplifier-2 | accepted | The unreachable `"None."` fallbacks are gone: `pathBullets` in reopen-scope, and a direct map in the brief. |
| code-simplifier-3 | accepted | One exported `EngineDefaultTestFiles` type. The shared pre-feature digests moved to `tests/fixtures/manifest-documents.ts`. |

## Support paths (outside the frozen scope)

- `.claude/plans/2026-12-14-pr-remediation.md`
- `engine/tests/core/green-baseline.property.test.ts`
- `engine/tests/core/skeleton-production-files.test.ts`
- `engine/tests/core/test-file-task-proof.test.ts`

## Validation

- `cd engine && bun scripts/typecheck.ts`
- `cd engine && npm run lint`
- `cd engine && npm run test:unit`
