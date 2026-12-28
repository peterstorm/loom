# ADR-0202: A phase ends only when the later phase's parser accepts its artifact

## Status
Accepted (2026-12-27). Implements loom#329 (B5, B6, B10, B12). Builds on
[ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md), which does the same for the
decompose agent's answer.

Amended by [ADR-0216](ADR-0216-a-pi-child-is-held-open-by-the-same-stop-checks.md) (2026-12-28): a phase agent that runs as a
Pi child is held open over its artifact before it ends, as on Claude Code.

## Context
A phase ended when its document was on disk. What the document said was parsed one or two phases later:

- a spec that is no canonical specification was refused by `populate-task-graph`, after the plan had been made from it;
- a plan with a broken executable model was refused at decompose, whose agent cannot fix a plan;
- a rule file of a `checkable` invariant was checked there for two fields only. One the linter cannot load then blocked
  every edit of the first Wave;
- an architecture agent that wrote several plans got the one with the longest path.

The agent that wrote the document was gone by then, and the phase had to be run again.

## Options Considered
1. **Run the later phase's own parser when the phase ends (chosen).**
   - Pros: one rule, asked twice. What passes here passes there, for the same bytes.
   - Cons: the plan check had to be split into the part that needs Tasks and the part that does not.
2. **A separate, lighter check at the end of the phase.**
   - Cons: two rules for one document, which drift apart.
3. **Ask the agents to run a helper before they end.**
   - Cons: an instruction is not a check.

## Decision
**A phase does not end on a document that the later phase would refuse.** `observePhaseEnd` decides it for every
harness: Claude Code's SubagentStop, and Pi's settlement, which also settles the agents that run on `agy` and `claude`.
It observes what the agent left and judges it with `observePhaseTransition`, the part `set-phase` uses too.

- **Specify and clarify** parse the spec into its Spec Index, as population does (`projectSpecBytes`).
- **Architecture** runs `checkPlanDeclarations`: every defect of the plan that no Task could change. That is the first half
  of `checkPlanModelBindings`; the second half, against the Tasks, still runs at decompose and population.
- **A rule file is parsed with the linter's own parse** (`parseRuleFile`), at both places.
- **One run has one plan.** The candidates are the plan the run recorded and every plan the architecture agent wrote, as far
  as they are still on disk. More than one is refused, with their names. No flow of Loom writes several: a panel's
  candidates are under `.claude/specs/`, the sidecar of a pipeline is JSON, and a loop-back rewrites the same plan. The
  rule needs the agent's writes, so it is applied only where they were read (`ObservedPlans`). A Claude Code stop without a
  transcript judges the recorded plan, or the one named after the spec directory, alone.
- **The refusal is the parser's own message,** and it goes to the agent that can act on it. On Claude Code the stop is
  blocked, so the same agent fixes its document and stops again.
- **A cap ends the holding, never the check.** After `PHASE_END_MAX_BLOCKS` blocks, or when the agent has already handed
  back, the stop settles as refused and the phase stays where it is. The orchestrator is then told on its next `Agent` result
  (the stop-check note channel). A Pi result has already ended, so there it is refused at once, in the tool result.
- **`set-phase` cannot step over the parser.** Moving forward past a phase judges the document that phase left, and the
  move is written only if the phase and the recorded documents are still the ones that were judged. It applies the parser
  and nothing else: it observes no agent's writes, so not the one-plan rule, and it does not count open
  `NEEDS CLARIFICATION` markers. A missing document, a second plan and open markers stay the operator's decision there.

## Consequences
- A refusal can always be repaired: by the same agent, by a re-spawn, or by an edit of the document followed by a re-spawn.
- **A refused pair of plans is not remembered.** The TaskGraph records neither. When both stay on disk and the re-spawned
  agent writes neither, its end judges the recorded plan, or the one named after the spec directory, alone. The operator
  or the agent has to delete the extra plan, as the refusal says. Remembering the pair would need a record that both
  harnesses keep and that something clears again: a State File field, for a case the refusal already names.
- A rule file that has `kind` and `name` but does not load passed population before. It is now refused there too. Such a
  file blocked every edit, so no run could have finished with it.
- An unresolved `NEEDS CLARIFICATION` marker, up to three, still goes on to architecture, and the alignment report is still
  accepted because it exists. Both are open in loom#329.
