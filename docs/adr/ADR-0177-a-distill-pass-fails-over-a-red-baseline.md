# ADR-0177: A distill pass fails over a red baseline

## Status
Accepted (2026-12-24). Part of loom#331 (row C5). Amends
[ADR-0068](ADR-0068-the-distill-pass-is-an-engine-added-task-per-wave.md): `behaviour-preserved` is judged first by the
code the pass started from.

## Context
A Distill Task owes `task-completed` and `behaviour-preserved`. The second was satisfied whenever the attempt left its
scope unchanged, and whenever the engine wrote the snapshot back. Neither looked at whether the pass's own runs over the
starting code had failed.

So a pass that ran the tests, saw them fail and stopped settled `implemented`. The engine had the failure in its ledger
and said nothing. The Wave went on to its gate with red code, and the reviewers were dispatched over it. A pass that
edited, failed its tests and was restored settled the same way.

The red is the Wave's, not the pass's. The pass may not fix it: it may not change behaviour or edit a test.

## Options Considered
1. **Judge the starting code from the attempt's own ledger, and fail the obligation when it is red (chosen).**
   - Pros: no new run, no new obligation and no new transition. The epoch reading, the admission rule and the byte
     binding are the ones I6 and the green baseline already share.
   - Cons: it sees only what the pass ran. A pass that ran nothing says nothing.
2. **Have the engine run the Wave's tests before it dispatches the pass.**
   - Cons: another full run per Wave. The engine does not know which command covers the scope when the manifest
     declares none.
3. **Require a green baseline run, as a refactor reopening does (ADR-0151).**
   - Cons: a pass that finds nothing to change would owe a test run. ADR-0068 made an unchanged scope a legal outcome,
     and the Wave completion suite still judges the Wave.
4. **Settle a red baseline as an environment fault.**
   - Cons: code that fails its tests is not the environment. Three blocks would pass before anyone was asked to look.

## Decision
- **The judge** is `judgeDistillBaseline` in `core/distill-baseline.ts`, a pure function over one attempt epoch's ledger.
- **Baseline runs.** A baseline run is admitted by the TaskGraph's test-evidence policy, has an exit code and recorded
  per-file results, ran before the attempt's first write to a scope file, and ran over the scope's pre-implementation
  bytes (ADR-0127). A run after a write is none, even when the write was reverted.
- **Which failing file counts.** A file fails with a failed testcase or a collection error. A run that skipped a file's
  every testcase says nothing about that file.
  - A file another Task of the Wave declares is red when the latest baseline run that decides it fails it. A narrower
    run that leaves it out does not clear it.
  - Any other file is red only when the last baseline run reports it failing. A full-suite run whose only failures are
    unrelated, followed by a covering run that passes, is not red.
- **Pending acceptance files are excluded**: those of each Acceptance Contract the Distill Task runs in the red window
  of. `pendingAcceptanceFiles` reads `contractRole`, the rule the brief already tells the pass about them by.
- **The verdict** is `not-red` with the last baseline run, `no-baseline-run`, or `unproven` with a gap: `baseline-red`
  with its run and files, or `baseline-not-rerun`.
- **No run is still no failure.** A pass with no baseline run is judged as before.
- **A retry must run them again.** When attempt 1 of the lineage failed on a red baseline, attempt 2 must show a
  baseline run, or it fails as `baseline-not-rerun`. Otherwise a retry that ran nothing would hide the red. A
  remediated escalation starts a fresh lineage, which owes no such run.
- **Proof.** `behaviour-preserved` asks this first. A red baseline fails it as `distill-baseline-unproven`, before the
  restored, unchanged and tests-passed bases. When no judgment reached proof the gap is `ledger-unavailable`. An
  unreadable ledger never gets there: it settles as an environment fault, as it does for I6.
- **The restore still happens.** An attempt that changed its scope is restored as ADR-0068 §5 says. The second
  settlement reads the same ledger, so it fails too, with the scope as the attempt found it.
- **Outcome.** An ordinary semantic failure: retry, then escalation. Each gap mints its own receipt failure kind. The
  kind of a red baseline carries the failing files, bounded, and the retry's appendix lists them.
- **The remedy** says the Wave's own code is red, names the files and the Tasks of the Wave that declare them, and gives
  the `helper orchestration reopen-task` command. The pass is dispatched again once the reopened Task is implemented.

## Consequences
- A red Wave stops at its distill pass, before the Wave Gate dispatches a reviewer.
- A test that already failed before the Wave, and that the pass's last baseline run includes, fails the pass. The pass
  can run the covering tests alone to drop it.
- A flaky test in a Wave-declared file fails the pass unless a later baseline run passes it.
- A run filtered by test name can clear a file: the report shows its other testcases as skipped, and the ones that ran
  passed.
- A pass that runs no test before its first edit leaves no baseline to judge. On Claude Code the `distill-agent` machine
  refuses such an edit; on Pi nothing does.
- A State File written before this ADR loads as it is. A settled Distill Task keeps its stored Proof: reconcile never
  judges one again (ADR-0068 §9).
