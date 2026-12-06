# ADR-0130: Exhausting environment blocks escalates, and an agent's own fault is a semantic failure

## Status
Accepted (2026-12-06). Applies ADR-0128's rule (running out of attempts blocks or escalates with a named remedy) to
`infrastructure-blocked` settlements. Part of loom#332 (item C3); tracked in loom#336. Amends ADR-0123 (a reclaim
receipt also records its environment fault) and ADR-0068 (a Distill attempt ended by an agent fault keeps its
snapshot).

## Context
An implementation attempt that cannot be settled on observed evidence settles `infrastructure-blocked`. That receipt
consumes no semantic attempt, and the lineage projection (`projectLineage` in `engine/src/core/implementation-retry.ts`)
skipped it. Every shell that could not observe an attempt minted one, whatever the cause, with a free-text reason.

The determinism audit (loom#336) found two defects in that:

- **Agent faults were classed as infrastructure.** An agent that writes through an unsafe path (a `..`, an absolute path or a
  symlink that leads out of the repository) or emits a malformed tool call (Pi arguments that are not an object, a Bash call
  with no string command) caused its own refusal. It consumed nothing, so it could repeat the fault for ever.
- **Genuine infrastructure failures had no cap.** An unreadable ledger, a Git failure or a missing transcript
  re-dispatched the same attempt without end and never escalated.

Both break the principle: running out of attempts blocks or escalates with a named remedy; it never settles, and it
never loops for ever.

## Options Considered

1. **Count every infrastructure block as a semantic failure.** Rejected: a transient lock or a harness hiccup would
   burn the agent's one retry for something it did not do.
2. **Cap every infrastructure block, whoever caused it.** Rejected: an agent fault would cost three wasted dispatches
   and an operator escalation, where a retry that names the defect is what it needs.
3. **Store a counter on the Task.** Rejected: a second source of truth beside the receipts, which every reopening,
   reclaim and remediation would have to keep in step.
4. **Classify each fault by who caused it in its type; an agent fault is a semantic failure; an environment fault
   counts toward a cap derived from the receipts (chosen).**

## Decision

**An Attempt Fault names who caused it. An agent's own fault consumes the attempt. Consecutive environment faults on
one semantic attempt escalate at a fixed cap. The count is derived from the receipts.**

- **One classification table.** `ATTEMPT_FAULT_TABLE` in `engine/src/core/attempt-fault.ts` declares every fault kind
  exactly once with its party, `agent` or `environment`. The party is part of the kind's type (`AgentFaultKind`,
  `EnvironmentFaultKind`, `AttemptFault`); there is no default arm, so a new kind cannot exist unclassified. Every
  shell that cannot observe an attempt now settles through `settleAttemptFault` with a typed fault, never a
  free-text reason.

  | Fault kind | Party | Produced by |
  |---|---|---|
  | `unsafe-write-path` | agent | a transcript write path outside the repository (a `..`, an absolute path, or a symlink that leads out), a malformed spelling, or a prefix no resolution can reach (a symlink loop, an over-long name); Claude Code and Pi |
  | `malformed-tool-call` | agent | a Pi transcript whose only defects are in tool-call blocks (no id or name, arguments not an object, a Bash command not a string) |
  | `write-path-unprobeable` | environment | a write path whose directories could not be inspected (permission or I/O error) |
  | `transcript-unavailable` | environment | Claude Code: no resolvable transcript path, or an unreadable transcript |
  | `transcript-malformed` | environment | Claude Code: malformed or truncated JSONL, or a transcript of the other harness; Pi: a malformed message envelope |
  | `project-boundary-unavailable` | environment | the TaskGraph's project boundary cannot be resolved |
  | `sibling-ownership-unavailable` | environment | the Wave's sibling file lists cannot be canonicalized |
  | `byte-observation-unavailable` | environment | the attempt's bytes cannot be compared with its baselines |
  | `new-test-observation-unavailable` | environment | the new-test diff cannot be observed |
  | `red-then-green-classification-unfrozen` | environment | the Proof owes I6 but the TaskGraph froze no classification |
  | `evidence-ledger-unreadable` | environment | the attempt epoch's ledger cannot be read |
  | `contract-observation-unavailable` | environment | the Acceptance Contracts cannot be read |
  | `distill-restore-failed` | environment | a Distill snapshot cannot be written back |
  | `delivery-superseded` | environment | a duplicate or late result (the Oracle ignores it; no receipt) |
  | `agent-process-failed` | environment | Pi: the child process failed before its evidence was complete |
  | `spawn-refused` | environment | Pi: the dispatch guard refused the slot before launch |
  | `result-missing` | environment | Pi: no result for a reserved slot |
  | `result-malformed` | environment | Pi: a malformed result envelope |
  | `result-unmatched` | environment | Pi: the result names another agent or Task than its reservation |
  | `result-processing-crashed` | environment | Pi: the engine crashed while processing the result |
  | `reservation-reclaimed` | environment | status reclaimed a reservation whose agent was proven gone (ADR-0123) |

  Where one observation mixes parties, the environment wins: a Pi transcript with any envelope defect is
  `transcript-malformed`, since the harness payload around the tool calls cannot be trusted either. A process that
  failed is `agent-process-failed` (environment): its cause is not visible to the engine, and the cap bounds it.

