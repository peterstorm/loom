# ADR-0188: A Task leaves attestation with the policy it entered with

## Status
Accepted (2026-12-26). Closes loom#396. Amends [ADR-0081](ADR-0081-the-active-wave-plan-is-edited-by-audited-operations.md) and
[ADR-0086](ADR-0086-a-task-joins-the-active-wave-through-a-plan-edit.md): a Task armed for attestation may gain a dependency.

## Context
`helper orchestration attest` arms a Task whose files already carry the finished work: its next attempt runs the
regression and may change nothing (ADR-0085). In a real run a Task was armed, and then four fixes turned out to be
needed before it. `add-task --before` and `add-dependency` refused, "its implementation is already judged". Nothing had
judged it yet. The Task failed its attestation, escalated and was remediated, and it was still armed: the fresh attempt
could not change a byte either, and the edges were still refused.

The only exit was a reopening, which needs an implemented Task. It also left the Task with less to prove. Arming
rewrites the Task's verification policy to one that waives new tests, and the policy it replaced was not kept. A Task
that owed new tests and the red-then-green order left attestation owing neither. ADR-0093 had already refused that
policy rewrite as a way to reopen a Task. More exits without fixing this would have made `attest` a way out of the
order for any Task.

## Options Considered
1. **Leave the mode, and put back the policy it replaced (chosen).** The policy is recorded on the Task when it is armed.
2. **Leave the mode under the attestation's policy.** No new field, but arming and disarming a Task waives its new tests.
3. **Keep the Task armed and judge the attestation after the new dependency.** The dependency may change what the
   attestation would have judged, and an armed Task whose files then need a change has no exit but two failed attempts.
   An operator who still wants the attestation arms the Task again.

## Decision
- **One module** (`core/attestation-mode.ts`) enters and leaves the mode. Entering records the replaced policy as the
  Task's `attestation_replaced_policy`. Leaving puts it back, removes the flag and the record, and derives a fresh pending
  Proof from it. The attempt history and the retry the Task is owed stay. The Task awaits revalidation, so evidence of an
  attesting attempt is not carried into the next one.
- **What ends the mode:** `add-task --before` and `add-dependency` for the Task that gains the edge, `remediate` for an
  escalated armed Task, and, as before, every return to revalidation (`reopen-task`, a Contract Revision,
  `reopen-completed-wave`). Each prints which Task left the mode and
  whether its policy came back, read from the Tasks before and after it.
- **The State File** accepts the record only on a Task in the mode, and only a policy such a Task could carry. A Task that
  an older engine armed has no record; it keeps the attestation's policy when it leaves, because what it replaced is lost, and the
  operator is told that its new tests stay waived.
- **`rescope-task` and `rescope-reopening` still refuse an armed Task.** A file it lacks is another Task's work: add that
  Task before it.

## Consequences
- A fix found after arming is ordered before the armed Task with one command.
- A Finding on a Task that settled by attestation now owes what the Task owed before it was armed, the red-then-green order
  included. `reopen-task --needs tests`, `comments` or `refactor` is the narrower scope where that order has no honest red.
- An attestation that drifted takes one more command: restore the bytes, `remediate`, then `attest` again.
