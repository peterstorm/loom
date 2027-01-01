# ADR-0227: A contract built untested for two Waves needs a reason

## Status

Accepted (2026-12-30)

- Closes loom#278. Its per-Wave half, how a contract's tests stand at each completed gate, was already there.
- Extends [ADR-0129](ADR-0129-a-decomposition-is-admitted-only-when-every-obligation-is-answered.md): one more field every
  decomposition answers.

## Context

An Acceptance Contract's tests are written and frozen first. A Wave Gate requires one of them to pass once every
Requirement the test names is completed. A plan may complete all of them in one late Wave, the one that wires the program
together. Every Wave before it then builds toward the contract without a test of it being required.

One recorded run did so for six Waves. Its seventh Wave met 16 failing acceptance tests at once, all traced to code
earlier Waves had sealed. Six Tasks were added to that Wave, and one of the frozen tests turned out to be wrong for any
implementation. A test through the real process in the first Waves would have shown most of it.

Population already printed the Waves nothing judges. Nobody had to act on it.

## Decision

**A decomposition with a Late Contract is refused unless it gives a reason.** A contract is late when two or more Waves
build toward it before the first Wave whose gate can require one of its tests.

- **What decides it is in the decomposition and the plan, never in prose.**
  - *Covers:* the Requirements the plan lists beside the contract's acceptance files.
  - *Can require a test:* the first Wave that completes a covered Requirement (`spec_anchors`). Each Requirement has one
    completion Wave, and a test names at least one, so no gate before that Wave can require any. That a gate sees the
    tests at all is settled elsewhere: a plan with contracts needs a project check that writes a report.
  - *Builds toward it:* a Task that contributes to a covered Requirement (`spec_contributions`). A contract Task's
    contribution is the tests it writes, so it builds nothing, for this contract or another.
- **One such Wave is allowed.** Building something in one Wave and wiring it in the next is the ordinary shape.
- **The reason is a field.** `late_contracts` holds `{"contract": "CT-1", "reason": "…"}` for each late contract and is
  `[]` when there is none. Leaving it out is refused. So is a reason for a contract that is not late or not in the plan, so
  a reason is never boilerplate.
- **One judgement, in the core** (`core/acceptance-contract/late-contract.ts`), asked by decompose admission. Both
  harnesses, population and `validate-task-graph --decompose-payload` run that admission.
- **The reason stays visible.** It is stored on the contract as `lateReason`. `helper contract-status` and population's
  notice print it beside the Waves. The brief of each Task between the contract Task and the first judging gate quotes it.

**A TaskGraph already populated is never refused for this.** One populated before this rule loads unchanged, and
`contract-status` says `no reason recorded`. An edit to a running plan (`add-task`, `amend-spec-trace`, a Contract
Revision) is not refused either: it repairs work that exists, and refusing it would bring no test forward.
`contract-status` derives the Waves again from the Tasks as they are, so a contract an edit made late shows as late.
Populating again runs the admission again, so a new decomposition is held to the rule.

## Consequences

- A decomposition admitted by an older engine and not yet populated lacks the field and is refused at population. The
  decompose agent has to be run again.
- **The rule trusts the trace.** A Task that builds toward a contract and does not say so in `spec_contributions` is not
  counted. The refusal tells the agent to keep every contribution, but nothing proves a missing one.
- The rule asks for an early test, not for a good one. Completing one small Requirement early satisfies it. Which runtime
  seams that test passes through is still judged by the seam check and by review.
- A test that names several Requirements is required later than the rule assumes. Before the freeze no test is known, so
  the rule takes the earliest Wave it could be. It never refuses a plan whose gate could test earlier, and it can miss a
  late one. After the freeze `contract-status` reads the frozen tests and is exact.

## Rejected

- **Refuse any Wave nothing judges.** It refuses the ordinary two-Wave shape, and the reason would become a habit.
- **Keep only the notice.** It was printed before, and nobody had to answer it.
- **Require each runtime seam to be wired by the first building Wave.** No field says which Task wires a seam, so the
  engine would have to guess it from file names or prose.
- **Count every Task on a dependency path between the contract Task and a claimant.** Two contracts often share a contract
  Task. Work for one, tested early, would then count against the other.
