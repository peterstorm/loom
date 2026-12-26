# ADR-0189: A scoped reopening widens without spending an attempt

## Status
Accepted (2026-12-26). Closes loom#395. Amends
[ADR-0159](ADR-0159-a-reopen-scope-ended-by-escalation-can-be-restored.md): a granted scope can also end by the
operator's widening, and the pairing rule counts no escalation for one that did. Amends
[ADR-0093](ADR-0093-a-reopen-names-what-the-finding-needs.md),
[ADR-0149](ADR-0149-a-comments-only-reopening-owes-comment-only-implementation-changes.md) and
[ADR-0151](ADR-0151-a-refactor-reopening-owes-a-green-baseline-not-a-red.md): a scope no longer lasts until its
lineage settles when its work shows that it was too narrow.

## Context
A reopen scope says what the Finding needs: tests only, comments only, or a refactor. Sometimes the scoped work
itself shows that this was wrong. A Task was reopened with `--needs tests` to add a regression test, and the new test
exposed a real bug. The attempt may not touch the implementation file, so it could only fail. `rescope-reopening` only
narrowed. The way to the fix was a second attempt that could not succeed either, an escalation, a `remediate`, and
then the full re-implementation: two attempts and an escalation for a fact the first attempt had already shown.

Two related complaints of loom#395 are answered already. A support file under a frozen test support root is no
implementation file, so a tests-only attempt may change it (ADR-0152). A behaviour-preserving change has a scope of
its own (ADR-0151).

## Options Considered
1. **`rescope-reopening --needs implementation` ends the scope in place (chosen).**
   - Pros: one operation and one audit log for every change of a pending reopening's scope; the attempts, the failure
     and the owed retry stay; the State File can check it with the rule it has.
   - Cons: the operation now does two opposite things, so its result and messages name which.
2. **A `--widen` flag.** Rejected: `--needs` already names what the Finding needs, here and on `reopen-task`. A second
   flag would allow `--needs comments --widen`, which means nothing.
3. **Let the agent widen its own attempt.** Rejected: the scope is what the operator allowed. An agent that could lift
   it would not be bound by it.
4. **Carry the scoped attempt's failing run over as the next attempt's red.** Rejected: I6 is judged on one attempt's
   ledger, over bytes that attempt began with (ADR-0127). Running the failing test once more costs one command and
   proves the red over the bytes the fix starts from.

## Decision
- **The operation.** `helper orchestration rescope-reopening --wave N --task T --needs implementation --reason <why>`
  widens a pending Task whose reopen scope is in force, whatever the scope. It takes no `--runs-root`. The scope and
  its reopen baseline are dropped and the Task gets the pending Proof its policy, era and files derive, by the function
  settlement uses when an escalation ends a scope (`withoutReopenScope`, `core/reopen-scope-end.ts`). The attempt
  history, the failure and the owed retry stay, and no receipt is written, so widening spends no attempt. A lineage
  that already spent attempt 1 has its retry left, now a full one.
- **Refusals.** Those of every re-scope (quiescence, a live Wave Gate, the wrong Wave, a Task that is not pending, an
  attesting one, a lineage that derives no dispatch), and `not-scoped` for a Task that carries no scope: its next
  attempt is a full implementation already. A repeat with the same reason writes nothing while the widening is the
  reopening's latest re-scope and the Task is still pending with no scope.
- **The audit.** One `pending-reopening-rescoped` entry with `needs: "implementation"` in
  `reopening_rescope_history`. `task_reopening_history` keeps the needs the reopening recorded.
- **The pairing rule** (`scopeStepsOf`, `unpairedScopeGrant`). A reopening's steps are its own recorded needs, then
  each re-scope. A narrowing grants a scope; a widening ends the grant directly before it. Only a grant that another
  grant directly replaced needs an escalation of its own. After a widening the standing is `full`, so the Task can be
  narrowed again with no escalation between, for example from tests only to a refactor.
- **The State File** refuses a widening with no grant directly before it, a Task or a settled Proof under a scope that
  a widening ended, and a scope that is not the last one its reopening granted.
- **The red.** A test the scoped attempt left failing stays in the tree (or in the attempt's worktree, which the retry
  continues, ADR-0167). The retry runs it before its first implementation write, and that is its red. When the scoped
  attempt changed implementation files against its scope, a test of that change starts green. The I6 repair cannot
  help: it returns files to the Task's first baseline, not to the reopening's. So the operation names the files its
  last judged attempt left changed and says what a red then takes: a test that fails against the changed code, or,
  where attempts share the main tree, undoing the change before the dispatch. When the last attempt was not judged under
  the scope, it says that such a change is not on record (`WideningStart`).
- **Who is told.** A judged retry under a scope is reported with the exact widening command, by the settlement report
  both harnesses print (`wideningNote`). The dispatch of each scope tells the implementer to stop and say so when the
  Finding needs more, and a tests-only one to leave the failing test in place. A comments-only attempt that changes
  nothing settles, so its dispatch asks for a `bug` Problem Report instead, which the settlement prints and the operator
  answers before the Wave Gate. `reopen-task` repeated with
  `--needs implementation` on a scoped Task names the operation.
- **Retro facts** count widenings apart (`widenedReopenings`), per Task and per Wave.

## Consequences
- A tests-only reopening that finds a real bug costs one attempt, not two and an escalation.
- The widened retry is the lineage's second attempt. If it fails, the Task escalates, and there is no scope to restore.
- An operator can widen before the scoped attempt ever ran. That is a corrected reopening, and is recorded as one.
- The engine does not judge whether the attempt really showed the need. The reason is the operator's, on record.
- A State File that holds a widening is refused by an engine from before this decision. A TaskGraph runs on its pinned
  engine (ADR-0115), so this matters only when a run is moved to an older engine.
