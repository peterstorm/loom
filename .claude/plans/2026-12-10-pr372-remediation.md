# PR #372 remediation: the accepted review advisories, fixed at their root

Branch `fix/test-only-task-proof` (peterstorm/loom#372, ADR-0144). Review run
`.claude/reviews/review-and-fix-runs/raf-372-review-1`: 0 surviving criticals, 0 refuted criticals,
19 advisories. Policy run `.claude/reviews/review-and-fix-runs/raf-372-policy-1`
(`artifacts/disposition.json`): 15 accepted, 4 deferred. Each item lists its change, or why it was deferred.

## Accepted

| Id | Disposition |
|---|---|
| silent-failure-hunter-1 | **Fixed.** `settledOnlyByAttempt` became `attemptOnlySettlement(task): AttemptOnlySettlement \| null` (`distill-task`, `tests-only-reopening`, `test-files-pass`), the reason reconcile leaves a Task as it is. The handler's stderr line is the pure `reconciledTaskLine(task)`, which appends `left to its next attempt: <reason>` for an unresolved Task it skipped, so an unchanged failed Task no longer reads as one reconcile judged. ADR-0093's reference, ADR-0144 and `docs/verification.md` name it. |
| pr-test-analyzer-1 | **Fixed.** `test-file-task-proof.test.ts`: a waived-regression Test-File Task is returned by `reconcileTaskFromStoredEvidence` untouched (`toBe`), with `attemptOnlySettlement` = `test-files-pass` and the exact output line; a regression-required Test-File Task whose attempt failed `test-files-not-changed` is reconciled to `satisfied` with its frozen `TEST_FILE_TASK_OBLIGATIONS` and `test-file-task-changed` evidence over the changed file (fails if `testFileTaskOfProof` is replaced with `null`). |
| pr-test-analyzer-2 | **Fixed.** `returnToRevalidation` of a tests-only reopened Test-File Task, and of an attesting one, derives `TEST_FILE_TASK_OBLIGATIONS`; a tests-only reopened Test-File Task that fails twice escalates to a pending Proof of exactly those obligations (the `withoutReopenScope` path through `settleObservedImplementation`). |
| pr-test-analyzer-3 | **Fixed.** `redThenGreenStatusView` gives an added Test-File Task `not-owed` / `test-file-task`; `renderRedThenGreenStatus`'s header ends with `NOT_OWED_REASON_TEXT["test-file-task"]`, and `docs/reference/helpers.md` is read and must quote that exact text. |
| pr-test-analyzer-4 | **Fixed.** On an engine-run graph (`testEvidence` override, added to the `renderI6Brief` fixture), the brief's engine-run command is `runTests([src/a.test.ts, src/b.test.ts])`, with no `<test file>` placeholder. |
| pr-test-analyzer-5 | **Fixed.** Each negative State File / Proof test asserts its refusal substring (`proof obligations do not exactly match`, `implementation-files-unchanged and test-files-changed must stand together`, `changed-test-files results must carry their obligation exactly`, `reopening`). New case: a pre-ADR-0144 I6 Proof on an attesting Task over test files only is refused, while the same Task's attested Proof loads. |
| type-design-analyzer-1 / architecture-tech-lead-2 | **Fixed.** The Test-File Task obligation is its own kind, `test-file-task-changed` (and its satisfied evidence `test-file-task-changed`). `namesReopening` and `ReopeningTestFilesChanged` are gone; the `test-files-changed` wire parser again requires `reopening`; the evaluator, `failureMatchesObligation`, `evidenceMatchesObligation`, `testFileTaskOfProof`, `testsOnlyShapeErrors` and the obligation/evidence parsers read the kind. `proofObligationsMatch` (State File) is now an exhaustive `switch`, which caught that the new kind would otherwise have matched by kind alone. ADR-0144, `docs/verification.md` and `docs/reference/recovery.md` name the kind. |
| type-design-analyzer-3 | **Fixed.** `TaskFileScope` carries `expectation: DeclaredArtifactExpectation`, built by `declaredTaskFiles` from the Task's role and mode; `testFileTaskFiles` answers null for anything but `changed`. It is the one predicate both the duty rule's file half (`fileExemption`) and the derivation (`taskArtifactScope`, which lost its own guard) ask. `ScopedTask = TaskFileScope & {policy}`; population, `add-task`, re-scope, revalidation (reads the Task without the attestation it ends), the escalation re-derive and the State File build it through `declaredTaskFiles`. The duty property test now generates all three expectations and asserts the derivation takes the Test-File Task Proof exactly when the duty rule's exemption is `test-file-task`. |
| comment-analyzer-1 | **Fixed.** `verificationPolicyLines` doc lists the Test-File Task (ADR-0144); `engineRunSection` doc names it too. |
| comment-analyzer-2 | **Fixed.** `withoutReopenScope` doc: the fresh Proof owes I6 unless the Task is a Test-File Task; a Test-File Task gets its Test-File Task Proof, which is not a reopening's. |
| comment-analyzer-3 | **Fixed.** Section comment: "A Test-File Task whose Proof is derived under a regression waiver owes test-files-pass". |
| code-simplifier-1 | **Fixed.** `testsOnlyScopeOfProof` and `testFileTaskOfProof` use `obligations.find(<kind guard>)`. |
| code-simplifier-2 | **Fixed.** The single-use `ReopeningTestFilesChanged` alias is gone with the distinct kind. |
| code-simplifier-3 | **Fixed.** `populatedTask` and `pendingAuthoredTask` take `scope: RedThenGreenScope`. |
| code-simplifier-4 | **Fixed.** Both test files call `renderI6Brief` directly. |

## Deferred

| Id | Reason |
|---|---|
| type-design-analyzer-2 | A branded Test-File answer type is subsumed by the derivation-seam deepening below. |
| type-design-analyzer-4 | A Proof-derivation version stamp is a separate migration concern; ADR-0144 documents the tolerance, now limited to real Test-File Tasks. |
| architecture-tech-lead-1 | `derivePendingProofFor(task, scope)` is a deepening across five modules; ADR-0144 chose the current threading. Follow-up. |
| code-simplifier-5 | Same derivation-seam deepening as architecture-tech-lead-1. |

## Also changed

- Outside the PR's diff: `docs/adr/ADR-0093-a-reopen-names-what-the-finding-needs.md` (its reconcile
  reference now names `attemptOnlySettlement`, which the doc-reference lint requires) and
  `engine/tests/core/task-scope-rules.test.ts` (its `ScopedTask` fixture states `expectation`).
- `docs/feature-guard-map.md` line counts (`~194.1k` src, `~303.1k` tests), as `tests/docs/facts.test.ts` derives them.

## Validation

```bash
cd engine && npx tsc --noEmit -p .
cd engine && npx vitest run tests/core/test-file-task-proof.test.ts tests/core/red-then-green-duty.property.test.ts \
  tests/core/task-artifact-expectation.test.ts tests/core/task-scope-rules.test.ts tests/core/tests-only-reopening.test.ts \
  tests/core/test-files-pass.test.ts tests/handlers/helpers/reconcile-implementation-proof.test.ts \
  tests/handlers/helpers/reconcile-implementation-attestation.test.ts
npm run verify   # at the worktree root
```
