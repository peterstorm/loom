# ADR-0123: A reservation is reclaimed only when its agent is proven gone

## Status
Accepted (2026-12-03). Closes loom#301 and loom#227. Amends ADR-0115 and ADR-0121: it replaces the reclaim rule
their recovery steps relied on, and they now point here. Amended by ADR-0130: a reclaim receipt also records
`environment-fault:reservation-reclaimed` and counts toward the Environment Block Cap, and a reclaim that reaches
the cap escalates its Task instead of installing a replacement attempt.

## Context
An implementation reservation is committed at spawn admission, before its agent exists, and released by that
agent's settled SubagentStop. When no settlement arrives, the next dispatch must decide whether to reclaim it. Until
now one rule decided every reclaim: **no subagent was active on any roster bound to the TaskGraph, and the reservation
was older than a fixed 10 minutes** (the retired reservation grace constant). The reclaim receipt recorded `reservation-reclaimed` and
nothing else.

loom#301 reported 11 reclaims in one run (fugue issue-71); the run's TaskGraph holds 13. Read from the receipts, the
session rosters and the transcripts, every one fired through that single path, and none reclaimed an agent that was
still running:

- **Spawn refused after admission (W1: T1–T3; W4: T12, T22, T29, T76).** Registration reserved the Tasks, then the
  harness's auto-mode classifier refused the Agent calls because a hook had changed their input. No agent ever
  started; the retries were blocked as "already executing" until the 10 minutes passed.
- **SubagentStop refused by the revision pin (W2: T4, T6; W14: T71 twice).** The agents finished, but their
  settlement was refused by an engine revision mismatch (a merge in W2; an engine cache rewritten in the engine
  directory in W14). Cleanup removed their sidecars and roster lines, so the reservations were left unclaimed.
- **Aborted by an API error (W14: T37, T86).** A billing error ended both agents; they were reclaimed 36 minutes
  later, once their siblings had finished.

So the reclaims were correct, but the rule that produced them was not:

1. **Age was a proxy for death.** A live agent survived only because some roster entry bound to the graph was still
   counted active. A long-running claimant whose session roster did not place it on the graph (an unreadable or
   foreign pointer, a roster removed by a refused stop) lost its reservation 10 minutes after spawn.
2. **The check was graph-wide.** One live sibling anywhere held every reservation, including those of agents proven
   dead by their own transcripts (T37 and T86 waited 36 minutes).
