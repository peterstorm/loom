# ADR-0158: The I6 repair returns a file only to bytes its proof baseline records

## Status
Accepted (2026-12-21). Amends [ADR-0127](ADR-0127-a-test-run-is-evidence-only-for-the-bytes-it-ran-over.md): the
I6 repair's restore returns an implementation file to its proof-baseline bytes, never to whatever the start commit
holds, and leaves alone a file no commit holds at those bytes.

## Context
A retry after an I6 failure (`red-then-green-unproven`) owes the red-then-green order afresh. Its brief tells the
agent to return its implementation files to the state before the Task's implementation with one Bash call, run its
tests red, and then implement. The call walked every implementation file the Task alone lists and asked the Task's
`start_sha` for it (`git cat-file -e`): it restored with `git restore` each file the start commit held, and deleted
with `rm -f` every file the start commit did not hold (`baselineRestoreCommand`, then in `core/implementation-brief.ts`).

`start_sha` is the commit `HEAD` named when the Task first registered. Earlier Waves' work is often not committed
yet when a later Wave runs, so `start_sha` can predate bytes the Task found in the worktree. The Task's proof
baseline (`artifact_baseline`), captured at the same first registration, records those bytes. In incidents T53 and
T64 a Task's implementation file was written by an earlier Wave and left uncommitted:

- The proof baseline recorded the file present, with the earlier Wave's bytes.
- `start_sha` did not hold it.
- The repair ran `rm -f` on it, as on every file the start commit did not hold, and the earlier Wave's work was lost.

A file `start_sha` holds at other bytes than the proof baseline records had the same flaw with `git restore`: the
restore rewound it past the earlier Wave's uncommitted change.

ADR-0127 binds the I6 red to a run that shows each implementation file at its attempt-baseline or proof-baseline
bytes, and says the proof baseline is the state the repair restores. The repair did not hold to that.

## Options Considered
1. **Decide each file from its proof-baseline entry compared with the start commit's snapshot (chosen).**
   - Pros: the repair returns a file only to the bytes its I6 red is bound to. It decides from recorded facts, so
     the decision is a pure function and the command it prints decides nothing. The brief can name every file it
     leaves alone and say why.
   - Cons: the shell has to hash the start commit's tree under the proof baseline's scheme before rendering the
     brief. A file the repair cannot return to its baseline needs a red shown another way.
2. **Commit, or stash, earlier Waves' work before a Task registers.**
   - Pros: `start_sha` would hold every byte the Task found.
   - Cons: the engine never commits or stashes on the operator's behalf, and parallel siblings share the worktree
     (the brief forbids `git stash`, `git checkout`, `git restore` and `git clean` for that reason).
3. **Restore from the proof baseline's bytes directly, by writing them back.**
   - Pros: works for any file, committed or not.
   - Cons: the proof baseline records digests, not bytes. Keeping the bytes means a content store the engine does
     not have.
4. **Make the decision inside the shell command (compare hashes in Bash).**
   - Pros: decides on the bytes at the moment the command runs.
   - Cons: puts the decision in an untyped shell script the agent runs, and the brief could not name the files it
     leaves alone before the agent runs it.

## Decision
- **The plan is pure** (`restorePlan`, `core/i6-restore-scope.ts`). It splits the Task's implementation files
  into four parts, each file in exactly one:
  - `shared`: a file another authored Task also lists, as before. The Wave's Distill Task is not a co-owner.
  - `deleted`: a file the proof baseline records `missing`. That is its pre-implementation state, so deleting it
    returns it there, whatever the start commit holds.
  - `fromCommit.files`: a file the proof baseline records present whose start-commit snapshot equals that record
    (`snapshotEquals`, digest and kind, so a link never stands for a file).
  - `kept`: every other file, with a reason (`KeptReason`): the commit lacks it (`absent-at-source`), holds other
    bytes (`differs-at-source`), was read without an entry for it (`source-unrecorded`), or could not be read
    (`source-unread`), or the proof baseline does not record it (`proof-unrecorded`) or cannot be read
    (`proof-malformed`).

  `ownFileRepair` decides one file. A file is deleted only when its proof baseline records it missing, so a file
  recorded present is never deleted. `RestorePlan` is branded: `restorePlan` is its only producer, so no other code
  can put a file in two lists or name a commit it did not read.
- **The seam.** The shell (`readRestoreSource`, `orchestration/implementation-brief.ts`) reads the start commit's
  snapshot of the Task's `file_list` with `captureDeclaredArtifactBaselineAtRevision`, the hashing scheme
  `artifact_baseline` is captured with. It reads only when the brief renders the repair: `restoreSourceFor`
  (`core/implementation-brief.ts`) takes the read as a thunk and forces it only for a retry that inherits I6 failures;
  every other brief carries `not-needed`, which the plan treats as an unread commit. A Task with no `start_sha` resolves `HEAD` to a commit id once, and the
  command names that id, so the commit the plan was decided against is the commit the call restores from. A read
  that fails yields `unread` with its reason, and no file is restored from a commit. A snapshot read at another
  revision than the Task's start commit is treated as unread.
- **The command** (`baselineRestoreCommand`, beside the plan in `core/i6-restore-scope.ts`) takes the plan's steps as
  an ADT, `RestoreSteps`. It restores
  `fromCommit.files` with `git restore --source <commit>` and deletes `deleted` with `rm -f`; the git part is left
  out when nothing is restored. It still names no literal write target, so the call mints no `FileWrite`, and it
  checks the commit before it changes anything.
- **The brief** makes one call, `restoreInstructions` (`core/i6-restore-scope.ts`), which plans the repair and returns
  its step 1 and the paragraphs on shared and kept files, so the plan, its command and its prose change in one module.
  It names each file the restore leaves alone and why. It tells the agent never to restore, delete or
  rewrite one wholesale, and to add a test that fails against its current bytes before its first write to one, as
  it already says for a shared file. When nothing is restored or deleted, step 1 says there is nothing to run.

## Consequences
- An earlier Wave's uncommitted file is never deleted or rewound by the repair: the T53 and T64 loss cannot recur.
- Every file the repair touches ends at bytes the proof baseline records, so a red run right after the repair is
  one ADR-0127 binds.
- A Task whose files no commit holds at their baseline bytes gets no restore. Its agent shows red with a new test
  against the current bytes, which costs one more test.
- Brief rendering reads git once per retry brief after an I6 failure and never for any other brief
  (`restoreSourceFor`). The read fails soft: an unreadable commit only moves files to `kept`.
- A directory artifact restored from the commit keeps any untracked file under it that the commit does not hold.
  The proof baseline's snapshot of a directory is what `git restore` returns, but a file added under it since is
  not removed. This was true before and is not changed here.
