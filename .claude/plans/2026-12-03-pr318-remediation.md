# PR #318 remediation: Wave Gate full-tier lint skips files restored to their baseline

- **Branch:** `fix/wave-gate-lint-unchanged-files`, reviewed at head cdc2542a.
- **Review run `pr318-review-1`** (`.claude/reviews/review-and-fix-runs/pr318-review-1`): 0 criticals, 0 refuted, 14 advisories.
- **Policy `pr318-policy-1`:** all 14 advisories accepted. Disposition digest `eb96dedb3eb2f6151a87488df00ce6d9d07fd607e35c0b0bea9f495e43181a23`.
- No criticals survived and none were refuted, so no defect family is required.

## Scope

The 7 PR files:

- `engine/src/core/wave-lint-scope.ts`
- `engine/src/handlers/helpers/lint-wave-gate.ts`
- `engine/tests/core/wave-lint-scope.test.ts`
- `engine/tests/handlers/helpers/lint-wave-gate.test.ts`
- `docs/operations.md`
- `docs/engine-internals.md`
- `docs/feature-guard-map.md`

Support paths outside the frozen scope:

- `engine/src/core/artifact-baseline.ts` (`snapshotEquals` exported)
- `.claude/plans/2026-12-03-pr318-remediation.md`

## Advisory dispositions (DECLARED; all accepted)

| Advisory | Change |
|---|---|
| code-reviewer-1 | `startShaBaseline` treats an empty `start_sha` as no `start_sha`, the same way `task-rescope`, `task-mutation-check` and `task-owner-check` read it. A test covers both an unbaselined Task and one carrying only an `artifact_baseline`. |
| silent-failure-hunter-1, architecture-tech-lead-2 | The scope is resolved once (`resolveWaveLint`) and returns `{linted, dropped}`. The dropped paths go to stderr as `lint-wave-gate: wave N — skipped K path(s) restored to their baseline: …` (`restoredPathsNote`). The helper (`lintSelectedWave`) decides "no files to lint" on the resolved targets, and says `no files to lint: every written path is restored to its baseline or no longer exists` instead of "running" and then "passed". `collectModifiedFiles` and its tests are deleted; a grep of the whole repository found no other caller. `runFullTierWaveLint` keeps its `HookResult` contract for the start preflight (`wave-gate-start.ts`), the gate's completion (`wave-gate.ts`) and the completion suite (`wave-completion-suite.ts`), and it reports dropped paths through an injectable `report`, which defaults to stderr. Stderr there is parsed as JSON lines that skip anything else, so a text note is safe. |
| architecture-tech-lead-3, type-design-analyzer-1, type-design-analyzer-2 | The core takes one input per Task, `TaskWaveWrites = {current, population, atStart}`. Each field is an `ArtifactBaseline<"declared-artifact">` and its paths are `ReviewPath`. The core owns which baselines count (`taskWriteVerdicts`): the population entry for exactly the written path, plus the bytes at `start_sha`. The shell parses `artifact_baseline` with `parseTaskBaselineField(task, "artifact_baseline", …)`, and a parse error fails closed naming the Task. The shell itself (`observeTaskWaveWrites`) only canonicalizes paths, captures snapshots and parses. The verdict semantics are unchanged. The unit and fast-check properties were reworked, and new properties cover baseline selection: entries for paths the Task did not write are ignored, an absent baseline counts the same as an empty one, population and start_sha are interchangeable, and a Task with no baseline lints everything it wrote. |
| architecture-tech-lead-1, code-simplifier-1 | `snapshotEquals` is exported from `core/artifact-baseline.ts` and used by the core and by the property oracle. `sameSnapshot` is deleted, and so is the oracle's `JSON.stringify` comparison. The module header now says the scope makes the same byte comparison as `changedDeclaredArtifacts`. |
| comment-analyzer-1 | The property title now reads "drops a path exactly when every write of it has at least one baseline and its current bytes equal every one of them". |
| comment-analyzer-2 | The `waveLintScope` doc now reads "every written path is linted except one that every write of it proves unchanged". |
| comment-analyzer-3 | The `lint-wave-gate.ts` header now reads "drops the paths every writing Task proves unchanged (`waveLintPaths`, core/wave-lint-scope; an unbaselined path is linted)". |
| pr-test-analyzer-1 | New adapter tests through the git-backed `waveLintPaths`. An `artifact_baseline` entry holding the real snapshot with no `start_sha` means the path is dropped. A matching `artifact_baseline` with different `start_sha` bytes means the path is linted. |
| pr-test-analyzer-2 | New tests: a restored file listed by its absolute in-repo path is dropped, and a Task that lists the same path as absolute and relative is judged as one write, both restored and edited. |
| code-simplifier-2 | `populatedRepository` now uses `committedRepository` and `gitResult` from `tests/fixtures/git-repository.ts`. The private `spawnSync rev-parse` is gone. `spawnSync` stays for the CLI handler tests. |
| docs | `operations.md`: the empty `start_sha`, the core's ownership of the rule, the stderr note, the empty-scope message, and the parse-error engine error. `engine-internals.md`: skipped paths named on stderr. `feature-guard-map.md` §4.15: the scope rule and the stderr note. The derived engine and test line counts (~185.2k, ~290.3k) are restamped. |

## Validation (from `engine/`)

- `npm run typecheck`: clean.
- `npm run lint`: 2217 files, no violations.
- `npx vitest run tests/core/wave-lint-scope.test.ts tests/handlers/helpers/lint-wave-gate.test.ts`: 80/80 passed.
- `npx vitest run tests/docs/`: 123/123 passed.
- `npm test`: exit 0. Unit: 916/916 files, 23937 passed, 12 skipped (23949). Smoke: panel-mode 24/24, orchestration façades PASS, Pi resources passed, validate-task-graph 23/23.
