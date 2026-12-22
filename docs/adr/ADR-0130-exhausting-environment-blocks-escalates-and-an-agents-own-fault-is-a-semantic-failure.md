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

- **Agent faults were classed as infrastructure.** An agent that writes through an unsafe path (a `..` or a symlink
  that leads out of the repository) or emits a malformed tool call (Pi arguments that are not an object, a Bash call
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
  `EnvironmentFaultKind`, `AttemptFault`); there is no default arm, so a new kind cannot exist unclassified. A fault
  is minted only by `agentFault`, `environmentFault` or `parseAttemptFault`, and its type carries a brand only they
  apply: its detail is one non-blank line of at most `MAX_FAULT_DETAIL_LENGTH` characters. Every shell that cannot
  observe an attempt now settles with a typed fault, never a free-text reason: `settleAttemptFault` for either
  party, or `settleEnvironmentBlock` when the shell already observed the attempt's bytes before it found what it
  could not observe. Only an environment fault carries bytes; an agent fault ended the attempt before any were
  read, so the pair (agent fault, bytes) cannot be written.

  | Fault kind | Party | Produced by |
  |---|---|---|
  | `unsafe-write-path` | agent | a transcript write path that leaves the repository through its spelling (a `..`, or a symlink inside the repository that leads out), a malformed spelling, or a path no resolution can reach (a symlink loop, an over-long name); Claude Code and Pi |
  | `malformed-tool-call` | agent | a Pi transcript whose only defects are in tool-call blocks (no id or name, arguments not an object, a Bash command not a string) |
  | `write-path-unprobeable` | environment | a write path, or the repository root it is compared with, whose directories could not be inspected (permission or I/O error) |
  | `transcript-unavailable` | environment | Claude Code: no resolvable transcript path, or an unreadable transcript |
  | `transcript-malformed` | environment | Claude Code: malformed or truncated JSONL, or a transcript of the other harness; Pi: a malformed message envelope |
  | `project-boundary-unavailable` | environment | the TaskGraph's project boundary cannot be resolved |
  | `sibling-ownership-unavailable` | environment | the Wave's sibling file lists cannot be canonicalized |
  | `byte-observation-unavailable` | environment | the attempt's bytes cannot be compared with its baselines |
  | `new-test-observation-unavailable` | environment | the new-test diff cannot be observed |
  | `lint-observation-unavailable` | environment | the changed files cannot be linted: no rule could judge one, or the linter could not run (ADR-0164) |
  | `red-then-green-classification-unfrozen` | environment | the Proof owes I6 but the TaskGraph froze no classification |
  | `deletion-observation-unavailable` | environment | whether a Task's Declared Deletions are gone cannot be observed (permission or I/O error; ADR-0134) |
  | `evidence-ledger-unreadable` | environment | the attempt epoch's ledger cannot be read |
  | `contract-observation-unavailable` | environment | the Acceptance Contracts cannot be read |
  | `distill-restore-failed` | environment | a Distill snapshot cannot be written back |
  | `agent-process-failed` | environment | Pi: the child process failed before its evidence was complete |
  | `spawn-refused` | environment | Pi: the dispatch guard refused the slot before launch |
  | `result-missing` | environment | Pi: no result for a reserved slot |
  | `result-malformed` | environment | Pi: a malformed result envelope |
  | `result-unmatched` | environment | Pi: the result names another agent or Task than its reservation |
  | `result-processing-crashed` | environment | Pi: the engine crashed while processing the result |
  | `reservation-reclaimed` | environment | status reclaimed a reservation whose agent was proven gone (ADR-0123) |

  Every kind in the table can reach a receipt. A duplicate or late delivery is not a fault: the Oracle ignores it by
  one rule (`supersededDelivery` in `implementation-completion.ts`), which the exact settlement shell reads before it
  observes anything, so it settles nothing and records no receipt.

  Where one observation mixes parties, the environment wins: a Pi transcript with any envelope defect is
  `transcript-malformed`, since the harness payload around the tool calls cannot be trusted either. One function
  beside the Pi transcript parser, `transcriptDefectFault` (`pi/transcript-adapter.ts`), decides that party for every
  Pi reader. A process that failed is `agent-process-failed` (environment): its cause is not visible to the engine,
  and the cap bounds it. `result-malformed` is the environment's too: it is the Pi harness's own result envelope
  (`agent`, `task`, `exitCode`, `messages`) that failed to parse, not anything the model emitted.

  No Claude Code transcript defect is the agent's: Claude Code writes every JSONL record, and the tool-use id, name
  and input object the reader requires are the harness's. A tool call whose arguments fail its schema is refused
  before it runs, and the write-evidence reader skips a write input whose path is not a string, so the only
  refusals left (malformed or truncated JSONL, a Pi session handed to the Claude reader) are the harness's.

  Both harnesses read transcript write evidence through one seam, `transcriptWriteTargets`
  (`engine/src/utils/repository-path.ts`), which returns the repository paths or the Attempt Fault that keeps them
  from being read. A write to an absolute path outside the repository (an agent scratchpad, `/tmp`) cannot change
  repository bytes, so it is set aside, neither evidence nor a fault, as Claude Code has done since it was
  introduced; Pi's entry check used to refuse it as `unsafe-write-path` and now reads it the same way. A path the
  agent spelled so that it escapes (`..`, an in-repository symlink that leads out) or that no resolution can reach
  is `unsafe-write-path`; a path the filesystem would not let the engine inspect is `write-path-unprobeable`.

