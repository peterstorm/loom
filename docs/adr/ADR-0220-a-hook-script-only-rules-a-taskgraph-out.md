# ADR-0220: A hook script only rules a TaskGraph out

## Status
Accepted (2026-12-29). The Claude Code half of loom#573 and loom#484. Amends
[ADR-0116](ADR-0116-a-declared-working-directory-is-resolved-once-before-its-taskgraph-is-located.md) and
[ADR-0214](ADR-0214-a-request-states-the-format-of-the-answer-the-engine-parses.md).

## Context
Most of Loom's hook scripts for Claude Code start no engine while no TaskGraph governs the session. Ten of them decided
that in shell, by one test: is there a State File under `CLAUDE_PROJECT_DIR`? The engine they start asks something
else. It locates the graph from the directory it runs in (`locateStateFile`), and never reads `CLAUDE_PROJECT_DIR`.

Claude Code keeps `CLAUDE_PROJECT_DIR` at the project the session was launched in, and starts each hook where the
session works now. The two differ once a session enters a linked worktree or another project. Real runs of the scripts
showed:

| Session | Script said | Engine said |
|---|---|---|
| works where it was launched, graph there | graph | graph |
| works elsewhere, graph only there | **none** | graph |
| works elsewhere, graph only where it was launched | graph | **none** |
| works elsewhere, a graph in both | graph | graph, the one where it works |
| works in a subdirectory, no `CLAUDE_PROJECT_DIR` | **none** | graph |
| `LOOM_STATE_PATH` names a graph elsewhere | **none** | graph |
| `LOOM_STATE_PATH` names nothing, graph in the project | graph | **none** |
| the State File's place cannot be read | **none** | graph (fails closed) |

In the second row an orchestration ran with its gates off, and nothing said so. In the third, two gates that never
asked for a graph themselves refused spawns no graph governed.

Two readers inside the engine paired the graph with `CLAUDE_PROJECT_DIR` as well. Registration took an attempt's
baseline from the launched project while settlement read the graph's own, so a Task could not settle. The direct-edit
guard admitted a phase agent's artifacts only under the launched project.

## Options Considered
1. **The script rules a graph out and the engine decides the rest (chosen).**
   - Pros: one owner. A script that is wrong in the safe direction costs one process start.
   - Cons: the script must look in every place the engine can, so a new place has to be added to both. A test
     holds the script to the engine's list.
2. **Always start the engine.** Rejected: every tool call of every session without a graph would pay for several
   process starts.
3. **Write the engine's rule again in shell.** Rejected: it needs Git, the attempt record's parser and the harness test,
   and a second copy that is nearly right is what this ADR removes.
4. **Read `cwd` from the hook's payload.** Rejected: it is the directory the hook is started in, and shell would have to
   parse JSON to learn it.

## Decision
- **`sessionTaskGraphPath`'s rule is the only one.** On Claude Code the engine applies it to its own directory
  (`taskGraphPath()`), which is the session's.
- **`hooks/scripts/session-graph.sh` answers one question: can a graph be ruled out?** `no_session_graph` succeeds only
  when none of the engine's places can hold one. It uses shell builtins and starts no Git.
  - It looks in every directory from the working one to the root. That covers the repository's root and the project of an
    agent's worktree without knowing which directory is either.
  - It looks for both harnesses' State Files, and for the one `LOOM_STATE_PATH` names.
  - An attempt's record in the tree (ADR-0167) sends the question on. Where Git is configured to keep the tree
    elsewhere, it looks there too, and sends on a setting it cannot read plainly.
  - A path is absent only if the nearest thing above it is a directory that can be searched.
- **What cannot be ruled out goes to the engine**, and so does a script that cannot load the helper.
- **The engine then asks, before it judges**, by one rule (`governingTaskGraph`, or `runtimeTaskGraphExists` where only
  the answer matters). `validate-phase-order` alone probes the graph its caller names, since Pi may name another
  repository's. `validate-agent-model` and `validate-task-execution` allow a spawn no graph governs, as their siblings
  did. `validate-task-execution` takes the two routes its script takes: the whole gate for a payload that mentions a
  marker, else `state-answer-format`. So a needless start blocks nothing.
- **`dispatch.sh` also runs while any session has a TaskGraph pointer.** A stop is settled in the graph the agent was
  started under, and the session may work elsewhere by then.
- **An attempt is registered in its graph's own project** (`observeGraphProject`), unless its spawn declares a directory.
  Artifacts of phase agents are admitted under that project too.

## Consequences
- An orchestration in a linked worktree is guarded from the first call, and its Tasks settle.
- A session that leaves a graph's project is no longer governed by it, as on Pi since loom#573.
- A graph kept outside any repository, named by `LOOM_STATE_PATH`, registers no attempt: there is no repository to take
  a baseline from. It used to take one from the launched project, which settlement never read.
- A State File in a directory between the working one and the repository's root governs nothing, as before. The scripts
  start the engine for it, and the engine says so.
- `engine/tests/e2e/shim-session-graph.test.ts` runs the eight gate and resume scripts in every governed and ungoverned
  session above, and `dispatch.sh` and `cleanup-stale-subagents.sh` in cases of their own. It checks the places a script
  cannot rule out through `guard-state-file.sh`, and that each of the ten starts the engine without the helper.
- The same test takes the engine's places from the engine (`stateFileCandidates`, `StateFileProbes`, the attempt record's
  name, the override's variable), so a place added there fails it until the script looks there too.
