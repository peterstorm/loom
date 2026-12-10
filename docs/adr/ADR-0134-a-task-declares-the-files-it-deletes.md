# ADR-0134: A Task declares the files it deletes

## Status
Accepted (2026-12-07). Closes loom#340. Amends the Task field set of
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), from fourteen fields to
fifteen, and adds one environment fault kind to the table of
[ADR-0130](ADR-0130-exhausting-environment-blocks-escalates-and-an-agents-own-fault-is-a-semantic-failure.md).

Amended by [ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md) (2026-12-10): a Declared
Deletion is a Removal. Every file that references it must be in the deleting Task's scope or declared deleted too, by a Task of its Wave or an earlier one,
checked at Decompose Admission and at every plan edit that can orphan a reference (`rescope-task`,
`withdraw-task`).

## Context
alert-bridge's stateless-noc run, Wave 9, T38 (the cutover) had to delete the legacy test files its plan named, so
it declared them in its `file_list`, the only way a Task may write a path.

Nothing could tell a declared file the Task deletes from one it keeps:

- The implementation brief built the engine test command from every declared test file
  (`namedEngineRunFiles`), so `helper run-tests` ran the deleted files too. The JVM runner reported each missing class
  as a collection error: `716 tests / 99 failed`, every failure a file the Task deleted as told.
- The I6 judge requires a green run in which every declared test file ran and passed. A deleted file cannot run, so
  the attempt settled `red-then-green-unproven:green-missing` and `trusted-fail`. The attempt was the last one, and
  the Task escalated.

The operator's workaround was `rescope-task --remove-file` for every deleted test file. It took the deletions out of
the Task's scope, so the Wave's review packets no longer showed them.

## Options Considered
1. **Drop every absent declared test file at settlement.** This needs no declaration, but it is fail-open. An agent
   could delete a test it cannot make pass, and settlement would read the deletion as success.
2. **Treat every declared deletion as gone, by declaration alone.** A Task that declared a deletion but kept the file,
   or rewrote it, would have a test file no run ever has to pass.
3. **A declared deletion, honoured only once it is observed (chosen).** Decompose declares what each Task deletes. A
   deleted test file leaves the set a run must pass only when the declaration and an observation agree: the Task
   declared the deletion, and settlement sees the file absent.

## Decision
- **Every decompose Task answers `deleted_files`**: the `file_list` paths it removes from the repository, distinct,
  `[]` when it deletes nothing (ADR-0129's "every field is an answer"). The parse lives in
  `core/declared-deletions.ts` (`parseDeletedFiles`). A path must be one of the Task's own declared files: a Task
  deletes only what it may write, and the deletion stays in its review scope.
- **The stored Task carries `deleted_files`** when non-empty. Absent is none, as on every graph stored before this
  ADR. The State File load refuses an empty list, a list that is not distinct or not in `file_list` order, and a path outside
  `file_list` (`parseStoredDeletedFiles`).
- **A Declared Deletion is gone only when observed** (`classifyTaskFiles`, its `deleted` argument). The argument is
  one of two branded readings (`DeletionsReadAsGone`), so the compiler keeps them apart: `ObservedAbsent`, minted only
  by the observation, and `DeclaredAsGone`, every declaration with nothing observed (below). A judged run cannot be
  handed a declaration nobody observed:
  - where a run is judged, the settlement shell and the in-flight I6 feedback both classify through one shell
    function, `observeTaskFiles` (`utils/declared-deletion-observation.ts`), which `lstat`s each declared deletion
    under the one absence rule of `file-absence.ts` and reads only the absent ones as gone, so the feedback sees the
    test files settlement will judge. `lstat`, so a dangling symlink at a declared path is still a file. A stat that
    fails for any reason but absence makes the observation unavailable, the engine's failure, never a deletion:
    settlement blocks on the environment (`deletion-observation-unavailable`, consuming no attempt) and the
    feedback stands down;
  - a deleted test file leaves `testFiles` for `deletedTestFiles`, so no green has to run it;
  - a declared deletion that is still present stays a test file, and the green has to pass it, as before. A Task
    cannot declare a test away and keep it;
  - an undeclared absent test file is still owed, and still fails;
  - a deleted implementation file stays an implementation file: removing code is writing it, and its
    `declared-artifact-changed` obligation is satisfied by the deletion as before.
- **What instructs rather than judges reads every declaration as gone** (`DeclaredAsGone`, through
  `classifyDeclaredTaskFiles`). Nothing is observed at dispatch, so the brief's engine-run command names only the
  retained test files, its file list marks each deletion, and its I6 section lists the deleted test files apart.
  `red-then-green-status` lists them under their own heading.
- **Every other reader of a Task's test files reads the retained ones** (`retainedFiles`, comparing normalized
  paths): the scope rule that an I6-owing Task declares a test file (it must declare one it keeps; the rule takes the
  Task's deletions and applies `retainedFiles` itself), the Task mutation check, and a tests-only reopening, whose
  frozen partition covers `file_list` less its deleted test files (a deleted implementation file stays off limits),
  proven against the frozen classification when the State File loads.
- **An operator can declare a deletion on a pending Task**: `rescope-task --delete-file <path>`. The path must be in
  the resulting `file_list`; `--remove-file` of a deleted path drops its declaration too. The audit records the
  newly declared paths (`TaskRescopedEdit.deleted`). `add-task` adds a Task that deletes nothing; a deletion on it is
  declared by rescoping it.

## Consequences
- T38's shape settles: its deleted tests are neither run nor owed, and they stay in its scope, where review sees them.
- The decompose agent must say what each Task deletes. A payload that omits `deleted_files` is refused by name, like
  every other omitted field.
- A Task that declares a deletion but leaves the file behind is judged as if it had not declared it. A test file it
  kept must pass.
- No Proof obligation changed. A graph stored before this ADR loads unchanged and reads as deleting nothing.
