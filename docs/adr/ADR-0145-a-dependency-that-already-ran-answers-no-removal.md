# ADR-0145: A dependency that already ran answers no removal

## Status
Accepted (2026-12-10). Closes loom#373. Amends
[ADR-0143](ADR-0143-a-removal-travels-with-the-files-that-reference-it.md): in a Removal's scope, a dependency's
`file_list` counts only while that dependency is pending.

## Context
ADR-0143 builds a Removal's scope from three parts (`judgedRemovals` in `core/removals.ts`):

- the holder's `file_list`;
- the `file_list` of every Task the holder depends on, directly or transitively;
- every Declared Deletion of a Task in the holder's Wave or an earlier one.

At Decompose Admission every Task is pending, so the dependency arm is sound: a dependency runs before the holder
and can still change the file that references the removal. A plan edit is judged by the same rule over the stored
graph. That covers `rescope-task --delete-file`, `withdraw-task`, and `add-task`, which shares their shell. By then
some dependencies have run. An implemented Task, or a completed Task of a sealed Wave, will never change its files
again, so it cannot answer a removal that was declared after it ran.

The field case is reclaw-enterprise phase 1a, Wave 6, which moves the engine out of `src/`:

- The move Tasks declared 49 `src/` deletions through `rescope-task`.
- Each move Task depends on T32 (pending). T32 depends on T19 (implemented), which depends on every Wave 4 Task.
- Wave 4's T15 (completed) lists `README.md` and `CONTEXT.md`.

So 12 documentation references to the deleted paths were judged in scope, and the edits were admitted. Nothing that
would run in Wave 6 owned those files; their next owners were in Wave 17. The operator found them with grep and added
a repair Task by hand.

## Options Considered
1. **Stop the dependency walk at a Task that ran.**
   - Pros: one change to the walk.
   - Cons: a pending Task deeper in the closure still runs before the holder and can still change its files.
     Cutting the walk would refuse references that are answered.
2. **A flag on the rule: "stored" rosters judge dependencies by status, decompose rosters do not.**
   - Pros: decompose is visibly unchanged.
   - Cons: two scope definitions behind one name. A decompose roster is all pending anyway, so the flag would
     only restate that.
3. **Each Task carries its progress, and only a pending dependency answers (chosen).** One scope definition, fed by
   every roster: decompose rosters are all pending, and a stored roster takes each Task's progress from its status.

## Decision
- **`RemovalTaskView` carries `progress: TaskProgress`**, the closed union `"pending" | "ran"`. The core never sees a
  raw status string.
- **The stored roster derives progress from `TaskStatus`** (`progressOf` in `core/plan-edit-removals.ts`, an
  exhaustive match, so a new status must be classified before the engine compiles):
  - `pending` → `pending`. This covers a Task that is waiting, one whose attempt is in flight, and one that failed an
    attempt and is owed a retry, or a remediation after escalation, since an escalated Task stays `pending` with a
    failed Proof. Each of these still has a run ahead that can change its files.
  - `implemented`, `completed`, `failed` → `ran`. Its bytes are final. A reopening (`reopen-task`,
    `reopen-completed-wave`) makes it `pending` again, and from then on it answers.
- **The Decompose Admission roster is all `pending`** (`removalView` in `core/decompose-admission.ts`). No Task of a
  decomposition has run, so admission behaves exactly as before.
- **Only the dependency arm changes.** In a Removal's scope:
  - The holder's own `file_list` always answers.
  - A dependency's `file_list` answers only while that dependency is `pending`.
  - The walk still passes through a dependency that ran, so a pending Task beyond it still answers.
  - The Declared Deletion arm is unchanged: a Task that deleted a file did delete it, whether or not it has run, so
    a deletion of the holder's Wave or an earlier one still answers by Wave.
  - Symbols, literals and files are still judged by one scope definition.
- **The refusal names the pending dependency as the remedy.** A deleted file's refusal now reads "in no file_list of
  T24 or a pending Task it depends on" and "(or to a pending Task T24 depends on)". A named removal's refusal keeps
  its ADR-0133 text: `removed_symbols` is not stored, so a named removal is judged only at admission, where every
  dependency is pending.
- **An edit still refuses only what it introduces.** No plan edit changes a kept Task's status: `rescope-task`
  re-scopes only a pending Task, `withdraw-task` withdraws only a Task never dispatched, and `add-task` adds a pending
  one. So the graphs before and after an edit read every kept Task's progress alike. Suppose a dependency ran after
  the graph was admitted, and that left a stored deletion's reference out of scope. That gap is already in the graph
  before the edit, so it is not the edit's, and an unrelated edit is never blocked by it. A new deletion whose
  reference only a dependency that ran holds is new to its Task, so it is judged and refused.

## Consequences
- The Wave 6 shape is refused at `rescope-task --delete-file`. The refusal names T24, src/core/agent-failure.ts
  and `README.md`. The operator adds the README to T24 or to a pending dependency, or declares it deleted, instead of
  finding it by grep after the edit.
- Some stored graphs now leave a reference out of scope that the rule used to call answered. The rule never applies
  retroactively, so such a graph still loads and still takes unrelated edits.
- A pending dependency whose attempt is already in flight still answers. Its run can still change its files, but the
  brief it was given predates the removal. The completion suite at the Wave Gate remains the backstop for that
  window, as it is for removals that are not declared.
