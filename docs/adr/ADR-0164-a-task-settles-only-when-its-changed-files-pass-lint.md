# ADR-0164: A Task settles only when its changed files pass lint

## Status
Accepted (2026-12-22). Lint half of loom#321. Extends ADR-0130's fault table and adds a fifth stop check beside ADR-0071
and ADR-0092.

## Context
Full-tier lint ran only at the Wave Gate. The immediate tier answers each edit, but the full-tier rules (nested ternaries,
duplicate blocks, function length, import direction) first spoke after every implementer of the Wave had ended. The fix
then cost a Task Remediation: a new agent, without the context of the one that wrote the code, for a defect a linter names
in under a second.

## Options Considered
1. **Run full-tier lint after every edit.** Rules over a whole function or file fire on half-written code.
2. **A new proof obligation for lint.** The obligation list is frozen when a TaskGraph is populated, so
   a running graph would need a migration, and a graph frozen earlier would never owe it.
3. **Let `task-completed` decide it, and hold the stop first.** Chosen. Every Proof already owes `task-completed`, and
   work that its own gate will refuse is not completed.

## Decision
- **Settlement refuses.** When an attempt completed but a file its Task changed fails full-tier lint, `task-completed`
  fails with `changed-files-fail-lint` and the findings. It is a semantic failure: attempt 2 receives the findings in its
  retry context, and a second failure escalates.
- **The stop holds first.** A fifth stop check, `lint`, runs the same lint before settlement and keeps the same agent
  working, at most 3 times. On Pi it reports only, because the agent has already ended.
- **One scope rule.** The stop, the settlement and reconcile call one observation. It maps the Task's writes to the
  artifacts of its attempt scope: those it declares, and those its earlier attempts changed, which a rescope may have taken
  out of the declaration but the gate still reads. A file that another Task of the Wave declares now is that
  Task's, unless that is the Distill Task, which declares them all and answers only for what it changes. The observation then
  uses the Wave Gate's own path selection (`waveLintPaths`) and linter, which leave out each file its baselines prove
  restored. A write below a declared directory lints the whole directory. A
  Task is never refused for a file the gate would not read, and a parallel Task's file is never in the scope. The stop
  takes its writes from the attempt's ledger and the settlement from the bytes, so only the settlement sees a change the
  ledger did not record.
- **No answer is not a pass.** A lint that cannot judge a file, or cannot run, settles as the environment fault
  `lint-observation-unavailable`, which spends no attempt and escalates at ADR-0130's cap. At the stop it is a note.

## Consequences
- The Wave Gate keeps its lint. It now finds something only when files interact across Tasks, or when a file changed after
  its Task settled.
- A finding in a line the Task did not write still holds it, when the file is one it changed: that is the gate's rule. Six
  rules have a baseline (`lint-project --write-baseline`) for accepted debt; a finding of any other rule must be fixed, or
  the rule or path configured off.
- Tests are linted as they are at the gate, so a test fixture that breaks a rule holds its Task.
- Typechecking the changed files is the other half of loom#321 and is not decided here.
