# ADR-0176: A reopening names its Findings by id

## Status
Accepted (2026-12-24). First part of loom#331. Amends the prior selection of
[ADR-0090](ADR-0090-advisory-decisions-are-recorded-on-the-taskgraph.md) and the operation of
[ADR-0045](ADR-0045-an-implemented-task-is-reopened-through-one-engine-operation.md).

## Context
`reopen-task` exists to fix a Finding, yet nothing it recorded said which. The Finding stood in `--reason`, as prose, and
the operator typed it once more into `brief --note` for the agent. Three things followed:

- The fix agent worked from a retelling. What the reviewer had written (the steps, the observed and expected values, the
  contract it violates) stayed in the State File.
- An open Finding nobody mentioned was passed over in silence.
- An advisory that was dismissed or deferred, and then fixed after all, was not shown to the next reviewers while its
  lines held. No reviewer owed a verdict on the very thing the Task was reopened for.

## Options Considered
1. **Parse the Finding id out of `--reason`.** The reason is free text; an id misspelled there would be prose again.
2. **Send every open Finding of a reopened Task to its agent.** An advisory the operator dismissed would become work.
3. **A new closure step that settles each named Finding.** The review already owes a verdict on every prior Finding it is
   issued (ADR-0110, ADR-0128). A second record of the same fact could disagree with it.
4. **Name the Findings by id, and let the brief and the review read that record.** Chosen.

## Decision
- **`reopen-task --finding <task-id>:<finding-id>`**, repeatable, names each Finding the reopening is for, as Loom prints
  it. The Finding must be open on a Task the command reopens. `core/reopening-findings.ts` owns the rule.
- **A named Task with open Findings must be answered.** Either a `--finding` names one of them, or `--no-finding <task-id>`
  says the reopening is for none. Anything else is refused as `findings-unnamed`, with the open ids listed. A Task with no
  open Finding is asked nothing.
- **The audit records the named Findings** (`findings`), in TaskGraph then Finding order. It is absent when none was named,
  so such an audit is what it was before. Repeating the command replays only when it names the same Findings. While the Tasks
  still await their attempt, naming others is refused as `findings-conflict`.
- **A reopening ends the decision it overrides.** A deferral or dismissal of a named advisory, recorded before the
  reopening, no longer stands: the operator has chosen to fix it. The audit records how many dispositions the TaskGraph
  held (`dispositionsSeen`, absent when none), because neither log is timed. A record past that count is a later decision and
  stands. A `fixed` record keeps standing: the reopening carries it out. `standingDispositions` in
  `core/advisory-disposition.ts` is the one place this is decided, and every reader of the records goes through it:
  - the Task's next review is issued the advisory, so every reviewer owes a verdict on it;
  - the reviewers' packet does not list it as decided;
  - if it stays open, approval waits until it is decided again, and the same decision in the same words is recorded;
  - a deferral that routed it to another Task routes it no more.
- **The Task's brief carries each named Finding** that is open and has not been deferred or dismissed since, as its reviewer
  reported it, one line per field, in a section of its own ahead of the operator's note. The evidence says whether the
  reviewer ran it or predicts it, and what it does not show. A retry carries it too. `--note` is for what the Finding does
  not say.
- **For the brief, the last reopening the operator named the Task in decides.** One that names none of its Findings ends what
  an earlier one named. One that only swept a Distill Task back does not.

## Consequences
- An operator who reopens for one Finding of several is told what else is open, but only that. It is not a refusal to leave
  the others.
- A Distill Task swept back with the named Tasks is not asked about: nobody reopened it for a Finding of its own.
- A Task whose reviews predate Finding ids has only claims. They cannot be named, so it is asked nothing.
- A named Finding a reviewer judges resolved leaves the Task's open Findings, and so leaves the brief. The audit keeps its id.
- An ended decision stays ended, also after a later reopening that names nothing. Only a new decision closes the advisory.
- A new advisory with the same file and claim still takes the decision of the one it repeats, unless the reopening named the
  new one.
- An older engine refuses a State File whose audit names Findings. A run stays on the engine it started with (ADR-0115).
- The reviewer's own words reach another agent's prompt. They are placed as text on one line per field, as routed
  advisories are, and the brief's variables are filled in a single pass, so they cannot fill or add a section.
