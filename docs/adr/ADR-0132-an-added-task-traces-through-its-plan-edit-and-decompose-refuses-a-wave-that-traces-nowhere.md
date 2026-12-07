# ADR-0132: An added Task traces through its plan edit, and decompose refuses a Wave that traces nowhere

## Status
Accepted (2026-12-07). Closes loom#345. Amends the Requirement trace check of the Requirement Coverage Projection
(commit 1a97409e, which let a Wave of ADR Tasks pass it) and the Task addition of
[ADR-0086](ADR-0086-a-task-joins-the-active-wave-through-a-plan-edit.md).

## Context
Every Wave Gate's spec-check gets a settled row from the Requirement Coverage Projection. When no Task of the Wave
claims completion of a Requirement and none contributes to one, the projection asks how else the Wave traces to the
specification. Before this ADR there were three answers:

- `contributions`: some Task contributes to a Requirement completed in the same or a later Wave;
- `decision-records`: every Task is an ADR Task (`adr-writer-agent`), the plan's closing Wave;
- `nowhere`: an engine-settled CRITICAL, "Current Wave has no Requirement Completion Claims or valid Requirement
  Contributions".

alert-bridge's stateless-noc Wave 12 held twelve ADR Tasks and one hardening Task. Decompose cannot produce that
Wave: it puts ADR Tasks alone in a final Wave after every implementation Wave. The hardening Task joined through
`add-task`, which appends a Task with no Requirement trace (ADR-0086). One Task that was not an ADR Task was enough
to make the Wave `nowhere`, and the gate blocked after every review and the advisory approval had passed.

Nothing in the Wave could fix the finding:

- every FR and AS was completed in an earlier Wave;
- `amend-spec-trace` refuses a Contribution after its Requirement's completion Wave ("Contribution to FR-… is in
  Wave 12, after its Completion Wave 9");
- a Completion Claim cannot move out of a completed Wave.

The only ways out were to invent a Requirement through `amend-spec` or to use the operator override. The run used the
first. It recorded a decision the operator never meant to make.

## Options Considered
1. **Let a Contribution follow its Requirement's completion.** The trace rule exists so that a Contribution is
   partial work toward a Requirement that a later or the same Wave completes. Work after completion is not partial
   work. This would weaken a rule that every other Wave depends on.
2. **Exempt any Wave that holds an ADR Task.** This would let an untraced Task that decompose authored hide behind one
   ADR Task, which is the defect the `nowhere` row exists to catch.
3. **Make `add-task` require a trace.** For work on a completed Requirement no trace is legal (option 1), so this
   would move the dead end to `add-task`. It would not remove it.
4. **Treat the audited `task-added` edit as the added Task's trace, and refuse an untraced Wave at decompose.** An
   added Task already carries an engine-recorded reason, given by the operator, in its `task-added` Wave Plan Edit.
   That reason is its link to the plan. A Task that decompose authors has no such record: if its Wave claims and
   contributes nothing, that is a decompose defect, and admission can name it before any Wave runs.

Option 4 was chosen.

## Decision
- **Each Task has a trace role**, lifted only from engine-recorded facts (`TaskTraceRole`):
  - `decision-record`: its Agent is `adr-writer-agent`;
  - `distill`: the engine's Distill Task;
  - `operator-added`: a `task-added` edit in `wave_plan_edits` names it;
  - `authored`: every other Task.
- **A Wave that claims and contributes nothing traces by its roles** (`unclaimedWaveTrace`). The Distill Task decides
  nothing: it traces through the Tasks it distills. If no other Task remains, or any remaining Task is `authored`, the
  Wave traces `nowhere`. Otherwise it traces through `decision-records` when every remaining Task is an ADR Task, and
  through the new `operator-additions` when at least one was added by the operator. `operator-additions` renders a NONE
  row naming the audited edits. Only `nowhere` settles a CRITICAL.
- **Decompose admission refuses a Wave that traces nowhere** (`untracedWaveErrors`). This covers every authored Wave
  in which no Task has a `spec_anchors` or `spec_contributions` entry, unless the Wave is ADR Tasks only. The refusal
  names the Wave and its Tasks. The gate and admission share `unclaimedWaveTrace`: the gate passes the Spec Index's
  completable ids, while admission has no Spec Index and counts every named id, because population refuses an id the
  Spec Index does not define. Together they refuse the Wave the gate would settle CRITICAL for want of any trace. The
  rule reads only fresh decompositions; it does not check a stored graph on load.

## Consequences
- A Wave of ADR Tasks plus Tasks added through `add-task` passes its trace check, so a hardening Task added after
  its Requirement was completed no longer needs an invented Requirement or the override.
- An untraced Task that decompose authored is refused at admission, not at its Wave Gate.
- A Wave that holds an `authored` Task with no trace still settles CRITICAL, whatever else it holds.
- The `decision-records` row keeps its bytes. Only a Wave that used to trace `nowhere` can render the new row, so no
  packet issued before this change has a different identity.
- A batch prepared before the change keeps the settled floor it recorded (`epochSettledFloor`). A Wave that this row
  blocked gets the new projection only from a freshly prepared batch, that is, a new Wave Gate run.
