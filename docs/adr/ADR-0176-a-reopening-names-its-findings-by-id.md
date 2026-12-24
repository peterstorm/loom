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
  so such an audit is what it was before. Repeating the command replays only when it names the same Findings.
- **The Task's brief carries each named Finding** that is still open, as its reviewer reported it, one line per field, in a
  section of its own ahead of the operator's note. A retry carries it too. `--note` is for what the Finding does not say.
- **The Task's next review is issued each named Finding**, a deferred or dismissed advisory included, so every reviewer owes
  a verdict on it.
- **The last reopening that returned the Task decides.** One that names none of its Findings ends what an earlier one named.

## Consequences
- An operator who reopens for one Finding of several is told what else is open, but only that. It is not a refusal to leave
  the others.
- A Distill Task swept back with the named Tasks is not asked about: nobody reopened it for a Finding of its own.
- A Task whose reviews predate Finding ids has only claims. They cannot be named, so it is asked nothing.
- A named Finding a reviewer judges resolved leaves the Task's open Findings, and so leaves the brief. The audit keeps its id.
- An older engine refuses a State File whose audit names Findings. A run stays on the engine it started with (ADR-0115).
- The reviewer's own words reach another agent's prompt. They are placed as text on one line per field, as routed
  advisories are, and the brief's variables are filled in a single pass, so they cannot fill or add a section.
