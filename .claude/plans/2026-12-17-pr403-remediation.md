# PR #403 remediation (loom#397, ADR-0154)

Branch: `fix/397-observed-writes`. Worktree: `~/dev/claude-plugins/loom-397-observed-writes`.
Scope: the PR diff against `origin/main` (14 files; the three #258 plan records were left out as orchestration records).

## Review
- Review run: `.claude/reviews/review-and-fix-runs/rf-pr403-1` (result digest `674ffc85…93d4`).
- Engine inspection: 0 critical emitted, 0 surviving, 0 refuted; 6 advisory.
- Silent-failure-hunter attempt 1 was refused for read coverage; attempt 2 was admitted with no findings.

## Critical dispositions
None. Defect family: `{"kind":"not-required"}`.

## Advisory dispositions (DECLARED; published as `rf-pr403-1-policy`)
| ID | Decision | Fix / reason |
|---|---|---|
| pr-test-analyzer-1 | accepted | Two judge-level tests: (a) an admitted run with no per-file report still witnesses the write and counts as untrusted; (b) a red over the proof-baseline bytes (the I6 retry's restore) witnesses no write, and a later scripted implementation is shown. |
| type-design-analyzer-1 | accepted | `ImplementationWrite` gains a `witness` tag and is minted only by `ledgerWrite` / `observedWrite`, so the `runsFrom` offset convention lives in one place. |
| type-design-analyzer-2 | dismissed | Both branches already return the declared spelling from the same classification list, so they are equal by construction. |
| comment-analyzer-1 | accepted | ADR-0154's last consequence wrongly said every changed verdict was a failure before. Verdicts can move either way. The PR body is corrected too. |
| architecture-tech-lead-1 | accepted | One per-file verdict (`pre-implementation` / `written` / `not-shown`) in `attempt-bytes.ts`, from which both predicates derive. Exported signatures are unchanged. |
| code-simplifier-1 | accepted | `readImplementationEpoch` decides admission once per run, and asks for the witness only of admitted runs. The exported `runShowsImplementationWrite` keeps its own boundary check. |

## Refuted findings
None.

## Validation (mine, not remediation evidence)
`bun scripts/typecheck.ts`, `npm run lint`, targeted vitest over the I6, green-baseline, run-scope and engine-run suites, then the full `npm test`.

## Remediation
A fresh remediation run with `defectFamily: not-required`. `supportPaths`: this plan.
