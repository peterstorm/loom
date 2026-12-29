# Remediation: a failing test is outside the list by its path, not by its name (loom#530)

Source review: `rf-outside-a`, one critical, upheld 3 to 0.

## Defect

A test file the Task lists was called outside its file list when the runner reported it with a leading `../`. Take a
Task that lists `calibration/kernel.test.ts` and a runner that launches in `engine`, whose Vitest config includes
`../calibration`. The report says `../calibration/kernel.test.ts`. The stop told the agent it may not change its own
test, and the settlement offered to add a file that is already listed.

## Why it was reachable

"Outside" was decided on the report's spelling: no listed path is equal to the name or ends in it. That covers a runner
beneath the root that names files beneath itself, and no other. The resolved path was computed later, at settlement
only, and was never compared with the list. The property test generated names by cutting leading segments, so it held
the same assumption as the code.

## Invariant

Whether a failing test is outside a Task's list, and whose it is, is decided on the repository path the report name
means. A name with any reading on the Task's list is never called outside. A name with no single path is said to have
none, and no command or report instruction treats it as a path.

## Repair

`outsideTests` takes the reported names with the repository they were made in: its root, the runner directories and an
existence predicate. It answers `placed` (one `ReviewPath`, every name the report gave it, the unfinished Tasks that
list it) or `unplaced` (the name, the Tasks it may belong to). Both callers use it and neither resolves a name itself.

| Sibling | Before | Now |
| --- | --- | --- |
| stop: is it outside | by name | by path |
| stop: the file it shows, which a `scope-need` report must name | the report's name | the repository path |
| stop: owners, when the name fits files of several Tasks | none | each of them |
| settlement: is it outside | by name | by path |
| settlement: one file under two names | listed twice | once |
| settlement: a name with no single path | dropped silently | counted and listed |
| settlement: a path whose presence cannot be observed | absent | may exist |
| ownership | `regressionScope` at the stop, `fileOwners` at settlement | `fileOwners` for both |

`regressionScope` still decides which failures count against a Task (ADR-0080). It moves a verdict and is unchanged.

## Tests

Red before the repair: in `tests/handlers/stop-checks.test.ts`, a runner in `src` reporting `../src/ledger.test.ts`,
which the Task lists, was marked `[outside your file list]`; in
`tests/handlers/helpers/exact-implementation-settlement.test.ts`, one file under two names came out twice and a name
with no file not at all.

The property in `tests/core/outside-tests.test.ts` writes each listed file as a runner in any directory would, `../`
included, over any set of present files, with the directory known or not. Run:

- `tests/core/outside-tests.test.ts`
- `tests/core/affected-stop-check.test.ts`
- `tests/core/settlement-remedy.test.ts`
- `tests/handlers/stop-checks.test.ts`
- `tests/handlers/helpers/exact-implementation-settlement.test.ts`

## Advisories

Done: all fifteen. Beside the table above: the path is the existing `ReviewPath` brand; the guidance for an unanchored
testcase also says to leave another Task's file alone, so the comment that says so is true; the ten-file limit's comment
names every repair it withholds; `launchedCommands` lists a frozen manifest's commands once; `fileFailed` is the one
test of a failed file; only an applied settlement is looked into; the test's double cast is gone.

Left: the stop's `pathExists` port reads a path it cannot observe as absent. The planner uses the same port to tell a
deleted file from a changed one, so its answer is not changed here. It cannot make a listed file outside, because the
list is compared with every reading, present or not.

## Rejected alternatives

- Strip a leading `../` before the comparison by name. The settlement would still decide on a name, and the stop would
  still show one.
- Trust the one present reading over the list. A run launched where the manifest does not say could then blame the
  Task's own file.
- Give an unplaced name the first path that fits. A command would name a guessed file.
