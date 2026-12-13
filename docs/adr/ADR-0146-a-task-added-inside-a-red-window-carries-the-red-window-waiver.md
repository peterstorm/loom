# ADR-0146: A Task added inside a red window carries the red-window waiver

## Status
Accepted (2026-12-13). Amends [ADR-0086](ADR-0086-a-task-joins-the-active-wave-through-a-plan-edit.md): an added
Task's regression requirement follows the red-window rule instead of being always required.

## Context
Population applies one rule to every Task between an Acceptance Contract's Wave and the last Wave that completes one
of its Requirements (its *red window*, [Executable Models](../executable-models-enforcement.md), item 3). A
full-suite run inside the window sees the contract's pending acceptance testcases fail, so a required task-level
regression pass could never succeed. Such a Task therefore carries the engine-only waiver `acceptance-red-window`, and
the Wave Gate's suite, which knows which testcases are pending, is its regression authority. An authored waiver keeps
its own reason.

`add-task` (ADR-0086) wrote every added Task with regression always required. Inside a red window that Task owes a
pass that cannot happen. In a lookout.nvim run, Task T137 was added to Wave 4, which sits inside a red window. Its
first attempt failed with `proof:untrusted-regression-tests-failed`, because 423 pending acceptance testcases owned
by later Waves fail the full suite. Its Wave siblings carry the waiver. Its brief was inconsistent as well: the
contract note told it the Wave Gate's suite judges the pending failures, while its Proof still owed the full-suite
pass.

Fixing `add-task` does not repair a Task already added. T137 was dispatched, so `withdraw-task`, which takes only a
Task never dispatched, cannot remove it to add it again. Editing the protected State File by hand is not a recovery.

## Options Considered
1. **Derive the effective policy wherever a Proof or brief is computed.**
   - Pros: no write. A Task already added is fixed by the same code.
   - Cons: about twenty readers call `taskVerificationPolicy(task)` with the Task alone, and the State File parser
     checks each stored Proof against the stored policy. Every reader would need the graph's contracts and roster,
     and the stored policy would no longer be the policy. That is two sources of truth.
2. **Repair at load, or when the Task is next briefed or registered.**
   - Pros: no operator step.
   - Cons: the parser refuses old shapes and never migrates them (ADR-0098). The brief is rendered read-only before
     the attempt registers, so a repair at registration would come after a brief that lacks the waiver. Either way
     a policy change would hide inside an unrelated transition.
3. **`add-task` applies the rule, and a one-shot, idempotent operation brings earlier Tasks under it (chosen).** This
   follows `adopt-engine-run-tests` and `adopt-engine-revision`: adopting newer engine behaviour on a live graph is an
   explicit operator step.

## Decision
- **One rule.** `redWindowPolicy(policy, inRedWindow)` in `core/acceptance-contract/tasks.ts`, next to
  `redWindowTaskIds`, is the only definition. Population, `add-task` and the adoption call it.
- **`add-task` applies it.** `pendingAuthoredTask` takes the Task's window membership. `add-task` decides it over the
  graph's contracts and the roster with the new Task on it (`redWindowTaskIds`), as population does. Inside a window
  the request's required regression becomes `acceptance-red-window` and the Proof drops `regression-test-pass`.
  `--new-tests` is unaffected. The replay matcher does not compare the policy, because the request authors only its
  new-tests half, so replaying a red-window addition still returns `already-added`.
- **`helper orchestration adopt-red-window-waivers`** (`adoptRedWindowWaivers` in `core/task-addition.ts`, with a
  thin shell). It takes no argument. It applies to a Task only when all of these hold:
  - a `task-added` edit appended it;
  - it is `pending`;
  - it is not armed for attestation;
  - its regression is still required;
  - it sits inside a red window.

  Each such Task gets the waiver and the pending Proof it derives, through the one expectation rule, so a tests-only
  scope keeps its own Proof shape (ADR-0106). Every other field stays, including the attempt history, the failure and
  the retry it is owed. A Task never dispatched becomes exactly the record `add-task` now writes.
- **What it never touches.** Populated Tasks keep what population stamped, an authored waiver included. Settled Tasks
  keep their Proof, which was judged under the policy it was derived from. Attesting Tasks keep their policy, because
  attestation verifies the regression run.
- **Preconditions.** When nothing is owed, the operation is a replay and writes nothing. An owed adoption needs the
  shared Wave-reopening precondition (`reopenableWave`) and subagent quiescence, so no attempt is running against the
  Proof it changes.
- **No audit record.** The adoption is a function of the graph alone: no operator choice, no reason. It writes only
  what `add-task` would now write. The engine-only reason on the Task's policy is its trace, and the failed attempt's
  receipt stays in the attempt history.

## Consequences
**Positive:**
- An added Task's brief and its Proof agree: the contract note says the regression run is waived, the policy line
  reads `waived (acceptance-red-window)`, and the Proof owes no full-suite pass. Its populated siblings get the same.
- A run like the lookout.nvim one recovers with one command: adopt the engine revision, then run
  `adopt-red-window-waivers`. T137's retry is judged under the waiver.

**Negative:**
- The operator has to know to run it. It applies only to graphs that held an added Task under an older engine, and
  the recovery runbook names it.
- A Task re-derived under the waiver gets a pending Proof in place of its failed one. Status then counts it as
  pending, not blocked. The failure stays in its attempt receipt and `failure_reason`.
