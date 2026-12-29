# ADR-0215: A Contract Revision can apply the patch it records

## Status
Accepted (2026-12-28). Closes loom#259. Extends
[ADR-0057](ADR-0057-contract-revision-refreshes-only-untouched-skeletons.md) and
[ADR-0185](ADR-0185-a-contract-revision-records-only-tests-that-load.md). Amends
[ADR-0067](ADR-0067-security-ballots-are-bound-to-issued-verifier-spawns.md): a subagent may not run `revise-contract`.

## Context
The documented way to change a frozen contract was to edit its files and then run `helper revise-contract`. During a run
the edit guard refuses the parent session every edit in the repository, on Claude Code and on Pi. The helper had no way to
write, so operators wrote the files with scripts. One run recorded 27 revisions that way. Three things were wrong with it:

- The edit was not limited to the contract. A script can change any file, and the revision then records what it finds.
- The checks came after the write. A refused revision left the changed bytes on disk, which the next Wave Gate reports as
  drift.
- The record did not say what was applied, only the digests before and after.

The issue asked for the same for the plan file: operators synchronised its type sketches after each revision.

## Options Considered
1. **`revise-contract --apply <patch>`: check, write and record in one command (chosen).**
2. **A write grant for the operator, limited to the frozen paths and to a time.**
   - Cons: the edit guard learns a second kind of authority, and the checks still come after the write.
3. **Replacement files instead of a patch.**
   - Pros: easier to produce.
   - Cons: whoever approves it cannot read the change from it, and it silently overwrites bytes nobody expected.
4. **A journal of the old bytes, so that a run that died can be rolled back.**
   - Cons: one more protected record with its own recovery. The patch and the frozen digests already hold the same facts.

## Decision
- **The patch.** `--apply` names a unified diff in Git's form, its paths from the repository root. It may change only the
  text of files the named contract freezes, each once. Any other path, a created, deleted, renamed or copied file, a mode
  change and a binary change are refused while it is parsed (`contract-patch.ts`). A hunk fits at the line it names, or the
  patch is refused. A hunk with less context after its change than before it must end where the file ends, and one with less
  before it must begin where the file begins, as `git apply` has it. A hunk without context must do both.
- **The base is the freeze.** Every frozen path of the contract must hold its frozen bytes. A revision with a patch then
  records that patch and nothing else.
- **Checks before writes.** The checks of a revision run on the patched bytes while they are only in memory. The run of the
  acceptance tests (ADR-0185) gets them in its isolated copy.
- **One lock.** Under the TaskGraph lock the revision is admitted once more, the files are written, the skeletons are
  refreshed and the revision is committed. A file is replaced only while it holds the bytes the check read, never through a
  symbolic link, and it keeps its mode. The revision without a patch now refreshes skeletons under the lock too.
- **A repeat writes nothing.** The digest of the patch is what makes a repeat recognisable. When the contract's latest
  revision applied the same patch and the frozen files still hold what it froze, the command answers "already recorded as
  revision N" and succeeds, also with another `--reason`. The digest of an earlier revision is no repeat: a patch, its
  reverse and the patch again are three revisions, because the bytes changed in between. Such a patch is judged like any
  other. A file that already reads as the patch leaves it is refused, so no patch is applied to its own result.
- **A step that fails** in a revision with a patch puts back every file this run wrote, skeletons included, under the lock.
  First it reads the TaskGraph: when the revision is recorded after all, nothing is put back. The failure names what stays:
  a file that could not be put back, a file an earlier run had already patched, and a prepared file nobody could remove.
  Without a patch, refreshed skeletons stay beside the files the operator edited.
- **A process that dies** between the first write and the commit leaves frozen files with patched bytes and no revision. A
  Wave Gate reports that as drift. The same command finishes it: a file that the patch, read backwards, turns into its frozen
  bytes counts as written. There is no separate record to clean up.
- **The record.** The revision carries `patchSha256`, the digest of the patch file's bytes. It is absent on a revision
  without a patch, and on every older one.
- **Who may run it.** The guard that keeps subagents from orchestration authority refuses `revise-contract` on both
  harnesses. Before, only the rule that no subagent may be active stood in the way. The parent session is still not
  distinguished from the operator: that the operator decides stays an instruction.
- **No patch for the plan.** Three reasons:
  - The need is gone. A settled types file replaces the plan's sketch
    ([ADR-0169](ADR-0169-a-settled-types-file-replaces-the-plans-sketch-of-it.md)), and briefs and reviewers are told so.
  - An edit costs. Accepted reviews are sealed to the bytes of the plan
    ([ADR-0091](ADR-0091-a-fresh-wave-gate-carries-unchanged-tasks-accepted-reviews.md)), so any edit reviews every Task of
    the Wave again.
  - After population the engine works from the TaskGraph, and that has audited operations of its own
    ([ADR-0081](ADR-0081-the-active-wave-plan-is-edited-by-audited-operations.md)). A patch of the file would not change it.

## Consequences
- The operator reads a diff, and the digest shows that this diff was applied.
- A patch made against other bytes is refused, where `patch` would search for a place that fits. Make it from the files as
  they are.
- Editing the files first and running the helper without `--apply` still works, for someone who edits outside the harness.
- After a crash three things end the drift: the same command, restoring the frozen bytes, or the command without `--apply`,
  which records the files as they are. After a crash between two files that is half a patch, and the revision carries no
  digest of it.
- Some patches `diff` can make are refused: one without context lines (`-U0`) unless it covers the whole file, one whose
  context is uneven for another reason (`git diff -W`), and one whose place is not certain because the text around it
  repeats. The last needs more context lines.
- An engine from before this decision cannot read a TaskGraph that holds a `patchSha256`.
- Plan text about behaviour that a revision made wrong still binds, and has no audited edit.