3. **Only Claude Code ids were judged** (loom#227). Pi writes into the same rosters, but its entries never matched
   `isClaudeCodeAgentId` and were never judged, so a dead Pi session's entries stayed forever. They held every
   reservation of the graph and refused every adoption, rescope and reopen with a message that named neither the
   roster nor the entries. The only remedy was hand-editing a temp file.
4. **No reclaim said why.** The loom#301 retro had to reconstruct all 13 causes from transcripts.

## Options Considered
1. **Raise the TTL.** Fewer false reclaims of long agents, slower recovery from refused spawns and dead agents, and
   still no reason and no Pi judgment. Rejected: it tunes the proxy instead of removing it.
2. **A heartbeat the agent writes.** Precise, but every harness and agent would have to write it, an agent that is
   wedged but alive keeps writing it, and Claude Code subagents cannot be made to. Rejected.
3. **Judge each reservation by the liveness of the agent serving it, from that agent's own harness evidence
   (chosen).** Claude Code already leaves a transcript per agent and a claim per reservation; Pi's agents run in a
   process the engine can name. Only the unattributable case needs a bound, and it gets an explicit one.

## Decision
**A reservation is reclaimed only when the agent serving it is proven gone, judged from that agent's own evidence.
Every reclaim records a typed reason.**

### Agent Liveness (`engine/src/core/roster-liveness.ts`)
`judgeAgentLiveness` is a total, pure judgment of one agent's `AgentEvidence`, as `AgentLiveness`:

| Evidence | live | gone | unknown |
|---|---|---|---|
| `hosted` (a roster entry with a host column) | its host process runs | `host-exited` | host unobservable, until the session is silent for the horizon |
| `claude-code` (an `a<16 hex>` id) | its transcript's last record is not final and was written within the horizon | a final ending once quiet for `DEAD_ENTRY_GRACE_MS` (2 minutes): `never-started`, `aborted` (API error), `stopped` (SubagentStop), `interrupted` (the interrupt marker); `silent` past the horizon | enrolled under 2 minutes ago, ended under 2 minutes ago, or transcript unreadable until the session is silent for the horizon |
| `unrecognised` (any other entry) | never | `silent` | until the session is silent for the horizon |

The horizon is `SILENCE_HORIZON_MS` (1 hour). It is also the one session-idle TTL: the SessionStart sweep and the
machine-binding reader use the same constant (the separate config TTL it used to equal is retired), so an entry is
released after exactly the silence that sweeps its session's files. A session's silence (`SessionSilence`) is the
newest mtime of its tracking files, so a session that is still writing keeps its unknown entries. Only ENOENT proves
a tracking file absent; a session with none at all is silent forever. Any other failure to stat one makes the
silence `unobservable`, never infinite: an unknown entry whose heartbeat cannot be read stays unknown until its own
evidence decides it or the file is repaired, so a failure to read evidence never releases anything. A Claude Code
agent rarely goes an hour without a transcript record (its Bash calls are capped at 10 minutes), so a transcript
silent for an hour is taken as gone.

### Reservation Liveness (`engine/src/core/reservation-liveness.ts`)
`judgeReservationLiveness` judges one held reservation against the `GraphAgentObservation` the shell
(`engine/src/graph-agent-observation.ts`) builds: every roster entry serving the graph, judged, plus every
Implementation Binding sidecar for the graph, each judged by its claimant's own evidence (`judgeClaimant`).

- **Claimed** (a sidecar binds an agent to the reservation's exact authority digest): exactly as live as its most
  alive claimant. Live and unknown claimants hold it; a gone claimant releases it as `agent-<reason>`, whatever its
  age and whatever else runs on the graph.
- **Unclaimed** (no agent has bound to it: its spawn has not started, was refused, or is a Pi child, which binds
  through Write Grants): held through `RESERVATION_START_WINDOW_MS` (10 minutes, a bound on transport start latency,
  never on an agent's lifetime), then held while any agent on the graph that is not proven gone, may implement
  (an implementation type or no recorded type) and holds no claim of its own could be serving it, or while any
  roster or sidecar of the graph cannot be judged at all (it may name that agent); reclaimed as `unclaimed` once
  none could.

Every judgment of one dispatch uses one clock: the instant the observation was taken (`observedAtMs` of
`ObservedGraphAgents`), never a later `Date.now()`, so an observation Pi sampled before adding its own roster rows
is judged at the instant it describes. The reservation's two facts are read from its attempt authority exactly
(`HeldReservation` is a pick of `ImplementationAttemptAuthority`): its `ImplementationAuthorityDigest` and its
parsed `IsoInstant`, so a corrupt reservation time that would make the start window NaN cannot be represented. Agents
and claims carry the branded `SessionId`, `AgentId` and `AgentType`.

An executing Task always holds a reservation this policy can judge: ADR-0098 refuses at load a State File whose
`executing_tasks` names a Task without `active_implementation_attempt`, and a Task whose reservation time is
missing is refused as legacy authority by status. The pre-ADR-0098 strandings that a timestamp-less rule once
recovered therefore cannot reach this judgment, and `parseTaskGraph` pins the refusal.

**The unknown policy:** unknown never reclaims. Each unknown arm judged by a clock turns gone once that clock passes
its bound: 2 minutes for a start or an ending, the measured 1-hour session silence for missing evidence. Evidence
that cannot be read at all has no clock and holds until it is repaired, failing closed:
- an `unavailable` observation (the roster directory or the sidecar listing cannot be read) holds every
  reservation, and the "already executing" refusal names why (`unobserved`);
- `UnjudgeableEvidence`: a roster bound to the graph that cannot be judged (its session id does not parse, its age
  or entries cannot be read) and an Implementation Binding sidecar that may name the graph but whose file name keys
  no session and agent (`invalid-key`). Each is carried as itself, with its file and the read error, never forged as
  an agent, and holds every unclaimed reservation and the graph's quiescence. Every refusal names it as
  `<roster|sidecar> <path> cannot be judged (<reason>); repair or remove it`;
- an unknown entry whose session heartbeat is `unobservable`.
None of these is promised a release no clock will bring. An unreadable sidecar whose file name does key an agent is
reported as that agent, unattributed, and holds exactly as long as the agent is not proven gone.

### Reclaim Reasons (`engine/src/core/reclaim-reason.ts`)
`JudgedReclaim = "unclaimed" | agent-<GoneReason>` is what Reservation Liveness can judge; `ReclaimReason =
JudgedReclaim | "spawn-withdrawn"` widens it only at the receipt boundary, because a withdrawn spawn is a rollback,
never a judgment. Registration writes it into the
infrastructure-blocked receipt as the failure kind `reclaim-reason:<reason>` beside `reservation-reclaimed`, and into
the Task's `failure_reason`. A pre-launch rollback records `spawn-withdrawn`. `helper retro-facts` lists each Task's
reclaims with their reasons and tallies them per Wave; a receipt from before this ADR reads as `unrecorded`. The
"already executing" refusal and the Implementation Window's await message name why each reservation is held.

### Pi host identity (loom#227)
Pi writes its roster entries with a third column, `host:<pid>:<start>`: its own pid and a `HostStart`, the kernel
start time from `/proc/<pid>/stat`, `-` on a platform without one, or `?` when it could not be read (said on
stderr when written, because pid reuse is then unguarded). The entry is live while that exact process runs (signal 0
succeeds and the start time matches) and `host-exited` otherwise, so a recycled pid is not mistaken for it. A live
entry whose start was not recorded says so (`reuseGuarded` is false): "its start time was not recorded, so a
process that reused the pid cannot be told apart". The signal and `/proc` read are ports of
`engine/src/machine/host-process.ts`, so every errno is tested. Dead Pi entries are reaped
when the next agent starts, like Claude Code's. Older readers ignore the column. An entry written before this column
is `unrecognised`, and is released by the session silence horizon instead of by hand.

### Naming what holds the graph (loom#227 tier 2)
Quiescence is one probe, `observeGraphActivity`, returning a `GraphActivity` (`engine/src/core/graph-activity.ts`):
`quiescent`, or `held` with the holders rendered from the SAME observation, so a refusal and its explanation can
never disagree. Every quiescent helper refusal (adoption, rescope, reopen, contract revision and the rest), its
in-lock re-check, and the orphan wave-gate recovery refusal name the entries that hold the graph, their liveness and
their roster files, and any unjudgeable roster or sidecar, for example `(held by call_chatcmpl-7f3a of <session>:
unknown (no harness evidence; session silent 312s) (roster /tmp/claude-subagents/<session>.active); an entry of
unknown liveness is released once its session has been silent for an hour)`. The silence remedy is named only when an
unknown holder's silence is measured; an unjudgeable holder is named with its repair instead.

## Consequences
- A live long-running agent keeps its reservation for as long as it writes its transcript or its process runs. On
  origin/main the reproduction (a 45-minute-old reservation whose claimant wrote 30 seconds ago, no roster bound to
  the graph) is reclaimed; here it is held, naming the agent.
- A dead claimant's reservation is reclaimed at the next dispatch after its 2-minute ending grace, without waiting
  for its siblings. The loom#301 W14 aborts could have been reclaimed up to 34 minutes sooner.
- A spawn refused after admission still waits out the 10-minute start window: the engine cannot tell a refused spawn
  from a slow start. W1 and W4 behave as before, with the reason recorded as `unclaimed`.
- A settlement refused by the revision pin settles nothing, but its SubagentStop cleanup still removes the agent's
  sidecar and roster line. Its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` once its
  start window has passed and no implementation agent on the graph could still be serving it.
- A Claude Code agent whose transcript the engine cannot locate (a different Claude configuration directory, a projects
  directory that exists but lacks the session) is judged `never-started` after 2 minutes, as roster reaping already did. The sidecar is written
  by the same engine under the same configuration, so this needs a misconfigured host; the reason it records names
  the case.
- A roster, sidecar or heartbeat the engine cannot read holds what it may be serving until an operator repairs or
  removes it. The refusal names the file and the error, so the repair is a known step, not a hand search of temp
  files.
- Rosters and receipts stay backward compatible: an older engine reads the new roster lines and receipts, and this
  engine reads the old ones.
