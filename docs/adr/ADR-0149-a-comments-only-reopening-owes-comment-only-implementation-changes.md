# ADR-0149: A comments-only reopening owes comment-only implementation changes

## Status
Accepted (2026-12-13). Amends [ADR-0093](ADR-0093-a-reopen-names-what-the-finding-needs.md): `reopen-task --needs`
gains a third scope, `comments`, and a Task already reopened for a full re-implementation can be re-scoped to it.

Amended by [ADR-0151](ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md) (2026-12-13): `rescope-reopening --needs` also takes `refactor`, which reads no Review Basis and is refused `--runs-root`; its audit records the needs it re-scoped to, and the State File proves a scope only by a re-scope that recorded that scope's needs.

Amended by [ADR-0159](ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md) (2026-12-21): `rescope-reopening` also narrows a Task whose reopening granted a scope that ended by escalation, once the escalation is remediated, and refuses `reopening-scoped` only when no escalation accounts for the end of a granted scope. The State File accepts a re-scope of a scoped reopening, and a second re-scope of one reopening, as long as the Task's re-grants do not outnumber its escalations.

## Context
A Wave Gate advisory about a comment in an implementation file (a comment-analyzer Finding: a stale or wrong header
or doc comment) is closed by recording it `fixed` and reopening the Task (ADR-0093). Neither scope fits:

- `--needs implementation` owes the I6 red-then-green order. A comment edit changes no behaviour, so no honest
  implementer can produce a red run before it. The attempt fails `red-then-green-unproven`
  (`implementation-write-missing` when it refuses to fake a red), or it is pushed to assert comment text in a test.
- `--needs tests` refuses any change to an implementation file (`implementation-files-changed`), and the comment is
  in one.