- **An agent fault is a semantic failure.** The Oracle settles an `implementation-agent-fault` observation before any
  other check, as `retry-required` on attempt 1 and `escalation-required` on attempt 2, on the existing lineage
  machine. The receipt records `agent-fault:<kind>: <detail>`. The attempt-2 retry appendix carries, after the
  authority line, an "Agent faults" section that names each fault, its detail and the guidance the table gives for
  it, so the retry names the exact defect. The fault judged nothing: the settled Task keeps its stored Proof and
  evidence and is marked for revalidation. A Distill Task's snapshot is kept, as for an infrastructure block,
  because no bytes were judged or restored, until a later receipt on the same attempt retires it: when the fault
  escalated, that is the remediation.

- **One reader of the recorded faults.** `receiptFaultOf` (`attempt-fault.ts`) reads a receipt's fault entries once
  into a typed `ReceiptFault`: none, the agent faults of a `retry-required` or `escalation-required` receipt, or the
  environment faults of an `infrastructure-blocked` one. The Environment Block Cap, the retry appendix, Distill
  snapshot retention, the retro facts and the remedy read that value, never the strings. An `implemented` or
  `escalation-remediated` receipt records no fault: a remediation restates its escalation's failure kinds, but it
  caused nothing. An entry this engine does not recognize (another engine version's kind, a malformed spelling) is
  kept verbatim as `unrecognized`, never dropped: an unrecognized environment entry still counts one block, because
  its prefix says the engine that wrote it classified the block as the environment's, and the remedy and the retry
  appendix name it verbatim.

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
  (`registerTaskExecutionAuthorityBatch`) therefore reclaims once and judges the lineage on the reclaimed histories it
  then commits: it returns either `registered`, with the batch's authorities installed, or `escalated-by-reclaim`,
  with only the reclaims committed, no attempt installed, and the spawn refused naming the cause and the remedy.

- **The escalation names its faults and the remedy.** The settlement says which block of the cap it is
  (`environment block 2 of 3 on semantic attempt 1`), and the block that reaches the cap says the Task escalated.
  One pure function, `settlementRemedy` (`engine/src/core/settlement-remedy.ts`), says what follows every settlement:
  how many more blocks escalate the Task, the fix for each recorded fault kind with the exact `helper orchestration
  remediate` command and its receipt filled in, or that the agent's own fault consumed its attempt. Claude Code's
  `update-task-status` (its refusal and stderr) and Pi's settlement log and SubagentStop finalize render it at the
  edge through `reportSettlement`. `orchestration status`
  lists the Task under `escalate-wave-implementation`, whose failure kinds include each `environment-fault:<kind>`,
  and its reason names the cause, each fix and the same command. One builder, `describeEscalation`
  (`implementation-window.ts`), words an escalation the same way in status and in a registration refused by a
  reclaim. A judged retry whose failure kinds record attestation drift is terminal (the lineage projection escalates
  it), so its settlement names the remedy too. Retro facts count `agentFaults` and `environmentEscalations` per Task
  and per Wave.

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
- A Pi agent's write to an absolute path outside the repository no longer costs its attempt. It never could change
  repository bytes, so this matches Claude Code; a write that escapes through `..` or a symlink still does.
- A Pi child whose process failed for a reason of its own (the model stopping mid-call) counts as an environment
  block, not as a semantic failure; the cap bounds it, but its retry budget is not spent.
- A history in flight during the upgrade may hold old blocks that never count, so its first escalation can come up
  to three blocks later than a fresh lineage's.
