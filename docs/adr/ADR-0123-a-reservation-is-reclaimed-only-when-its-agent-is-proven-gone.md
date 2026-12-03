# ADR-0123: A reservation is reclaimed only when its agent is proven gone

## Status
Accepted (2026-12-03). Closes loom#301 and loom#227. Amends ADR-0115 and ADR-0121: it replaces the reclaim rule
their recovery steps relied on, and they now point here.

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

The horizon is `SILENCE_HORIZON_MS` (1 hour). A session's silence is the newest mtime of its tracking files, so a
session that is still writing keeps its unknown entries. A Claude Code agent rarely goes an hour without a
transcript record (its Bash calls are capped at 10 minutes), so a transcript silent for an hour is taken as gone.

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
  (an implementation type or no recorded type) and holds no claim of its own could be serving it; reclaimed as
  `unclaimed` once none could.

**The unknown policy:** unknown never reclaims, and no judged agent is unknown forever. Each unknown arm turns gone once its
own clock passes its bound: 2 minutes for a start or an ending, the 1-hour session silence for missing evidence. An
`unavailable` observation (the roster directory or the sidecar listing cannot be read) judges nothing and reclaims
nothing. A roster bound to the graph whose entries cannot be read at all (an unparseable session id, a read error)
is the one case with no clock: it stays unknown and holds, fail closed, and every refusal names it as
`(unjudgeable roster)` with its file so the operator can repair it.

### Reclaim Reasons (`engine/src/core/reclaim-reason.ts`)
`ReclaimReason = "unclaimed" | "spawn-withdrawn" | agent-<GoneReason>`. Registration writes it into the
infrastructure-blocked receipt as the failure kind `reclaim-reason:<reason>` beside `reservation-reclaimed`, and into
the Task's `failure_reason`. A pre-launch rollback records `spawn-withdrawn`. `helper retro-facts` lists each Task's
reclaims with their reasons and tallies them per Wave; a receipt from before this ADR reads as `unrecorded`. The
"already executing" refusal and the Implementation Window's await message name why each reservation is held.

### Pi host identity (loom#227)
Pi writes its roster entries with a third column, `host:<pid>:<start>`: its own pid and the kernel start time from
`/proc/<pid>/stat` (`-` where unreadable). The entry is live while that exact process runs (signal 0 succeeds and the
start time matches) and `host-exited` otherwise, so a recycled pid is not mistaken for it. Dead Pi entries are reaped
when the next agent starts, like Claude Code's. Older readers ignore the column. An entry written before this column
is `unrecognised`, and is released by the session silence horizon instead of by hand.

### Naming what holds the graph (loom#227 tier 2)
Every quiescent helper refusal (adoption, rescope, reopen, contract revision and the rest) and the orphan wave-gate
recovery refusal now name the entries that hold the graph, their liveness and their roster files, for example
`(held by call_chatcmpl-7f3a of <session>: unknown (no harness evidence; session silent 312s) (roster
/tmp/claude-subagents/<session>.active); an entry whose liveness is unknown is released once its session has been
silent for an hour)`.

## Consequences
- A live long-running agent keeps its reservation for as long as it writes its transcript or its process runs. On
  origin/main the reproduction (a 45-minute-old reservation whose claimant wrote 30 seconds ago, no roster bound to
  the graph) is reclaimed; here it is held, naming the agent.
- A dead claimant's reservation is reclaimed at the next dispatch after its 2-minute ending grace, without waiting
  for its siblings. The loom#301 W14 aborts could have been reclaimed up to 34 minutes sooner.
- A spawn refused after admission still waits out the 10-minute start window: the engine cannot tell a refused spawn
  from a slow start. W1 and W4 behave as before, with the reason recorded as `unclaimed`.
- A settlement refused by the revision pin no longer competes with a 10-minute clock: its Task's reservation is
  released once its stopped agent is proven gone.
- A Claude Code agent whose transcript the engine cannot locate (a different Claude configuration directory, a projects
  directory that exists but lacks the session) is judged `never-started` after 2 minutes, as roster reaping already did. The sidecar is written
  by the same engine under the same configuration, so this needs a misconfigured host; the reason it records names
  the case.
- Rosters and receipts stay backward compatible: an older engine reads the new roster lines and receipts, and this
  engine reads the old ones.
