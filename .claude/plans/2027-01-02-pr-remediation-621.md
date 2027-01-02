# PR Remediation Plan — Issue #621 (Runner-Over-Files Critical-Repair Checks & Manifest Cleanup)

- **Branch**: `fix/621-repair-checks-manifest-pollution`
- **Base**: `origin/main` (`239d597a2`)
- **Reviewed HEAD**: `37b2f879184af67167a2c9636b9e107f0aed0a11`
- **Review Run Directory**: `.claude/reviews/review-and-fix-runs/run.20270102T111923Z.621`
- **Policy Publication**: `run.policy.20270102T112857Z.621` (digest `688766bcb466a3990a407694ef4f171f51a751e189d7365b34261eb03ed9e365`, round 1 `triage-on-merit`)
- **Reviewed Scope** (8 files):
  - `.loom/verification-manifest.json`
  - `docs/verification.md`
  - `engine/src/core/defect-family-accounting.ts`
  - `engine/src/handlers/helpers/programs/remediation.ts`
  - `engine/tests/core/defect-family-repair-files.test.ts`
  - `engine/tests/handlers/helpers/programs/defect-family-repair-files.integration.test.ts`
  - `engine/tests/verification-command.test.ts`
  - `skills/review-and-fix/SKILL.md`

## Critical Findings & Refuted Audit

- **Surviving critical findings**: `0` (`defectFamily: { "kind": "not-required" }`)
- **Refuted critical findings**: `0`
- **Declared repair groups**: none required

## Advisory Dispositions (DECLARED)

21 advisory findings emitted across 7 reviewers (`code-reviewer`, `silent-failure-hunter`, `pr-test-analyzer`, `type-design-analyzer`, `comment-analyzer`, `architecture-tech-lead`, `code-simplifier`): **19 accepted**, **2 deferred**, **0 dismissed**.

### Accepted (19)

1. **`silent-failure-hunter-1`, `type-design-analyzer-1`, `architecture-tech-lead-1`** (`defect-family-accounting.ts:1074`): Remove `task-scope-rules.frozenNonTestFiles` coupling and classify repair files directly with `testFileClassOf(file, manifest.testFiles ?? ENGINE_DEFAULT_TEST_FILES)` so manifests without `testFiles` never fail open.
2. **`type-design-analyzer-2`** (`defect-family-accounting.ts:427`): Add `files?: never` / `checkId?: never` to `DeclaredManifestRepairCheck` / `DeclaredRunnerFilesRepairCheck` so hybrid objects are unrepresentable.
3. **`type-design-analyzer-3`** (`defect-family-accounting.ts:505`): Reject protected verification and engine-evidence paths inside `parseRepairCheckFiles`.
4. **`code-simplifier-1`** (`defect-family-accounting.ts:1094`): Remove unreachable `reportPolicy.kind !== "required-file"` branch, build `reportPolicy` from `runner.report.path`, and call `acceptanceRunnerCheck` when `acceptanceRunner` is chosen.
5. **`code-simplifier-2`** (`defect-family-accounting.ts:1150`): Destructure `selectedCheckIds` and `selectedCheckFiles` directly from `accounting` in `prepareDefectFamilyVerification`.
6. **`code-simplifier-3`** (`defect-family-accounting.ts:515`): Extract one local `repeatedValues` helper for duplicate detection across `parseRepairCheckFiles`, `parseRepairGroupChecks`, and `prepareDefectFamilyVerification`.
7. **`comment-analyzer-1`, `comment-analyzer-2`** (`defect-family-accounting.ts:1054,1111`): Update JSDoc on `runnerFileCommands` and `prepareDefectFamilyVerification`.
8. **`comment-analyzer-3`, `comment-analyzer-4`, `comment-analyzer-5`** (`docs/verification.md:368`, `skills/review-and-fix/SKILL.md:208,473`): Align documentation paragraphs to cover both enrolled check IDs and runner-over-files checks.
9. **`pr-test-analyzer-1`, `pr-test-analyzer-2`, `pr-test-analyzer-3`, `code-simplifier-5`** (`defect-family-repair-files.test.ts`): Reuse `sha256Hex`, add tests for secondary toolchain with matching-cwd `acceptanceRunner`, subdirectory `cwd: "engine"` rewriting & outside-cwd refusal, combined `checkId` + `files`, protected path rejection, and absent `manifest.testFiles` fail-closed classification.
10. **`silent-failure-hunter-2`, `pr-test-analyzer-4`** (`defect-family-repair-files.integration.test.ts`): Assert `resumed.action.kind === "done"` unconditionally and assert `blocked.action.diagnostic.message` on failing repair tests.

### Deferred (2)

1. **`architecture-tech-lead-2`, `code-simplifier-4`** (`defect-family-accounting.ts:1088`): Unifying `fileRunnerOf` into `engine/src/core/toolchains.ts` touches files outside this PR's frozen scope and is already in flight in parallel PR #647 (`#620`); we already switched to `acceptanceRunnerCheck` for accurate runner-role diagnostics and can adopt shared `fileRunnerOf` after PR #647 merges.

## Validation Commands

- Focused Vitest suite: `vitest run tests/core/defect-family-accounting.test.ts tests/core/defect-family-accounting.property.test.ts tests/core/defect-family-repair-files.test.ts tests/handlers/helpers/programs/defect-family-accounting.integration.test.ts tests/handlers/helpers/programs/defect-family-repair-files.integration.test.ts tests/verification-command.test.ts tests/docs/doc-wire-examples.test.ts tests/core/answer-formats.test.ts`
- Whole-project lint: `npm run lint`
- TypeScript typecheck: `npm run typecheck`
- Change Gate: `helper change-check --base HEAD` (unsetting inherited harness env vars)
- Registered remediation + `helper branch-review` + Fix Review until exit 0.
