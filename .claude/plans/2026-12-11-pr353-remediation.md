# PR #353 remediation: derived review scope leaves out Orchestration Records

- **Branch:** `fix/review-scope-excludes-orchestration-records` (worktree `loom-orchestration-records`)
- **Merge:** origin/main merged first (375fa03a). Conflicts in the ADR index and the guard map were resolved. The
  semantic conflict with ADR-0143 (#365) was reconciled: `removals.ts` imported `RETRO_DIRECTORY` from
  `retro-record.ts` and used "Orchestration Record" broadly. It now reads `isOrchestrationRecordPath` and names
  engine-owned paths separately. CONTEXT.md carries one definition.
- **Scope:** derived (18 files vs origin/main after the merge)
- **Review run:** `.claude/reviews/review-and-fix-runs/rf353-review-1` (result digest `66b0940c…`)
- **Policy publication:** `.claude/reviews/review-and-fix-runs/rf353-policy-1` (disposition digest `7acb9eef…`)

## Surviving criticals

None (0 surviving, 0 refuted). Defect-family accounting: `not-required`.

## Advisory dispositions (DECLARED)

| Finding | Decision | Fix |
|---|---|---|
| code-reviewer-1, type-design-analyzer-1, architecture-tech-lead-1, code-simplifier-1 | accepted | `SPEC_ARTIFACT_DIR`/`PLAN_ARTIFACT_DIR` are retired. `phase-artifact-paths.ts`, `advance-phase.ts`, `pi/subagent-settlement.ts` and their tests import `SPEC_ARTIFACT_ROOT`/`PLAN_ARTIFACT_ROOT` from `orchestration-records.ts`. `ARTIFACT_PATH_TOKEN` is built from those roots. |
| silent-failure-hunter-1 | accepted | `start` writes one `standalone-review-records-left-out` stderr JSON line when a derived scope leaves records out. |
| pr-test-analyzer-1 | accepted | A real-Git test puts one record in the committed, staged and unstaged sets, plus a tracked unstaged record. A unit test and properties cover the partition. |
| pr-test-analyzer-2 | accepted | An end-to-end `start` over code plus a record asserts the registered scope is `["src/x.ts"]` and checks the notice. |
| type-design-analyzer-2 | dismissed | Scope-forming code reads only the record-free lists, through one pure function, and the mixed-scope test pins that. `untracked`/`created` keep records by design. |
| type-design-analyzer-3 | accepted | The nullable refusal string is replaced by `DerivedReviewScope` (`reviewable` / `records-only` / `no-change`) and `recordsOnlyRefusal(NonEmpty)`. |
| comment-analyzer-1, code-simplifier-2 | accepted | The run id is renamed to `run.recorded-before-0135`. |
| comment-analyzer-2, architecture-tech-lead-3 | accepted | The File Reference entry, guard map and removal test titles name engine-owned paths alongside Orchestration Records. |
| architecture-tech-lead-2 | accepted | The pure `leaveOutOrchestrationRecords`, `deriveReviewScope` and `changedPathUnion` live in `core/scope-classification.ts`. The Git shell only observes paths. Start and preparation share one union. Filtering stays at observation time. |

## Refuted findings

None.

## Validation

- `bun run typecheck`, `bun run lint`
- `vitest run` full suite. `tests/handlers/pre-tool-use/guard-red-then-green-shim.test.ts` hangs in this
  environment on main as well and is unrelated to this change.
- `tests/docs/facts.test.ts` for the guard-map counts
