# ADR-0156: An engine-issued batch is sized to its parent harness

## Status
Accepted (2026-12-20). Closes loom#368.

## Context
Claude Code runs at most twenty subagents at once. Pi's native subagent transport takes at most eight per call. The
engine issued batches as wide as the work, and the parent learned the cap by failure. In one run a Wave Gate batch
went past twenty and the spawns past the cap failed and had to be resent. A later gate issued 57 requests, which the
operator split by hand into 20, 20 and 17.

Only Pi's limit was written down (`commands/wave-gate.md`, `docs/operations.md`, `docs/pi-usage.md`), and as advice
to the parent: "partition larger batches into ordered chunks of at most eight". Claude Code's was not written down at
all; the docs said Claude "may send the semantic batch in one message". Every engine-issued batch shares the gap: Wave
Gate reviews, standalone reviews, Refutation Panels, security verifiers, the architecture panel (up to nine judges, one
per distinct criterion) and implementation dispatch.

The engine already knows the parent. Every façade emission resolves it from the environment (`PI_CODING_AGENT=true`
for Pi, `CLAUDECODE=1` for Claude Code; ADR-0023's route gate reads the same announcement), and status runs in the
parent's own shell.

## Options Considered
1. **Document Claude Code's cap beside Pi's.** Cheap, but it leaves the arithmetic to the parent, which is how the
   57-request gate went wrong.
2. **Issue smaller batches from each program.** Every program's batch is its unit of publication, retry and
   correlation (ADR-0119's one child per request attempt). Splitting publication would multiply runs' effects to fix a
   presentation limit.
3. **Print each batch with its chunks, sized to the parent.** Chosen for the façade and the panel. The batch, its
   publication and its requests are unchanged; the printed action adds how to send it.
4. **Cap implementation dispatch by the headroom left under the width.** Chosen for implementation. Status is
   re-read after every spawn round, so offering only what fits needs no chunk bookkeeping from the parent.

## Decision
One pure module, `core/spawn-width.ts`, owns the **Spawn Width**: the most subagents one parent harness takes from a
batch at once. Claude Code's is 20 and Pi's is 8. A process that announces no harness gets the narrowest announced
width (8), derived from the announced widths rather than restated, so a batch sized for it fits any parent whichever
cap changes. The width is a branded positive whole number (`SpawnWidth`), built only from source literals.

One pure function, `sizedSpawnBatch(batch, idOf, parent)`, prints every engine-issued batch: the batch unchanged,
plus `spawnWidth` and `spawnChunks`, the ids of the batch's own requests, in order, cut into consecutive chunks of at
most the width (`spawnChunks`). Every chunk is non-empty, only the last is shorter, and together they are exactly the
requests. Because the chunks are taken from the batch it is given, they can never describe another batch. The parent
sends one chunk at a time, waits for every spawn in it to return, then sends the next, and resumes only after the last.

- **Façade batches.** `emitRunAction` prints every `spawn-batch` through `sizedSpawnBatch`, with the requests'
  `requestId`s. Every façade program's batch (Wave Gate, standalone review with its Refutation Panel, security
  verification) goes through this one emitter.
- **Architecture panel.** `helper panel-program architecture` prints its `spawn-batch` through the same function
  (`printedPanelStep`), with the panel requests' ids.
- **Implementation dispatch.** `classifyImplementationWindow` takes the width as a required argument, as it takes
  the skeleton problems, so no caller drops it by omission. A `spawn-wave-implementation` recovery offers at most the
  headroom the Wave's active Tasks leave (`spawnHeadroom`: width minus active, never negative), in graph order. The
  recovery's message names how many more ready Tasks wait for the width. With no headroom left, status owes
  `await-wave-implementation` for the active Tasks; the waiting Tasks are offered as those settle. Status reads the
  width from its own process's environment (`emissionParentOf`), which is the parent that will spawn what it offers;
  a status derived without one offers what an unannounced parent may spawn.

Security hunters are not an engine-issued batch: the parent assigns and spawns them one unit at a time. Their limit
is written into `commands/security-audit.md`: never more hunters running at once than the Spawn Width.

## Consequences
- A batch of any width reaches the parent already sized for it. Nothing in a run's publication, retries or
  correlation changes, so no stored artifact or replay is affected.
- The chunks are a presentation of the issued batch, never authority. A parent that sends a chunk out of order still
  spawns issued requests the gate admits. Sending one chunk at a time is what keeps every spawn inside the cap.
- A Wave with more ready Tasks than its headroom takes more than one dispatch round. `brief --task` refuses a Task
  past the headroom as not owed, exactly as it refuses any Task status does not offer.
- If a harness raises or lowers its cap, its literal in `core/spawn-width.ts` is the one value to change; the
  unannounced width follows.