- **An agent fault is a semantic failure.** The Oracle settles an `implementation-agent-fault` observation before any
  other check, as `retry-required` on attempt 1 and `escalation-required` on attempt 2, on the existing lineage
  machine. The receipt records `agent-fault:<kind>: <detail>`. The attempt-2 retry appendix carries, after the
  authority line, an "Agent faults" section that names each fault, its detail and the guidance the table gives for
  it, so the retry names the exact defect. The fault judged nothing: the settled Task keeps its stored Proof and
  evidence and is marked for revalidation. A Distill Task's snapshot is kept, as for an infrastructure block,
  because no bytes were judged or restored.

- **An environment fault counts toward the Environment Block Cap.** `ENVIRONMENT_BLOCK_CAP` is 3
  (`engine/src/core/environment-block-cap.ts`). The receipt records `environment-fault:<kind>` beside its existing
  failure kinds, and a reclaim receipt records `environment-fault:reservation-reclaimed`. One pure step,
  `stepEnvironmentBlocks`, folds the receipts: a counted block adds one; any receipt that ends or reopens a semantic
  attempt (`implemented`, `retry-required`, `escalation-required`, `escalation-remediated`) starts the count again.
  The lineage projection, the Oracle and the retro facts fold the same step. There is no stored counter.

  *Why 3:* one block may be a transient (a lock held a moment, a harness hiccup); a second confirms whether it was; a
  third consecutive block, with nothing observed in between, shows an environment that re-dispatching does not
  repair, while each dispatch costs a whole agent run. A larger cap only delays the operator. A cap of 1 or 2 would
  escalate on ordinary transients.

- **Reaching the cap escalates.** The block that reaches the cap is an ordinary `infrastructure-blocked` receipt; the
  projection turns the lineage into a terminal escalation whose receipt is that block, with cause
  `environment-blocks-exhausted`. It is retired only by the existing remediation path: `helper orchestration
  remediate --task <id> --receipt <that block's receipt id> --reason '…'` appends `escalation-remediated`, bound to the
  block's authority digest and failure kinds, and the next dispatch is a fresh attempt 1. A remediation receipt
  always records semantic attempt 2, as it already did for attestation drift escalated at attempt 1. The spawn gate
  refuses dispatch while the lineage is escalated and names the cause.

- **A reclaim can reach the cap too.** Registration reclaims a proven-stale reservation and installs its replacement
  under one State File lock. When the reclaim receipt is the block that reaches the cap, admission (judged on the
  history before the reclaim) would otherwise install a fresh attempt beside a terminal escalation. Registration
  therefore re-derives the lineage after the reclaims (`reclaimEscalations`): if a planned Task escalated, the
  reclaims are committed, no attempt is installed, and the spawn is refused naming the cause and the remedy.

- **The escalation names its faults and the remedy.** The settlement says which block of the cap it is
  (`environment block 2 of 3 on semantic attempt 1`), and the block that reaches the cap says the Task escalated.
  One pure function, `settlementRemedy` (`engine/src/core/settlement-remedy.ts`), says what follows every settlement:
  how many more blocks escalate the Task, the fix for each recorded fault kind with the exact `helper orchestration
  remediate` command and its receipt filled in, or that the agent's own fault consumed its attempt. Claude Code's
  `update-task-status` (its refusal and stderr) and Pi's settlement log and SubagentStop finalize render it at the
  edge through `reportSettlement`. `orchestration status`
  lists the Task under `escalate-wave-implementation`, whose failure kinds include each `environment-fault:<kind>`,
  and its reason names the cause, each fix and the same command. Retro facts count `agentFaults` and
  `environmentEscalations` per Task and per Wave.

- **Stored histories.** A receipt minted before this decision carries no `agent-fault:` or `environment-fault:` kind.
  It is read under its old meaning by a stated rule, never reinterpreted: an old `infrastructure-blocked` receipt
  counts nothing toward the cap and resets nothing, so blocks count from the point this rule is introduced. No
  receipt shape or version changes, and every stored history that loaded before loads unchanged.

## Consequences

**Positive:**
- An agent can no longer repeat its own fault for free: it costs its attempt, and the retry tells it what to fix.
- A broken environment stops after three blocks with a named remedy, instead of re-dispatching for ever.
- Every fault kind is classified where it is declared, so the next kind cannot slip through unclassified.

**Negative:**
- A slow transient that blocks three times in a row now needs an operator remediation.
- A Pi child whose process failed for a reason of its own (the model stopping mid-call) counts as an environment
  block, not as a semantic failure; the cap bounds it, but its retry budget is not spent.
- A history in flight during the upgrade may hold old blocks that never count, so its first escalation can come up
  to three blocks later than a fresh lineage's.
