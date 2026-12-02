# ADR-0116: A declared working directory is resolved once, before its TaskGraph is located

## Status
Accepted (2026-12-02). Amends ADR-0115 ("Symlinked paths and the refusal drain").

## Context
`StateManager` holds the State File's parent to the strict no-follow rule: a path with a symlinked component is
refused as re-binding before any byte is read. That rule is right for a path the engine issued, such as a session
pointer's target. It was also being applied to paths the engine never chose.

A spawn may declare its own working directory. On Pi that is the item's `cwd`, then the batch's, then the session's
(`piSpawnCwd`); the engine uses it to find the graph that governs the spawn, because the graph that governs a
repository lives in that repository. `findTaskGraphPathFrom` resolved that directory lexically. A declared cwd
reached through a symlink stayed a logical path, so the graph path built from it had a symlinked ancestor and the
parent capture failed with ELOOP. Task-execution registration blocked the batch ("cannot establish task graph
authority"), its rollback blocked ("task graph … is unavailable"), and Pi's batch observation saw two different
graphs when one item named the repository through the symlink and another did not. It bites on macOS, where `/tmp`
and `/var/folders/…` are symlinks into `/private`, and anywhere a repository is reached through a symlinked
directory (`~/dev -> /data/dev`). It is a false refusal, not a hole: the engine failed closed (loom#296).

ADR-0115 wrote that the strict rule "never misfires in production". That was true of the refusal drain it
described, whose path the write boundary itself opened, and not of a declared spawn cwd.

A declared cwd that resolved to the repository root failed; one in a subdirectory did not, because the graph was
then found at the repository root, which Git answers physically. A declared cwd that does not exist failed as a
crash of the Git probe ("git rev-parse could not start"), not as a named refusal.

The engine already had the right rule for its own configured bases: `resolveBaseDirectory` resolves a run base or
the subagent directory once, and everything below it is held to the strict rule (`readSessionPointerNoFollow`).

## Options Considered

1. **Resolve the declared directory once, at the boundary, into a branded type the locator requires (chosen).**
   - Pros: the tolerance moves to one documented point, the same point every configured base already uses. The
     compiler proves no caller hands the locator an unresolved path. Every engine-owned component below the base
     (`.claude`, `state`, the leaf) stays under the no-follow rule.
   - Cons: every caller of the locator must parse first; three do.
2. **Resolve inside `findTaskGraphPathFrom`.**
   - Pros: no caller changes.
   - Cons: the invariant lives in a comment, and the caller cannot reuse the resolved base for its other work
     (the repository baseline, the distill snapshot store), so one registration would read two spellings of the
     same repository.
3. **Relax `StateManager` to follow symlinks in the graph's ancestors.**
   - Cons: removes the protection the rule exists for. A symlinked `.claude` or `state` directory would re-bind
     the State File.
4. **Resolve the whole State File path (`realpath` of the graph).**
   - Cons: the same as 3: resolving every component tolerates a symlink the engine owns.

## Decision
- `ResolvedBaseDirectory` (`engine/src/utils/no-follow-fs.ts`) is a branded path that only `resolveBaseDirectory`
  and `ensureResolvedBaseDirectory` mint. `resolveDeclaredWorkingDirectory` parses a caller- or harness-declared
  directory into one: a `{ ok, value }` on success, and on failure a `{ ok: false, error }` naming the directory and
  its errno ("declared working directory … cannot be resolved (ENOENT): …"). It never falls back to the logical
  path.
- `findTaskGraphPathFrom(cwd: ResolvedBaseDirectory)` takes only a resolved base. Its three callers:
  - `findTaskGraphPath` (behind `taskGraphPath()` and `TASK_GRAPH_PATH`) resolves `process.cwd()`, which is already
    physical.
  - `registerTaskExecutionBatch` and `rollbackTaskExecutionRegistration` resolve the declared `spawnCwd` through one
    shared function, `spawnTaskGraph`, so the same declared cwd names the same graph for both. Registration roots
    its repository baseline at the resolved base too, and rollback discards distill snapshots from it. A cwd that
    cannot be resolved blocks both, with the parse error in the message.
  - Pi's `observeSpawnBatchGraph` resolves each item's cwd. A cwd that cannot be resolved is a new observation,
    `unresolvable-cwd`, which `prepareSpawnBatch` refuses as it refuses `diverged`. Items that name one repository
    through different spellings now observe one graph.
- `resolveRepositoryRoot` (`engine/src/utils/git.ts`) resolves `CLAUDE_PROJECT_DIR` through the same parse. Its
  roots reach `inspectRepositoryPath`, which refuses a root that is not canonical, so a symlinked project directory
  refused every reviewed-workspace and lint-wave-gate read. An unresolvable `CLAUDE_PROJECT_DIR` is named on stderr
  and returns no root, as a failed `git rev-parse` already did.
- Pi's write grant resolves its cwd with `resolveBaseDirectory` instead of a private `realpath` wrapper.
- What stays strict:
  - Every component below a resolved base. A symlinked `.claude` or `state` directory inside the repository is
    still refused, whatever spelling of the cwd led there.
  - `LOOM_STATE_PATH`. The override names the State File itself, not a base; resolving its directory would leave
    the no-follow rule covering only the leaf. An override through a symlink is still refused, as
    `task-execution-attempt-registration.test.ts` pins.
  - Session pointers. The engine writes them, with a target `bindSessionTaskGraphPointer` already resolved.

## Callers audited
Every path that reaches a TaskGraph locator, `StateManager`, or a strict root check from a caller or a harness:

| Caller | Path source | Verdict |
| --- | --- | --- |
| `findTaskGraphPath` → `taskGraphPath()`, `TASK_GRAPH_PATH`, every helper's `statePath` | `process.cwd()` | physical already; now typed through `resolveBaseDirectory` |
| `registerTaskExecutionBatch`, `rollbackTaskExecutionRegistration` | spawn's declared cwd (Pi `piSpawnCwd`) | fixed: resolved once in `spawnTaskGraph` |
| `observeSpawnBatchGraph` (Pi) | each item's cwd, the batch cwd, `ctx.cwd` | fixed: resolved per item, unresolvable refuses |
| `renderTaskImplementationBrief`, Pi write grant `taskGraphPath`, Pi pointer binding | the observed graph path | fixed transitively: the observation is canonical |
| `issuePiWriteGrant`, `consumePiWriteGrant` | spawn cwd, child `ctx.cwd` | already resolved; now through `resolveBaseDirectory` |
| `resolveRepositoryRoot` → `repositoryRoot()`, `inspectRepositoryPath` | `CLAUDE_PROJECT_DIR` | fixed: resolved through the shared parse |
| `repositoryContext(cwd)` | spawn cwd, `CLAUDE_PROJECT_DIR`, `process.cwd()` | unchanged: Git answers the root physically |
| `launchTaskGraphPath` (engine launcher) | `process.cwd()` | unchanged: physical, and it reads with `readFileSync`, not a no-follow reader |
| `observeSubagentAuthorityContext` (Claude hook stdin `cwd`, Pi `ctx.cwd`) | hook input | unchanged: already canonicalised (`canonicalCwd`) |
| `block-direct-edits` (hook stdin `cwd`, `CLAUDE_PROJECT_DIR`) | hook input | unchanged: already canonicalised (`canonicalEditTargets`, `canonicalWritePath`) |
| `rules-gate` `filesystemPorts`, `lint-coverage`, `type-diagnostics` | hook input, Pi `ctx.cwd` | unchanged: `realpath` or following reads, no strict reader |
| `agent-transcript-path` | `CLAUDE_PROJECT_DIR` | unchanged: already `realpath`s it |
| `LOOM_STATE_PATH` | operator override | deliberately strict, see above |

## Consequences
- A spawn whose declared cwd is reached through a symlink registers and rolls back against the canonical graph, on
  macOS and on a symlinked checkout.
- A symlink below the resolved base is still refused, so the no-follow rule protects exactly the components the
  engine owns.
- A declared cwd that does not exist is refused by name, at registration, at rollback and at Pi's observation,
  instead of surfacing as a Git probe crash.
- A new caller of `findTaskGraphPathFrom` cannot compile without resolving its directory first.
- Paths the engine records from a declared cwd (the graph path in a write grant, a pointer, a brief) are spelled
  physically, so two spellings of one repository no longer look like two graphs.
