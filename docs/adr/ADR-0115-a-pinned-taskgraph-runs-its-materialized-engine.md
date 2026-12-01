# ADR-0115: A pinned TaskGraph runs its materialized engine

## Status
Accepted (2026-12-01) for Claude Code. Pi is left open; see Open questions. Extends the engine revision pin
(loom#198, Cause 4; #205), which has no ADR of its own.

## Context
Population pins a TaskGraph to the content-addressed runtime revision of the engine that populated it
(`engine_revision`). The State File's one write boundary, `StateManager`, refuses to persist a graph pinned to any
other revision. `helper orchestration adopt-engine-revision --reason` is the audited way to move the pin.

The plugin path is a checkout that moves. Each hook shim runs `bun engine/src/cli.ts` from that checkout, so a pull,
merge or branch switch changes the engine every live orchestration's hooks run, at once. The pin turns that drift
into refusals, and loom#245 showed the two problems that remain:

1. **The refusal was invisible to the orchestrator.** A refused SubagentStop wrote its error to the operator's
   terminal and nothing else. It settled nothing: the Task's attempt stayed reserved and the agent's work was not
   recorded. The orchestrating model saw an ordinary Agent result, so it went on dispatching into a run whose every
   settlement would fail the same way.
2. **The pin can only refuse.** It cannot run the engine it names. Every pull of the dev checkout broke every live
   orchestration until each one adopted the new engine, even when the orchestration had no reason to change engines.

## Decision

### Part 1: a refusal is a note to the orchestrator
- `engineRevisionMismatch(state, running)` turns the refusal into data, `{ pinned, running }`.
  `renderEngineRevisionWriteRefusal` keeps the refusal text as it was.
- `StateManager` records each refusal in a record scoped to its process (`engine-revision-refusal-record.ts`) before
  it throws.
- After every harness hook, whether its handler returned or threw, `cli-main.ts` takes the recorded refusals. It
  publishes one `EngineRevisionRefusalNote` per refusal through the existing stop-check note channel (#121). The note
  is a sidecar in the subagent directory, keyed engine-revision-&lt;agent id&gt;, or engine-revision-orchestrator for
  the parent's own hooks (`engineRevisionRefusalNotePath`), so each key holds only its latest note.
  - Helpers are skipped, because their caller already reads the refusal on stderr.
  - A note that cannot be kept is named on stderr.
- The note records:
  - the hook and the agent;
  - the State File;
  - both revisions;
  - what the hook could see of the pinned engine's materialized copy: off, absent, present, or a store that cannot
    be named.
- `surface-stop-check-notes` already drains notes into the orchestrator's next Task/Agent result. It now also drains
  refusal notes and renders them under "Engine revision refused", with:
  - each refusal, naming both revisions;
  - the exact `adopt-engine-revision` command for the package the invocation entered (`LOOM_ENGINE_LAUNCHER_ROOT`;
    see below);
  - what a refused SubagentStop leaves behind.
- A note whose graph is no longer pinned at the refused revision is dropped when it is drained, because the
  recovery has already been made.

**A refused settlement is not kept for retry.** The task asked for the settlement to be retried if that could be
done cleanly. It cannot. Adoption requires that no subagent is active, and the settlement's input is the finished
agent's transcript and capabilities. Those cannot be carried safely across an adoption that has to wait until that
agent is gone. Replaying an old SubagentStop under a different engine would also judge the attempt by rules it was not
dispatched under, which is the drift the pin exists to stop. So the recovery stays as it was, and the note now states
it:

1. Adopt the running engine, or restore the pinned one.
2. The Task's reservation is reclaimed `RESERVATION_GRACE_MS` (10 minutes) after it was taken, once no agent is
   active.
3. Dispatch the Task again from its brief.

### Part 2: a pinned graph's hooks run its pinned engine (Claude Code)
- **Engine store.** The store directory is, in order of precedence:
  - `LOOM_ENGINE_STORE` (an absolute path, or `off`);
  - `$XDG_CACHE_HOME/loom/engines`;
  - `~/.cache/loom/engines`.

  A relative path is refused. Each revision's copy lives at `<store>/<64 hex digits>`. A copy is complete exactly when
  its marker `.loom-engine-revision` exists and names that revision.
- **Materialization** (`engine-materialization.ts`) runs right after population pins a graph, and after every
  `adopt-engine-revision`, including a repeat on an already-pinned graph. Adopting again is therefore how a graph
  pinned before this change gets its copy. Materialization:
  - copies the package into `.staging-<hex>-<pid>-<uuid>`, leaving out `.git`, `.claude`, `.loom` and `.pi`
    (harness state);
  - hardlinks every `node_modules` file, copying instead on EXDEV, EPERM or EMLINK, and recreates symlinks;
  - proves that `captureLoomRuntimeIdentity(copy).revision` is the pinned revision;
  - writes the marker last, read-only and exclusive;
  - publishes the copy with one `rename`.

  A copy is therefore never visible half-made. If two materializations of the same revision race, the one that
  publishes first wins, and the loser reuses its copy. A copy that is already present is reused. Every fault is a
  `failed` outcome naming its cause. Population and adoption print a notice naming where the graph's hooks run, or
  why they do not run a copy. Materialization refuses a store inside the package, and a package inside the store.
- **Launcher.** `engine/src/cli.ts` is now a launcher. It imports only `engine-launch.ts` (core and node builtins);
  the routed CLI moved to `cli-main.ts`. Before any other engine module loads, the launcher:
  1. finds the governing Claude Code State File the way the engine's `findTaskGraphPathFrom` does: an existing
     `LOOM_STATE_PATH`; else the State File under the working directory; else the one at the root of its repository,
     found by walking up to `.git` without spawning Git;
  2. reads the graph's pin;
  3. if a complete copy of the pinned revision exists, loads `<copy>/engine/src/cli-main.ts` with a dynamic import,
     in this process. stdin, argv and the exit code are then that engine's.

  The launcher runs its own engine instead in these cases:

  | Case | Why, and what it says |
  |---|---|
  | Pi | Pi loads the engine in process (see Open questions) |
  | `LOOM_ENGINE_STORE=off` | Materialization is switched off |
  | A store that cannot be named | — |
  | `adopt-engine-revision` | It moves the graph to the engine it was invoked from |
  | No graph, no pin, or an unreadable graph | — |
  | The launcher is the pinned copy itself | — |
  | A pinned graph whose copy is missing | It says so on stderr |
  | A copy that fails to load | It names the error and falls back |

  In every one of these cases the write boundary still refuses a graph pinned to another revision, and Part 1 makes
  that refusal visible. The launcher never runs a third engine.

  The launcher exports `LOOM_ENGINE_LAUNCHER_ROOT`, the root of the package it was entered from, so the engine
  that runs prints the adoption command against that package, the plugin checkout, rather than against the copy.
- **Retention.** The marker's mtime records the copy's last use. A launch refreshes it at most once an hour. Each
  materialization then removes:
  - copies unused for 14 days, except the copy it serves;
  - staging directories older than an hour.

  Anything else in the store is left alone. A live orchestration's copy is used by every hook, so it stays fresh.
- **Tests never touch a global store.** `tests/setup/isolated-home.ts` removes `XDG_CACHE_HOME` and sets
  `LOOM_ENGINE_STORE=off`. Store tests name their own temp directory.

The effect: a pull in the plugin checkout reaches only new orchestrations, and those that adopt.

## Options Considered
1. **Launcher plus content-addressed store, materialized at pin time (chosen).** The pin already names a content
   address, so the store needs no index. Lookup is one file read and one marker read. Copies are immutable once
   published. Hardlinked dependencies keep a copy small.
   - Cons: a copy per revision on disk, and one copy per adoption.
   - Cons: the launcher itself still runs from the moving checkout. It is kept small and pure-core so that its
     contract stays stable.
2. **Materialize lazily, on the first hook that finds a pin with no copy.** Rejected. By then the checkout may
   already hold another revision, and copying it under the pinned name is exactly the silent wrong engine this
   must prevent. The revision check would refuse the copy anyway, so the only point at which a copy can be correct is
   when the pin is written.
3. **`git worktree add <pinned commit>`.** Rejected. The pin is a content hash of the runtime domain, not a commit.
   An install can be a plain directory. A worktree also shares `.git` with a checkout other sessions mutate.
4. **Spawn a child `bun` for the pinned copy.** Rejected in favour of an in-process dynamic import, which keeps
   stdin and the exit code as they are and adds no second process to every hook.
5. **Keep refusing, and only make it visible (Part 1 alone).** Rejected as the whole answer: every pull still breaks
   every live run.

## Consequences
- A pull of the dev checkout no longer breaks live orchestrations that have a copy. Their hooks run the pinned engine
  until they adopt.
- Graphs pinned before this change have no copy. They keep the current behaviour: the launcher says the copy is
  missing, the write is refused, and the refusal note reaches the orchestrator. `adopt-engine-revision` (again, if
  already on the running engine) materializes the copy.
- The store costs disk: source per revision, with `node_modules` hardlinked where the filesystem allows. Retention
  bounds it to revisions in use within the last 14 days.
- `cli.ts` keeps its path, so the hook shims, `LOOM_COMMANDS` and every documented command are unchanged.
  `cli-main.ts` is the routed CLI.

## Open questions (for the user)
- **Pi (#226).** Pi's extension loads the engine in process from its load root, and its runtime handshake binds that
  package root. The launcher therefore never redirects Pi, and a Pi run keeps the refuse-and-note behaviour. Pinning
  Pi needs one of these:
  - the external subagent extension, so each Pi child loads its pinned copy;
  - or a Pi install that loads Loom from the store rather than from the checkout.

  Both are a change in how Loom is installed under Pi, which is the user's decision.
- **Markdown that Claude Code reads from the plugin path.** Agents, skills, commands and the hook manifest are read
  by Claude Code from the plugin checkout, not by the engine. A pinned run therefore mixes the pinned engine with the
  checkout's current agent and skill text. The engine's own reads of `agents/`, `rules/` and `skills/` come from its
  copy. Pinning the markdown too would mean pointing the plugin path itself at a revision, which is the user's
  install choice.
- **A session pointer that names another repository.** A hook resolves its graph from the session pointer named by
  its stdin. The launcher reads only the environment and the working directory, because reading stdin first would
  take it from whichever engine runs. When the two name different graphs, the launcher may choose the wrong copy.
  The write boundary then refuses, visibly, and nothing is written.
