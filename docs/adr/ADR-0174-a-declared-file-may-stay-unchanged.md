# ADR-0174: A declared file may stay unchanged

## Status
Accepted (2026-12-24). Closes loom#366. Amends the Task field set of
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), now seventeen fields, and
adds a third reason an unchanged declared artifact is satisfied to those of
[ADR-0104](ADR-0104-a-contract-writer-may-hold-frozen-bytes.md) and
[ADR-0137](ADR-0137-a-coupled-file-set-owes-one-change-not-one-per-member.md).

## Context
`file_list` says where a Task may write. Its Proof read every path of it as one that must change. Two recorded attempts of
one run did all their work and still failed:

- One declared `bun.lock`, which was rightly unchanged. ADR-0137 has since excused a lockfile whose manifest changed.
- One declared a sibling test file. Only comments in the module had changed, so the test needed nothing. After
  `rescope-task --remove-file` the retry still owed a fresh red-then-green, and its agent invented a change of behaviour
  to get a red test.

Decompose lists such files on purpose: the test that pins a file travels with it, whether or not the change will need it.

## Options Considered
1. **Owe a change to no declared file.** Then an attempt that forgot a file settles as done.
2. **Excuse test files only.** The rule would guess what decompose knows, and a lockfile or a document is as often right
   already.
3. **Leave the file out of the obligations.** The same obligation carries the check against the Acceptance Contracts, so a
   file that did change would no longer be judged. The brief and the review would not see the difference either.
4. **Let a retry skip red-then-green when the last attempt failed only on this.** The engine would carry evidence from one
   attempt into the next, which red-then-green is judged against on purpose. The repository already has a way to settle
   finished work without a new implementation: attestation.
5. **The Task declares which files may stay unchanged, and a failure names the way on.** Chosen.

## Decision
- **Every decompose Task answers `may_change_files`**: the `file_list` paths it may write but owes no change to, `[]` for
  none. A Declared Deletion is refused in it, because a deletion is a change. So is a list that names every file: a Task
  none of whose files must change could settle having done nothing. The parses are in `core/may-change-files.ts`; they and
  those of `deleted_files` share one rule, `core/file-list-subset.ts`.
- **The stored Task carries the field when it is not empty.** Absent is none, as on every graph stored before.
- **The Proof keeps the file's obligation and marks it** (`mayStayUnchanged`). Changed, the file is judged like any other.
  Unchanged, it is satisfied with the basis `may-stay-unchanged`. The mark must be the same on the obligation, on its
  result and in the Task's declaration, or the State File does not load, so no stored result can excuse a file that owes a
  change.
- **Only a full implementation reads it.** A Test-File Task, a scoped reopening, an attestation and a Distill Task have
  rules of their own for the files they leave alone.
- **`rescope-task --may-change-file <path>`** marks a file of a pending Task. Removing the file, or declaring it deleted,
  drops the mark. To take back a mark alone, remove the file and add it again.
- **A failure that is only about unchanged files names what to do.** When the attempt changed another file it owed, both
  harnesses print the `rescope-task` command with those files, and then how the work is settled. Where attempts share the
  main tree that is `attest`: a run of the tests over the work as it stands. An isolated attempt's work is in its own
  worktree (ADR-0167), so there the Task is dispatched again and its retry continues that work. An escalated Task is
  remediated first.
- **The brief marks each such file** and says never to change it only to have changed it.

## Consequences
- A decompose reply without the field is refused, as for every other one. Graphs already populated load as they are.
- A file marked by mistake hides a forgotten change from the Proof. The review still sees that the file did not change.
- A retry of an isolated attempt that owes red-then-green shows it again. Only a shared tree avoids that.
- An older engine refuses a graph that holds the field or the mark. A run stays on the engine it started with (ADR-0115).
