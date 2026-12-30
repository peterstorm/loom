# ADR-0115: A pinned TaskGraph runs its materialized engine

## Status
Accepted (2026-12-01) for Claude Code. Amended by ADR-0121, which settles Pi by refusing a checkout move rather than
pinning Pi children; see Open questions. Extends the engine revision pin (loom#198, Cause 4; #205), which has no ADR
of its own. Amended by
[ADR-0116](ADR-0116-a-declared-working-directory-is-resolved-once-before-its-taskgraph-is-located.md) (2026-12-02):
the strict no-follow rule did misfire in production, on a spawn's declared working directory, which is now resolved
once before its TaskGraph is located.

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
- `StateManager` throws the refusal as an `EngineRevisionRefusedError`, which carries it as data
  (`engine-revision-refusal.ts`). Handlers between the write boundary and the hook boundary often catch that throw
  and turn it into a message, a block or a fail-open note, so the throw alone does not reach the boundary.
- `cli-main.ts` therefore runs every handler inside a refusal scope (`collectEngineRevisionRefusals`, built on
  `AsyncLocalStorage`). The scope returns the handler's outcome together with every refusal raised while it ran,
  caught on the way or not. After every harness hook, whether its handler returned or threw, `cli-main.ts` publishes
  those refusals as `EngineRevisionRefusalNote`s through the existing stop-check note channel (#121), and only then
  reports the hook's result or failure. The note is a sidecar in the subagent directory, keyed
  engine-revision.agent-&lt;agent id&gt;, or engine-revision.orchestrator for the parent's own hooks
  (`engineRevisionRefusalNotePath`). Each key holds only its latest note: one note per Agent, the latest winning.
  - Helpers are skipped, because their caller already reads the refusal on stderr.
  - A note that cannot be kept, or a fault while keeping one, is named on stderr. The exit code is the hook's own.
- The note records:
  - the hook and the agent;
  - the State File;
  - both revisions;
  - what the hook could see of the pinned engine's materialized copy: off, absent, present, or a store that cannot
    be named.
- `surface-stop-check-notes` already drains notes into the orchestrator's next Task/Agent result. It now also drains
  refusal notes and renders them under the heading that begins "Loom refused to write the TaskGraph", with:
  - each refusal, naming both revisions;
  - the exact `adopt-engine-revision` command for the package the invocation entered (`LOOM_ENGINE_LAUNCHER_ROOT`;
    see below). When no command can be built on that root, the block says so and why, and never prints the running
    package's command in its place: an adoption moves the graph to the engine it is run from (amended 2026-12-30);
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
2. The refused stop's cleanup removed the agent's sidecar and roster line, so its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` once its start window has passed and no implementation agent on the graph could still be serving it, with that reason recorded. (As written,
   this step waited a fixed 10 minutes and for no agent to be active; [ADR-0123](ADR-0123-a-reservation-is-reclaimed-only-when-its-agent-is-proven-gone.md) replaced that rule.)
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
  1. finds the governing Claude Code State File by the rule the engine's `locateDeclaredTaskGraph` uses
     (`locateStateFile`): `LOOM_STATE_PATH` alone when it is set, else the canonical path; the candidate under the
     working directory, else the one at the root of its repository, found by walking up to `.git` without spawning
     Git. A candidate it cannot read counts as present, as it does for the engine;
  2. reads the graph's pin;
  3. if a complete copy of the pinned revision exists, loads `<copy>/engine/src/cli-main.ts` with a dynamic import,
     in this process. stdin, argv and the exit code are then that engine's.

  The launcher runs its own engine instead in these cases:

  | Case | Reason | Why, and what it says |
  |---|---|---|
  | Pi | `pi` | Pi loads the engine in process (see Open questions) |
  | A store that cannot be named | `store-unnamed` | — |
  | `LOOM_ENGINE_STORE=off` | `store-off` | Materialization is switched off |
  | `adopt-engine-revision` | `adoption` | It moves the graph to the engine it was invoked from |
  | No governing graph | `no-graph` | — |
  | No pin, or an unreadable graph | `unpinned` | — |
  | The launcher is the pinned copy itself | `is-pinned-copy` | — |
  | Choosing failed: the environment, the working directory or a probe threw | `launch-fault` | It names the cause on stderr |
  | A pinned graph whose copy is missing | — | It says so on stderr |
  | A copy that fails to load | — | It names the error and falls back |

  The reasons are decided in the order listed, and the graph is read only when none before `no-graph` decided
  (`launchTarget` takes the pin as a thunk).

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
  package root. The launcher therefore never redirects Pi, and a Pi run keeps refusing writes from another engine; how
  that refusal reaches the Pi parent is recorded under Review follow-up. Pinning Pi needs one of these:
  - the external subagent extension, so each Pi child loads its pinned copy;
  - or a Pi install that loads Loom from the store rather than from the checkout.

  Both are a change in how Loom is installed under Pi, which is the user's decision.

  **Decided (2026-12-02): refuse on a move; pinning Pi children is declined for now.** The user chose not to change
  how Pi loads Loom: children keep loading the checkout, Loom does not load from the store, and the subagent
  extension does not change. Both pinning routes above change the Pi install, and the extension's runtime handshake
  binds its own package root, so the parent and every child would have to agree on one store copy. Instead,
  ADR-0121 enforces "one run, one revision" at the engine: every child of a Pi batch is judged at dispatch against
  the batch's Admission Revision. On a move, the child and every later child of the batch are refused before launch
  with one named Checkout Move, and their attempts and issued requests stay retriable. Pinning Pi children remains
  open as a later install change; ADR-0121 does not close it off.
- **Markdown that Claude Code reads from the plugin path.** Agents, skills, commands and the hook manifest are read
  by Claude Code from the plugin checkout, not by the engine. A pinned run therefore mixes the pinned engine with the
  checkout's current agent and skill text. The engine's own reads of `agents/`, `rules/` and `skills/` come from its
  copy. Pinning the markdown too would mean pointing the plugin path itself at a revision, which is the user's
  install choice.

  **Decided (2026-12-02): the plugin path stays on the live checkout, and the mixed-revision limit is accepted.**
  Claude Code keeps reading agents, skills, commands and the hook manifest from the checkout. A pinned run can
  therefore pair its pinned engine with newer markdown until it adopts. The engine's own judgements (rosters,
  contracts, the agent catalog it parses) still come from its copy, so a markdown change cannot move what the engine
  enforces. It can only change the prose a model reads. Adopting the running engine realigns the two.
- **A session pointer that names another repository.** A hook resolves its graph from the session pointer named by
  its stdin. The launcher reads only the environment and the working directory, because reading stdin first would
  take it from whichever engine runs. When the two name different graphs, the launcher may choose the wrong copy.

## Review follow-up (2026-12-01)
The review of this change (rf-245-2) raised advisories that were all accepted. These decisions amend the sections
above.

- **A launch fault is its own reason.** Anything that throws while the launcher chooses an engine (reading the
  environment, the working directory, a probe) is the `launch-fault` own-engine reason, carrying its cause.
  `cli.ts` prints it on stderr (`launchNotice`) and runs its own engine. It is never reported as `no-graph`, which
  earlier hid such faults as "nothing pinned".
- **The refusal reaches the boundary as a value.** The process-global record of refusals is gone. The write boundary
  throws a typed `EngineRevisionRefusedError`, and the hook boundary's refusal scope (`collectEngineRevisionRefusals`)
  collects every refusal raised inside it, including those a handler swallowed. A refusal raised outside a scope is
  only the error its caller sees, so a long-lived process (Pi, a test run) accumulates nothing. `cli-main.ts`
  publishes the notes before it rethrows a handler's failure, so its top-level catch only prints the error and exits
  with the route's failure code; nothing in it can throw first.
- **Pi.** Pi opens no refusal scope and publishes no refusal note. Its refusals reach the parent model in-band
  instead:
  - Pi settles a subagent's result in process. A refused settlement write becomes a processing error, and
    `piStopResponse` returns the parent's tool result as an error that holds the full refusal text, with both
    revisions and the `adopt-engine-revision` command.
  - A refused reservation at spawn time propagates out of the spawn hook with the same text, so Pi refuses the spawn.
  - A helper the Pi model runs goes through `cli.ts`, which runs its own engine on Pi, and prints the refusal on
    stderr, as on Claude Code.
- **The sidecar is a tagged union.** Every stop-check channel sidecar carries a `kind`: a stop-check note, or
  `engine-revision-refused`. `parseSidecarNote` parses by the tag, and an unknown tag is a fault. A sidecar written
  before the tag existed has none and is read as a stop-check note. The refusal key now has a "." after
  engine-revision, which no Agent's key can hold (`sidecarKey`), so no Agent's stop-check note can share a refusal
  note's name. The note's parse rejects a "mismatch" whose two revisions are equal.
- **One State File location rule.** `core/state-file-location.ts` holds the rule both the engine
  (`locateDeclaredTaskGraph` in `config.ts`) and the launcher (`launchTaskGraphPath`) use: `stateFileCandidates` (the
  override alone; else Pi's path then the Claude-compatible one on Pi; else Claude Code's), and `locateStateFile` over
  injected probes (the first candidate present under the working directory, else at the repository root, else none).
  Earlier the engine counted an unreadable candidate as present and the launcher counted it as absent. Both now count
  it as present (fail closed): only ENOENT is absence. The probes still differ in one way. The engine finds the
  repository root with `git rev-parse`, and the launcher by walking up to the nearest `.git`, since it must not spawn
  Git before the engine loads. A property test in `engine-launch.test.ts` checks that both pick the same State File
  over generated repository trees. Git answers the root physically and the launcher walks the working directory it
  is given, so through a symlinked ancestor the two can spell the path differently. They still name the same file,
  which a test checks with a symlinked working directory. `cli.ts` passes `process.cwd()`, which is already physical.
- **Symlinked paths and the refusal drain (macOS CI).** `StateManager` holds the State File's parent to the strict
  no-follow rule: a path with a symlinked ancestor is refused as re-binding before any byte is read. This rule predates
  this ADR and stays. The refusal drain's `graphPinAt` reads through `StateManager`, so a symlinked path is
  `unreadable` and its note is held, never dropped. This never misfires in production. A refusal's `statePath` is the
  path the write boundary itself opened under the same rule, and a refusal is raised only after that rule passed.
  The graph tests had built their paths under `tmpdir()`, which on macOS sits behind `/var` → `/private/var`. They
  now build canonical paths, as the State File tests do, and tests with a symlinked directory pin both halves of the
  rule on every OS.
- **One store observation module.** `engine-store-observation.ts` is the one reader of a copy's marker
  (`isMaterialized`), the one keeper of its last-use clock (`refreshLastUse`, throttled to once an hour), and the one
  reader of the store's entries for retirement (`storeEntries`). The launcher, the materializer and the refusal notes
  all observe the store through it. It imports only the pure core and node builtins, as the launcher requires.
- **The early exits are stated once.** `launchTarget` takes the pin as a thunk and decides every reason in one
  order. The launcher no longer repeats the Pi, store and adoption checks before reading the graph.
  The write boundary then refuses, visibly, and nothing is written.
