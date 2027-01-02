# PR Remediation Plan — Issue #620 (Fast-Test Prioritization)

- **Branch**: `feat/620-fast-test-prioritization`
- **Base**: `origin/main` (`239d597a2`)
- **Reviewed HEAD**: `6f46d4cc2188aeff1d77c781a93c5411f20197f4`
- **Review Run Directory**: `.claude/reviews/review-and-fix-runs/run.20270102T103325Z.620`
- **Policy Publication**: `run.policy.20270102T104433Z.620` (digest `ac06ea019de6788c6ee725e72934e5deb68da8ed507eee41b6da7e32e794451a`, round 1 `triage-on-merit`)
- **Reviewed Scope** (12 files):
  - `engine/src/core/change-gate.ts`
  - `engine/src/core/direct-tests.ts`
  - `engine/src/core/toolchains.ts`
  - `engine/src/handlers/subagent-stop/acceptance-stop-check.ts`
  - `engine/src/handlers/subagent-stop/stop-checks.ts`
  - `engine/src/orchestration/direct-test-stage.ts`
  - `engine/src/orchestration/task-mutation-runner.ts`
  - `engine/tests/core/direct-tests.test.ts`
  - `engine/tests/core/toolchains.test.ts`
  - `engine/tests/handlers/stop-checks-direct-tests.test.ts`
  - `engine/tests/orchestration/direct-test-stage.test.ts`
  - `engine/tests/orchestration/task-mutation-fast-tests.test.ts`

## Critical Findings & Refuted Audit

- **Surviving critical findings**: `0` (`defectFamily: { "kind": "not-required" }`)
- **Refuted critical findings**: `0`
- **Declared repair groups**: none required

## Advisory Dispositions (DECLARED)

23 advisory findings emitted across 6 reviewers (`code-reviewer`, `silent-failure-hunter`, `pr-test-analyzer`, `type-design-analyzer`, `architecture-tech-lead`, `code-simplifier`): **21 accepted**, **2 deferred**, **0 dismissed**.

### Accepted (21)

1. **`code-reviewer-1`, `architecture-tech-lead-3`** (`stop-checks.ts:795`): Check remaining stop-hook budget before calling `ports.directAffectedTests` so Git listing and import parsing are skipped when the pre-stage cannot fit.
2. **`code-reviewer-2`** (`stop-checks.ts:799`): When `left >= plan.command.timeoutMs`, cap `directTimeoutMs` to the slack `left - plan.command.timeoutMs` (skipping below `min(5000, baseDirectTimeoutMs)`) so a passing direct pre-stage never starves the full affected run.
3. **`code-reviewer-3`, `code-simplifier-4`** (`acceptance-stop-check.ts:111`): Compute remaining direct-importer slots (`cap - ownTests.length`), skip `listTree` and import parsing when `ownTests` already fills the cap, and drop redundant `Set` deduplication.
4. **`silent-failure-hunter-1`** (`stop-checks.ts:813`): Log `undecided` pre-stage outcomes (`directResult.reason`) to stderr before falling through.
5. **`silent-failure-hunter-2`** (`acceptance-stop-check.ts:112`): Log non-empty `unread` diagnostics from direct-import discovery to stderr.
6. **`silent-failure-hunter-3`** (`task-mutation-runner.ts:704`): Log non-empty `evidence.notAsked` from `decide` to stderr in `runTaskMutationCheck`.
7. **`pr-test-analyzer-1`** (`task-mutation-runner.ts:522`): Add test verifying direct tests are skipped when declared quick tests leave less than one trial before `TASK_RECORD_CHECK_DEADLINE_MS`.
8. **`pr-test-analyzer-2`** (`direct-test-stage.ts:130`): Add test verifying `directTestStage` still honors `budgetMs` when outer `deadlineMs` is later than `stageEnds`.
9. **`pr-test-analyzer-3`** (`stop-checks.ts:800`): Add tests verifying pre-stage skip on low remaining budget and slack capping.
10. **`pr-test-analyzer-4`** (`acceptance-stop-check.ts:101`): Add test verifying non-TypeScript changed implementation files return empty without invoking `listTree`.
11. **`type-design-analyzer-1`, `architecture-tech-lead-2`, `code-simplifier-1`, `code-simplifier-2`** (`direct-test-stage.ts:44`, `task-mutation-runner.ts:522`): Remove unused `countsAgainstBudget` from `DirectTests` and per-call `deadlineMs` from `DirectQuestion`; move optional `deadlineMs` to `directTestStage` construction (`StageInput`), model `directBudget?: "separate" | "shared"` on `QuickTestsFirst`, derive `pauseOuterClock` and `deadlineMs` once in `aloneRuns`/`decide`, and update `decide`'s docblock.
12. **`architecture-tech-lead-1`, `code-simplifier-3`** (`acceptance-stop-check.ts:77-113`): Extract pure stop-check direct-test selection (`directStopCheckTargets`, `selectDirectStopCheckTests`) into `engine/src/core/direct-tests.ts` sharing `isTypescript`, leaving `observeDirectAffectedTests` a thin I/O adapter.
13. **`code-simplifier-5`** (`stop-checks.ts:785`): Narrow `tryDirectAffectedPreStage` first parameter to `taskId: string`, return type to `Promise<Failing | null>`, and reuse `failingOf(directResult)`.
14. **`code-simplifier-6`** (`direct-tests.ts:126`): Collapse `skip` and `seen` Sets in `repositoryCandidateTests` into one `seen = new Set(excluded)`.
15. **`code-simplifier-7`** (`stop-checks-direct-tests.test.ts:295`): Extend `setup` with optional `fileList` and `changedFile` options and reuse it for the command-refusal case.

### Deferred (2)

1. **`type-design-analyzer-2`** (`task-mutation-runner.ts:381`): Carrying `fileRunner` and `testFiles` on `OwedTaskMutation` requires editing `engine/src/core/task-mutation-check.ts` and unrelated callers/tests outside the frozen review scope; defer to a dedicated follow-up.
2. **`architecture-tech-lead-4`** (`stop-checks.ts:797`): Updating the CT-2 contract comment in `engine/src/core/affected-stop-check-types.ts` is outside the frozen review scope (CT-2 contract surface); `runAcceptance` already reads back its report under the same lock before `runAffectedWithinBudget` starts.

## Validation Commands

- Focused Vitest suite: `vitest run tests/core/toolchains.test.ts tests/core/direct-tests.test.ts tests/core/change-gate.test.ts tests/orchestration/direct-test-stage.test.ts tests/orchestration/task-mutation-runner.test.ts tests/orchestration/task-mutation-fast-tests.test.ts tests/handlers/stop-checks.test.ts tests/handlers/stop-checks-mutation.test.ts tests/handlers/stop-checks-direct-tests.test.ts tests/handlers/affected-stop-check.acceptance.test.ts`
- Whole-project lint: `npm run lint`
- TypeScript typecheck: `npm run typecheck`
- Change Gate: `helper change-check --base HEAD` (unsetting inherited harness env vars)
- Registered remediation + `helper branch-review` + Fix Review until exit 0.