In lookout.nvim Wave 4, Task T61 was reopened with `--needs implementation` for advisory T61:comment-analyzer-1 (the
header of lookout's Lua review module misdescribed the module). Its first attempt settled `retry-required:
red-then-green-unproven`. The red-then-green guard (ADR-0124) refused the header edit, and its retry could do no
better. The engine already decides when a change is comment-only, for the Wave Gate's roster narrowing (ADR-0094), but
it read only TypeScript, JavaScript and Java comments, and T61 is Lua.

A comment-only Proof must compare against the bytes the Finding was raised against. The State File holds only
digests of them, and the Task's files are usually uncommitted while its Wave is open, so Git does not hold them
either. The Review Basis does: the accepted review's Review Packets freeze the exact bytes the reviewers read
(ADR-0094), and the next Wave Gate narrows its roster against the same Review Basis.

## Options Considered
1. **A `comments` scope measured from the Review Basis, by the ADR-0094 classifier (chosen).**
   - Pros: one classifier decides both the Proof and the roster narrowing, against the same before-bytes. The Proof
     owes no I6 order, and a non-comment change fails by name.
   - Cons: the reopening reads the basis run's Run Directory, so the operator names `--runs-root`. A Task with no
     Review Basis cannot be reopened for comments.
2. **Waive I6 on the reopened Task (an attest-like policy rewrite).**
   - Cons: nothing would refuse a behaviour change hidden beside the comment edit.
3. **Capture the bytes into the State File at the reopening.**
   - Cons: protected state would carry source bytes. It cannot help a Task already reopened, whose reopening bytes
     were never captured.

## Decision
- **One classifier.** `fingerprintChangeClass` (`core/reviewed-file.ts`) classes a file's change from two
  `CommentFingerprint`s: the bytes' digest and, for a source a comment lexer reads, the digest of its comment-stripped
  form. The Wave Gate's `classifyReviewChange` goes through it, so a fingerprint judgement and a byte judgement
  agree. The file-level rules (`reviewedFileClass`, the fingerprint and its per-file change class) move from
  `core/review-change.ts` into the leaf `core/reviewed-file.ts`, so the State File root, which now stores
  fingerprints, reaches them without importing the roster code. `commentStrippedSourceOf` picks the lexer by path. `luaCommentStrippedSource` reads `--` line comments,
  `--[[ ]]` and `--[==[ ]==]` long comments, short strings with escapes and long strings. It is conservative like the
  C-family lexer: an unterminated string or long bracket, a lone carriage return, the `\z` escape across a line
  break, a backslash outside a string, or `[=` that opens no long bracket each mean no stripped form, so the file
  counts as code. A first line that starts with `#`, which Lua skips, is kept as it is written (loom#338).
- **`reopen-task --needs comments --runs-root <dir>`.** Under the State File lock, the shell reads each named
  Task's Review Basis packet from the basis run (`observeCommentScope`, through `basisFrozenFiles`, which proves the
  packet is the basis's). It reads the worktree bytes of each frozen file without following a link and fingerprints
  both sides. `--runs-root` is required with `--needs comments` and refused with any other scope. The pure `reopenImplementedTasks` scopes the Task with a
  `CommentsOnlyScope`, `{needs: "comments", implementationFiles: [{path, before}], testFiles, reopening}`. The
  split is the frozen Test-File Classification, and `before` is the basis fingerprint. The audit records
  `needs: "comments"`.
- **Refusals.** After the ordinary reopening preconditions, `commentsOnlyTargetScope` decides in this order. The
  first group reads nothing the shell observed: a Distill Task (`comments-only-distill-task`), an Acceptance Contract
  writer (`comments-only-contract-task`), an unclassified TaskGraph (`comments-only-unclassified`), a `file_list`
  with no implementation file (`comments-only-no-implementation-files`), and a regression waiver with no test file
  to run (`comments-only-no-test-files`). Then the basis: none (`comments-only-no-review-basis`), unreadable
  (`comments-only-basis-unreadable`), or not the Task's basis any more (`comments-only-basis-moved`). Then the
  bytes: an implementation file the basis froze no bytes of (`comments-only-file-unreviewed`), and one whose
  worktree bytes already differ from the basis beyond comments (`comments-only-code-changed`, naming the files).
  The last refusal keeps a code change made before the scope from passing as the attempt's comment fix.
- **Proof.** `task-completed`, the tests-only pass proof of the policy (`regression-test-pass`, or under a regression
  waiver `test-files-pass` over the scope's test files, ADR-0106), and `implementation-changes-comment-only`. No
  `new-tests`, no `red-then-green`. At settlement the shell fingerprints each scope implementation file. Any file
  whose change since the basis is code fails as `implementation-changes-beyond-comments`, naming the files. A
  comment change and a documentation-file change pass. Test files may change. The guard admits implementation
  writes, since the Proof owes no I6.
- **Lifecycle.** As ADR-0093's scope: a retry or an infrastructure block keeps it, `implemented` drops it and keeps
  the settled Proof as the record, and `escalation-required` drops it and derives the default Proof. Reconcile
  settles it only by its attempt. `attest` refuses it, and `rescope-task` refuses it
  (`comments-only-rescoped`): its file list is the one the basis froze. The scope carries no `reopen_baseline`:
  every attempt, a retry included, is measured from the basis fingerprints the scope stores. The dispatch appendix
  ("Comments-only reopening (BINDING, ADR-0149)") lists each implementation file with the edit it allows (comments
  only, any text for a documentation file, or none for a file no lexer reads), names the failure, and says a prior
  failure kind such as `red-then-green-unproven` is not this attempt's to satisfy.
- **Recovery: `helper orchestration rescope-reopening --wave <N> --task <id> --needs comments --runs-root <dir>
  --reason "<why>"`.** It re-scopes the pending reopening of a Task already reopened for a full re-implementation:
  the last Task Reopening of the active Wave that named it. The Task must still be pending under that reopening,
  with its first dispatch owed or a retry owed, and hold no scope. The precondition is `reopenableWave` (no live
  gate, no reservation, no active attempt) and subagent quiescence. The worktree must not differ from the basis
  beyond comments. The Task keeps its attempt history, failure and owed retry. Its Proof becomes the pending
  comments Proof, and `reopening_rescope_history` records the operator's reason. A repeat with the same reason is
  idempotent and writes nothing. A rescope is not a reopening, so it does not join `task_reopening_history`. The
  State File proves a comments scope by the audit it names (`needs: "comments"`) or by a rescope of that audit for
  that Task, and refuses a rescope entry that names a Task its reopening did not, a scoped reopening, or the same
  reopening and Task twice. Its own refusals, beside the comments-only ones above: `wrong-wave`,
  `wave-completed`, `unknown-task`, `foreign-task`, `not-pending`, `attesting`, `already-scoped`,
  `not-reopened`, `reopening-scoped` and `lineage-not-dispatchable` (an escalated Task is remediated, not
  re-scoped).
- **Narrowing.** Unchanged in rule: comment- and doc-only changes issue `comment-analyzer` and the owners of the
  prior Findings. Lua is now read, so a Lua comment fix narrows too.

## Consequences
**Positive:**
- A comment Finding costs one dispatch and no cosmetic test. The Proof and the re-review judge the same bytes by the
  same classifier.
- T61 recovers with one command and keeps its history: `rescope-reopening --wave 4 --task T61 --needs comments
  --runs-root .claude/reviews/wave-gate-runs --reason "T61:comment-analyzer-1: header comment fix only"`.
- Retro facts count comments-only reopenings apart (`commentsOnlyReopenings`), a rescope counting as one.

**Negative:**
- The operator names the runs root. A Task with no Review Basis, a basis run that was deleted, or a file the lexers
  do not read cannot be scoped to comments, and needs `--needs implementation`.
- One more scope, obligation, failure and history to parse, render and keep consistent.
