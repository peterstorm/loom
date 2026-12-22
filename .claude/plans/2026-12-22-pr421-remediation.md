# PR #421 remediation, Fix Round 1

- Branch: `feat/change-gate`
- Scope: the PR diff against `origin/main` at `2631f1cb` (18 files, review kind `all`)
- Review Run Directory: `.claude/reviews/review-and-fix-runs/run.pr421-r1-review`
  (result digest `c8f29e3905853b1daff986b3448f5e711fdc7a6c2f9a79ee904c9ada16bc7d86`)
- Policy publication: `.claude/reviews/review-and-fix-runs/run.pr421-r1-policy`, run `run.pr421-r1-policy`,
  dispositionDigest `7917fe94b878fa0b20cc9409f839b02630c50b509e55283b0a204cc59260124e`
- Fix Round: first on this branch (triage on merit). The next round names this policy publication in `round.previous`.

## Criticals

8 surviving, 0 refuted. They describe three defects. All statements here are DECLARED;
the engine observes only the check `project:change-gate-repair`.

### `group.gone-source`

- Findings, all repaired: `code-reviewer-1`, `silent-failure-hunter-2`, `type-design-analyzer-1`, `architecture-tech-lead-1`
- Root cause: Every step read only paths still present, so a deleted module left the affected tests not owed and the gate passed.
- Invariant: A deleted, moved or symlinked source or test-support file beneath the runner's cwd makes every test file there an affected test.
- Historical RED: The deleted-module tests in change-gate.test.ts and change-check.test.ts fail against the reviewed commit 2631f1cb.
- Siblings:
  - `engine/src/handlers/type-check-placement.ts`: repaired. A deleted TypeScript file is checked by every project its nearest config leads to.
  - `engine/src/orchestration/change-gate-runner.ts`: repaired. The fix proof already restored a deleted file from the base, so its logic is unchanged; the repair here is the test that covers it.

### `group.compiling-project`

- Findings, all repaired: `code-reviewer-2`, `silent-failure-hunter-3`, `architecture-tech-lead-2`
- Root cause: The nearest tsconfig.json was assumed to compile the changed file, and tsc exits 0 when it compiles nothing.
- Invariant: Typecheck passes only when a project whose program holds the changed file compiled whole; a governed file that no project holds is undecided.
- Historical RED: The solution-style and excluded-file tests in change-check.test.ts fail against the reviewed commit 2631f1cb.
- Siblings:
  - `engine/src/handlers/type-check-placement.ts`: repaired. New: asks tsc which project compiles each changed file. The edit-time check still uses the nearest config; it is advisory by contract and gates nothing.

### `group.failed-exit`

- Findings, all repaired: `silent-failure-hunter-1`
- Root cause: The gate's test verdicts read the report alone and dropped the runner's exit code and signal.
- Invariant: A runner that exits as failed while its report names no failing test leaves the step undecided.
- Historical RED: The failed-exit cases in change-gate.test.ts fail against the reviewed commit 2631f1cb.
- Siblings:
  - `engine/src/core/task-mutation-check.ts`: checked-unmodified. ADR-0071 decides that the shared classifier does not read the exit code. The gate reads it in its own verdicts, and mutates nothing unless its affected-tests step passed.
  - `engine/src/handlers/subagent-stop/stop-checks.ts`: checked-unmodified. The affected-test stop check also ignores a non-zero exit. A killed run is noted there, and its result is not completion evidence. Recorded on loom#420.

## Advisory dispositions (DECLARED)

| Finding | Decision | Reason |
| --- | --- | --- |
| code-reviewer-3 | accepted | Sound: a compiler-option change alone was never compiled. A changed tsconfig now compiles every project its nearest config leads to. |
| code-reviewer-4 | deferred | The claim is sound, but the gate fails closed: it refuses and names the path, and never passes. Judging the rest needs a receipt field for what was left unjudged, which is a format decision for the slice that reads receipts (loom#420). |
| silent-failure-hunter-4 | accepted | Sound: the refusal hid Git's own diagnosis. It now carries the error. |
| silent-failure-hunter-5 | accepted | Sound: an unlinted file went unnamed beside another's violations. Both are now findings. |
| silent-failure-hunter-6 | accepted | Sound: a failed gate must stay exit 2. The unwritten receipt is now reported beside the unchanged verdict. |
| pr-test-analyzer-1 | accepted | Sound gap. A test where main moves on after the branch point pins the merge base. |
| pr-test-analyzer-2 | accepted | Sound gap. A handler test covers a project with no installed compiler. |
| pr-test-analyzer-3 | accepted | Sound gap. A handler test covers the tsconfig at the runner's cwd. |
| pr-test-analyzer-4 | accepted | Sound gap. Handler tests cover a deleted module and a fix that moved a module. |
| pr-test-analyzer-5 | accepted | Sound gap. A handler test covers an unwritable receipt for a failing and a passing change. |
| pr-test-analyzer-6 | accepted | Sound gap. A handler test puts origin/main and main on different commits. |
| type-design-analyzer-2 | accepted | The conflation is real but both states need the same treatment: no runner or compiler can be asked about either. The boolean becomes a named standing, `file` or `gone`, that says so. |
| type-design-analyzer-3 | accepted | Sound: an empty list read as passed. The steps are now a fixed tuple. |
| type-design-analyzer-4 | accepted | Sound: null was ambiguous for a generic result. The function now returns `judged` or `busy`. |
| comment-analyzer-1 | accepted | Sound: the comment was wrong. It is replaced by the standing's own definition. |
| comment-analyzer-2 | accepted | Sound: the header now names the compiler cache. |
| comment-analyzer-3 | accepted | Sound: projectOf is replaced by a lookup that asks tsc what each config compiles. |
| comment-analyzer-4 | accepted | Sound: the comment now separates named faults from thrown ones. |
| comment-analyzer-5 | accepted | Sound: the limits of mutant runs are now documented separately. |
| comment-analyzer-6 | accepted | Sound: the whole-run mutation limit is now documented. |
| comment-analyzer-7 | accepted | Sound: both rows now list the missing cases. |
| comment-analyzer-8 | accepted | Sound: the comment now claims this for the default directory only. |
| comment-analyzer-9 | accepted | Sound: the title now states each row's two verdicts. |
| architecture-tech-lead-3 | accepted | Sound: the budget is now a field each caller sets, 480 s for a Task and 30 minutes for the gate. |
| architecture-tech-lead-4 | accepted | Sound: the core now receives the uncompiled and ungoverned files and names them. |
| code-simplifier-1 | accepted | Sound: the gate now uses the shared listing helpers. |
| code-simplifier-2 | accepted | Sound: the diff now runs in the shadow administration directory, which runs no repository filter. |
| code-simplifier-3 | accepted | Sound: it now uses TaskMutationCheckSetting. |

## Validation

- `cd engine && npm run typecheck && npm run lint`
- the three unit slices: `LOOM_VERIFY_SLICE=unit:N/3 npm run verify`
- `bun tests/change-gate-junit.ts .loom/completion-reports/change-gate-repair.xml`
