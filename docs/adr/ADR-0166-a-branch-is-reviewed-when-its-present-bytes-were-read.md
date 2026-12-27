# ADR-0166: A branch is reviewed when its present bytes were read

## Status
Accepted (2026-12-22). First part of loom#425.

## Context
`/review-and-fix` reviews a branch, fixes what the review found and pushes. Nobody reviews the fix. The repair checks and
the Change Gate run over it, but neither reads it. The review fixes of loom#421 introduced a defect that loom#423 had to
repair. Whether a second round was needed, and whether a round was the first, rested on the agent's word.

## Options Considered
1. **Run the full review again after every fix.** Reads everything a second time, reports new advisories on old code, and
   so invites another round of fixes. ADR-0157 measured that loop and found it does not end by itself.
2. **Use the successor review.** It assesses every earlier Finding with the full roster over an operator-named scope. It
   answers "what became of the Findings", not "is the new code right", and costs as much as the first review.
3. **Tell the agent to review its fix.** What a skill can say and an agent can skip.
4. **A small review of the fix alone, owed by a computed answer.** Chosen.

## Decision
- **Reviewed is a fact about bytes.** Every completed Standalone Review records the head it read, the sha256 of each file
  in its scope, the file of each surviving critical and the reviews it answers. `helper branch-review` compares the records with the
  branch as it stands. It is reviewed when the latest `all`, `code` or `fix` review of each changed file
  read its present bytes and no critical is unanswered. A fix nobody read shows as an unread file, whoever made it.
- **The Fix Review is a review kind, not a new program.** Kind `fix` starts from the reviews it answers. Its base is the
  head they read, so the scope, the frozen diff and the read obligation follow from what exists. It runs
  `code-reviewer` and `silent-failure-hunter`, and its lens asks for criticals only.
- **A critical is answered in its file.** Naming a review does not answer it: the Fix Review must have had the critical's
  file in view. So each critical's file joins the scope, changed or not. Counting criticals per review would let a fix of
  one file clear a critical in another that nobody touched or read again.
- **Only the latest reading counts.** A revert brings back bytes an earlier review read, and that review may be the one
  that called for the repair. So an undone repair is unread, in whichever file it was made.
- **Rewriting history repairs nothing.** A critical whose review's head was amended away stands while the branch holds the
  file as that review read it. The ledger numbers its records, because without a common history nothing else tells which
  review came later.
- **It may not vouch for what nobody read.** `start` refuses when the branch had already changed one of the changed files
  before the reviewed head and no recorded review read it there.
- **The answer asks only for reviews that can start.** *(Added 2026-12-25, loom#492.)* A review over the read-coverage
  budget (ADR-0022) is refused at start, and so is a Fix Review that would rest on a change nobody read. So
  `branch-review` runs a Fix Review's own preflight and measures the files as `start` does, sharing its code: a second
  copy of those rules would drift. A fix that cannot be read alone is read by a full review, and a change over the
  budget by several full reviews of the owed files. Splitting a Fix Review itself was
  rejected: it needs a second input shape, and a change that large deserves more than two reviewers. A file no review can
  read is named, never waved through: accepting a recorded file unread would loosen a required check, which is the
  operator's to decide.
- **What cannot be placed is not reviewed.** Without a merge base with the main branch the answer is undecided. A review
  at the branch point may belong to another branch, so it counts only while the change holds bytes it read.
- **Records live outside the worktree**, keyed by the repository's common Git directory. A worktree is removed after its
  merge, and its reviews with it.
- **A failed record does not fail the review.** The result is already published. The failure goes to stderr, and `resume`
  on the finished run records it. An unreadable record makes the answer undecided, never reviewed.
- **The engine checks the round number.** A disposition that declares the first round is refused when an earlier one on
  this branch is recorded and can still be named.

## Consequences
- Every Fix Round costs one more run of two reviewers, plus a panel when they find a critical.
- A review completed before this decision left no record, so its branch reads as unreviewed. `resume` on that finished
  run records it.
- Wave Gate reviews leave no record: a branch built by `/loom` reads as unreviewed.
- A review of uncommitted work is placed at the commit it was made on. At the branch point that commit is shared with every
  branch cut there, so a disposition over such a review does not count as an earlier round.
- A Fix Review accepts a later change up to the read-coverage budget, and only two reviewers read it. A review refuses symlinks, so a branch
  that changes one never reads as reviewed.
- The skill asks the question; CI and merging do not. The records are files their author could forge. This stops a
  review from being forgotten, not an agent set on evading it.
- Which criticals the previous fixes caused, and deferring advisories in later rounds, are the second part of loom#425:
  [ADR-0173](ADR-0173-a-later-fix-round-keeps-its-change-small.md).
