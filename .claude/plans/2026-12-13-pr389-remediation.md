# PR #389 remediation (refactor reopen scope, ADR-0151)

- **Branch:** `feat/380-refactor-reopen-scope`. Worktree: `~/dev/claude-plugins/loom-380-refactor-scope`.
- **Scope:** the PR diff against `origin/main`, 55 files. It was over the 240000-unit read budget, so it was reviewed in two `--files` slices:
  - run A, `run.pr389-r1a`: 29 files covering the engine core, handlers and tests of the scope, Proof and lifecycle;
  - run B, `run.pr389-r1b`: 26 files covering the docs, the green-baseline judge, the in-flight feedback, Pi and the #315 test.
- **Review Run Directories:** `.claude/reviews/review-and-fix-runs/run.pr389-r1a` and `run.pr389-r1b`.
- **Policy publications:**
  - `run.pr389-policy-a`: `artifacts/disposition.json`, digest `44d1cbf6…`.
  - `run.pr389-policy-b`: `artifacts/disposition.json`, digest `fad816f4…`.

## Critical findings

There are none. Both runs returned 0 surviving and 0 refuted critical findings, so `defectFamily` is `not-required`.

## Advisory dispositions (DECLARED)

### Run A

| Finding | Decision | Fix / reason |
|---|---|---|
| silent-failure-hunter-1 | accepted | `rescopedReopenScope` refactor refusal: exhaustive match on the refusal kind. |
| pr-test-analyzer-1 | accepted | Tests: `classifyRefactorScope` keeps a deleted implementation file and drops a deleted test file. |
| pr-test-analyzer-2 | accepted | Test: `rescope-task` removing the lone implementation file gives `refactor-unclassifiable` ("no implementation file to change") and leaves the graph unchanged. |
| pr-test-analyzer-3 | accepted | Test: Wave Gate rendering of `green-baseline-unproven` and `implementation-not-changed`. |
| type-design-analyzer-1 | accepted | `reopenProofScopeKind` and `reopenProofScopeReopening` check `refactor` explicitly and end in `assertNever`. |
| type-design-analyzer-2 | accepted | The judge's observation gap type excludes `ledger-unavailable`. |
| type-design-analyzer-3 | accepted | `refactorShapeErrors` requires a satisfied green-baseline write to be among the paired `implementation-changed` obligation's files (`greenWriteOutsideScope`). An `implementation-changed` result's `changed` was already pinned to its obligation's files by `evidenceMatchesObligation` (the existing "names a file outside its obligation" test covers it), so no second check was added. |
| type-design-analyzer-4 | accepted | `attemptOnlySettlement` maps the kind with an exhaustive match. |
| type-design-analyzer-5 | deferred | loom#390 item 4: this is the pre-existing ADR-0149 interface. |
| architecture-tech-lead-1 | deferred | loom#390 item 1. |
| architecture-tech-lead-2 | deferred | loom#390 item 2. |
| architecture-tech-lead-3 | deferred | loom#390 item 3. |
| code-simplifier-1 | accepted | Delete the dead `isRefactorScope`. |
| code-simplifier-2 | accepted | Inline `scopeWords`; make `scopePurpose` a `Record<ReopenScopeKind, string>`. |
| code-simplifier-3 | accepted | Shared private parse and classify helpers in `reopen-scope.ts`, with error text unchanged. |
| code-simplifier-4 | dismissed | The re-freeze is the narrowing; a guard would still need an unreachable branch. |
| code-simplifier-5 | accepted | Test noise: the identical-branch ternary and the self-prefix slice assertion. |

### Run B

| Finding | Decision | Fix / reason |
|---|---|---|
| code-reviewer-1 | dismissed | The #315 generator fix is intentional and stated in the PR body; it was needed for a green suite. |
| type-design-analyzer-1 | accepted | Same root as run A's type-design-analyzer-2. |
| type-design-analyzer-2 | accepted | `stopVerdict` is narrowed to the `green-missing` kind, and the dead null guards are removed. |
| type-design-analyzer-3 | accepted | `observeOwedOrder` resolves the order in one place. A Proof that pairs the refactor obligations with `red-then-green` is refused at parse. |
| type-design-analyzer-4 | accepted | The untrusted-run flag moves onto the `green-owed` and `order-broken` progress variants. |
| comment-analyzer-1 | accepted | `docs/operations.md`: "a caller that owes no order". |
| comment-analyzer-2 | accepted | `docs/feature-guard-map.md`: "stop stays the authority for the order the Task owes". |
| comment-analyzer-3 | accepted | `commands/wave-gate.md`: the full `proof:green-baseline-unproven:green-missing`. |
| comment-analyzer-4 | accepted | The `isGreenRun` comment names both greens it serves. |
| architecture-tech-lead-1 | deferred | loom#390 item 5. |
| architecture-tech-lead-2 | accepted | One pure order-breaking transition shared by the refusal and the notice. |
| code-simplifier-1 | accepted | Same root as type-design-analyzer-2. |
| code-simplifier-2 | accepted | The root is resolved once, and the trusted run is built once. |
| code-simplifier-3 | accepted | Inline `GREEN_BASELINE_FAILURE_PREFIX`. |

## Refuted findings audit

There were none: neither run had a critical finding to refute.

## Validation (operator runs, not remediation evidence)

- `cd engine && bun scripts/typecheck.ts`
- `cd engine && npm run lint`
- The focused suites for refactor-reopening, green-baseline, green-baseline-feedback, red-then-green-feedback, task-rescope, wave-gate-checks, reopen-scope and state-file.
- `cd engine && npm run test:unit`, the full suite, after commit.

## Registered remediation

- One fresh remediation run, `run.pr389-rem-a`, sourced from `run.pr389-r1a`, with `defectFamily: not-required`. The engine audits every dirty path for one installation, so one run carries the fixes of both review runs.
- `supportPaths` name this plan and every touched path outside run A's frozen slice, all of them run B's fixes:
  - `commands/wave-gate.md`, `docs/feature-guard-map.md`, `docs/operations.md`;
  - `engine/src/core/green-baseline.ts`, `engine/src/core/green-baseline-feedback.ts`, `engine/src/core/red-then-green.ts`, `engine/src/handlers/red-then-green-feedback.ts`;
  - `engine/tests/core/green-baseline.property.test.ts`, `engine/tests/handlers/red-then-green-feedback.test.ts`.
