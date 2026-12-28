# ADR-0210: An attempt that finds a predecessor's work is shown how to prove it

## Status
Accepted (2026-12-28). Part of loom#251. Extends [ADR-0158](ADR-0158-the-i6-repair-returns-a-file-only-to-bytes-its-proof-baseline-records.md):
its repair is no longer only for a retry after an I6 failure.

## Context
I6 (red, then the first implementation write, then green) is judged per attempt. An attempt that starts on finished
files has nothing to turn red: it fails with `implementation-write-missing` or `red-missing`, and a semantic attempt is
spent on work that was right. Two ways into this were still open:

- **A retry after a failure that was not I6**, such as an untrusted regression run. The files hold attempt 1's work,
  and the retry owes the order again.
- **An attempt after an interrupted or blocked one.** The Task keeps its semantic attempt, and the tree keeps what
  the lost agent wrote. So does attempt 1 after `remediate`.

The way out existed (ADR-0158: take the Task's own files back to its proof baseline, show red, write them again), but
the brief printed it only after an I6 failure, one attempt too late.

A comment-only fix is another case, and has its own scope: `reopen-task --needs comments` (ADR-0149).

## Options Considered
1. **Give the attempt the I6 repair before it is spent (chosen).**
   - Pros: the full proof stays owed, by the same rules. No new authority, no new state, nothing for the operator to do.
   - Cons: finished work is written twice. The files are discarded in between.
2. **Status offers `attest` when the files already hold a predecessor's work.**
   - Pros: no work is written twice.
   - Cons: `attest` waives the red and the new tests. It checks that the attempt changed nothing and that the existing
     tests pass over exactly those bytes. It cannot tell finished work from half of it, and nobody has judged these
     bytes before. An interruption would become a way around the proof. The engine would be offering it to a Task that
     can still prove itself.
3. **Let an earlier attempt's red count for the next one.**
   - Pros: nothing is repeated.
   - Cons: ADR-0127 binds a red to one attempt's ledger and bytes. An interrupted attempt has no settled ledger to
     carry over.

## Decision
- **When.** The Task owes I6, an earlier attempt of it began and did not settle it, no I6 failure is inherited, and at
  least one implementation file that only this Task lists no longer holds its proof-baseline bytes
  (`restoreSourceFor`, `changedSinceProofBaseline`). A Task with no earlier attempt reads nothing. `restoreSourceFor`
  returns one union, `I6Repair`: no repair, the repair after an I6 failure, or a predecessor's work.
- **What the brief says.** It names those files and gives two ways to show red. When work is still missing, a new test
  that fails against the files as they are; nothing is discarded. When the work is complete, the ADR-0158 repair, then
  red, then the implementation written back with the file tools, then green. When neither is open, stop and say so.
  When the repair can return none of those files, the brief says why, and offers only the new test or the stop.
- **Not for a Task that was implemented once and returned** (a reopening, a Contract Revision). Its proof baseline
  predates work that was already proven, and rewinding that is no first resort. The Task's receipts decide this.
  `revalidation_required` cannot: a blocked attempt sets it too.
- **One read of the starting bytes.** Registration's attempt baseline and the brief both use
  `captureNextAttemptBaseline`, so they agree also when attempts have worktrees of their own (ADR-0167) and the
  predecessor's files are not in the main tree. When the bytes cannot be read the brief is refused, as registration would be.
- **Both repairs tell the agent to read the files first**, because the call discards them and Loom keeps no copy.
- **`attest` is unchanged and status does not offer it.** The operator can still arm it before an attempt is spent.

## Consequences
- A retry after an untrusted failure, and an attempt after an interruption, can prove finished work in that attempt.
- An agent that stops between the repair and the rewrite leaves the files at their proof baseline. The next attempt
  implements from there.
- The section can appear for a file someone else changed after the Task's proof baseline was taken. The brief says the
  bytes differ, not who wrote them, and tells the agent to read them first.
- Still open in loom#251: a Task whose changed files the repair cannot return (every one is shared or `kept`), and a
  Task that was implemented once, was returned, and needs no change. Neither can show red without a new requirement, so
  `attest` is the way out, and whether status should offer it is the operator's policy to decide.
- Claude Code and Pi render the same brief (`renderTaskImplementationBrief`), so nothing differs between them.
