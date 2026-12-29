# Remediation: every attempt's Git command is judged by its form (loom#590)

Source review: `rf-590a-1`, two criticals, each upheld 3 to 0.

## Root cause

Two premises were stated and not checked.

- The guard took an attesting attempt's own rule to cover this one. That rule protects the files of a scope, and a Git
  command can change the index, `HEAD`, a branch or the stash without naming one.
- The core sorted Git's subcommands by name into readers and writers. Many have forms of both kinds, so the list of
  readers was a claim about names that nothing tested.

## Invariant

Every implementation attempt, whatever its write mode, is refused a Git command unless the guard can tell that this form
of it leaves the project's index, `HEAD`, branches, stash and files alone. Each subcommand has one judgment, in one map,
and that judgment reads its words.

## Siblings

- All subcommands of Git 2.56 were read against their manual pages. Beside `refs` and `reflog`, these had a writing form
  that was let through: `branch`, `config`, `daemon`, `fetch`, `gc`, `init`, `maintenance`, `notes`, `prune`, `push`,
  `remote`, `repack`, `rerere`, `send-pack`, `stash`, `tag`, `worktree`.
- A form that runs a command of its own is unread: `for-each-repo`, `hook run`, and one option each of `archive`,
  `clone`, `difftool`, `fetch-pack`, `grep` and `ls-remote`.
- A dry run with a word the guard cannot read is unread.
- A script's certain write is refused where the repository could not be observed. The reason belongs to the answer of the
  probe that failed.
- A restore call from the wrong directory is refused with the directory to run it from.

## Evidence

- Red first: 96 failures before any source change, one of them the attesting attempt and the rest forms of subcommands.
- `shared-tree-git-forms.test.ts` runs the allowed forms in a scratch repository and compares its state before and after.
  It fails for a subcommand with an allowed form that is neither run nor listed with a reason.
- A brief is rendered, its restore call is read out of the text, and the guard allows it by the write mode of the same
  TaskGraph, in the shared tree and in a worktree.
- The rule was run again over 25,685 recorded commands: 16 wrong refusals, one more than before.
- The check `project:attempt-git-writes-repair` runs these suites.
