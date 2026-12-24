# ADR-0175: A declared test file must be one the runner collects

## Status
Accepted (2026-12-24). Closes loom#367. Adds one question to the Decompose Admission of
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), and to `add-task` and
`rescope-task`.

## Context
Where a TaskGraph froze an `affectedRunner`, only runs the engine makes with it prove anything. A test runner collects
only the files its own configuration includes. In one recorded run two Tasks declared test files under a directory that
configuration left out, and the Task that would widen it was planned four Waves later. Each attempt wrote sound tests, and
no engine run could show them red or green. Everything needed to see this was there when the graph was populated.

## Options Considered
1. **Read the runner's configuration.** Every runner has its own, often a program (`vitest.config.ts`), with defaults,
   workspaces and flags on top. Loom would keep a second, wrong copy of each runner's rules.
2. **Ask the runner to list its files.** Vitest and Jest can, each with its own flags; the frozen command is an arbitrary
   script, and a listing command may collect differently from the run that must prove the Task.
3. **Leave it to the attempt.** It fails with "the run shows nothing for this file", after the work is done.
4. **Run the frozen runner itself over files that cannot load, and see which it names.** Chosen.

## Decision
**A Task that must show each of its test files run is refused when the project's own runner does not collect one of them.**

- **How it is asked.** In an isolated copy of the repository every asked file is written as one that throws when it loads.
  The frozen command runs over them. A runner that collects a file reports that it could not load it, and no asked file's
  tests run. The file must still parse: `vitest related` ends with an empty report when a named file does not.
- **When a file is uncollected.** Only when a run over the uncollected files alone leaves a report that names no file, and
  the same runner did name some other file, asked about or one of at most 20 existing test files. Alone, because a runner
  that stops at its first failure leaves the rest out. Some other file, because Vitest writes the same empty report when
  its `globalSetup` fails. A file outside the runner's directory is uncollected without a run.
- **Everything else is undetermined and refuses nothing**: a missing or unreadable report, one that does not say which files
  ran, a timeout (120 s for all runs of one question). The operator gets a notice.
- **What the empty report means is the report's own word** (`reportedTestFiles`): it holds nothing and claims nothing. The
  summary reader refuses that report on purpose, since a run of nothing must never count as a pass.
- **Which Tasks must show each file.** One that owes new tests, whose green names every test file; and a Test-File Task
  under a regression waiver. Any other Task can settle without the file, so for it an uncollected file is a notice: a Task
  may rightly keep an end-to-end spec the unit runner leaves out.
- **A Task that changes the configuration in time defers the refusal.** When a Task that has not run yet declares, in the
  same Wave or an earlier one, a file that may configure the runner, the operator gets a notice naming it. When such a Task
  comes later, the refusal names it and its Wave. Files are read as configuration by name and format, widely: a wrong guess
  loses a refusal and never causes one.
- **When it is asked.** At the decompose stop on Claude Code and Pi, at population, and by
  `validate-task-graph --decompose-payload`, each only once the reply is admitted otherwise. `add-task` and `rescope-task`
  ask about the test files the edit adds, outside the lock; an edit that outgrew the question under the lock is refused.

## Consequences
- The decompose agent is told which file is not collected, and why, while it can still correct the plan.
- Those stops and commands take as long as the runner's runs need, up to two minutes, and only when a test file is declared.
- Measured with Vitest 3.2.4, both `run` and `related`. A runner whose report does not say which files it ran, or that
  writes none for a file it cannot load, is undetermined: there Loom says it could not tell.
- A deferred file is not asked about again when its Wave starts. If the configuration change misses it, the attempt fails
  as before.
- `vitest related` may also run existing tests that import an asked file. Whatever the frozen command does outside the
  repository it does here too, as in every run of it.
