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
  in its scope, its surviving criticals and the reviews it answers. `helper branch-review` compares the records with the
  branch as it stands. It is reviewed when each changed file's present bytes were read by an `all`, `code` or `fix`
  review and no critical is unanswered. A fix nobody read shows as an unread file, whoever made it.
- **The Fix Review is a review kind, not a new program.** Kind `fix` starts from the reviews it answers. Its base is the
  head they read, so the scope, the frozen diff and the read obligation follow from what exists. It runs
  `code-reviewer` and `silent-failure-hunter`, and its lens asks for criticals only.
- **It may not vouch for what nobody read.** `start` refuses when the branch had already changed a file in the scope
  before the reviewed head and no named review read it there.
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
- A review of uncommitted work has no commit of its own to place it by. It counts only while the change still holds bytes
  it read, and a disposition over it does not count as an earlier round.
- The skill asks the question; CI and merging do not. The records are files their author could forge. This stops a
  review from being forgotten, not an agent set on evading it.
- Which criticals the previous fixes caused, and deferring advisories in later rounds, are the second part of loom#425.
