# ADR-0116: A declared working directory is resolved once, before its TaskGraph is located

## Status
Accepted (2026-12-02). Amends ADR-0115 ("Symlinked paths and the refusal drain").

## Context
`StateManager` holds the State File's parent to the strict no-follow rule: a path with a symlinked component is
refused as re-binding before any byte is read. That rule is right for a path the engine issued, such as a session
pointer's target. It was also being applied to paths the engine never chose.

A spawn may declare its own working directory. On Pi that is the item's `cwd`, then the batch's, then the session's
(`piSpawnCwd`); the engine uses it to find the graph that governs the spawn, because the graph that governs a
repository lives in that repository. The engine's TaskGraph finder (then findTaskGraphPathFrom) resolved that
directory lexically. A declared cwd reached through a symlink stayed a logical path, so the graph path built from it
had a symlinked ancestor and the parent capture failed with ELOOP. Task-execution registration blocked the batch
("cannot establish task graph authority"), its rollback blocked ("task graph … is unavailable"), and Pi's batch
observation saw two different graphs when one item named the repository through the symlink and another did not. It
bites on macOS, where `/tmp` and `/var/folders/…` are symlinks into `/private`, and anywhere a repository is reached
through a symlinked directory (`~/dev -> /data/dev`). It is a false refusal, not a hole: the engine failed closed
(loom#296).

ADR-0115 wrote that the strict rule "never misfires in production". That was true of the refusal drain it
described, whose path the write boundary itself opened, and not of a declared spawn cwd.

A declared cwd that resolved to the repository root failed; one in a subdirectory did not, because the graph was
then found at the repository root, which Git answers physically. A declared cwd that does not exist failed as a
crash of the Git probe ("git rev-parse could not start"), not as a named refusal.

The engine already had the right rule for its own configured bases: `resolveBaseDirectory` resolves a run base or
the subagent directory once, and everything below it is held to the strict rule (`readSessionPointerNoFollow`).

## Options Considered

1. **Resolve the declared directory once, at the boundary, into a branded type the locator requires, behind one
   entry point (chosen).**
   - Pros: the tolerance moves to one documented point, the same point every configured base already uses. The
     compiler proves no caller hands the locator an unresolved path, and one entry point proves every caller
     resolves the same way and refuses the same way. Every engine-owned component below the base (`.claude`,
     `state`, the leaf) stays under the no-follow rule.
   - Cons: callers handle a typed refusal instead of a thrown error.
2. **Resolve inside the finder, with no type.**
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
- `ResolvedBaseDirectory` (`engine/src/utils/no-follow-fs.ts`) is a branded path. Its brand key is a module-private
  `unique symbol`, so no other module can spell the type, and `resolveBaseDirectory` is its one minting point
  (`ensureResolvedBaseDirectory` and `resolveDeclaredWorkingDirectory` go through it). A test refuses a cast to it
  in any other production module.
- `resolveDeclaredWorkingDirectory` parses a caller- or harness-declared directory into one. It returns the
  repository's one Result shape, `DomainResult` from the orchestration kernel (utils may import the pure core). Its
  failure is the typed `UnresolvableWorkingDirectory` (`{ kind: "unresolvable-cwd", reason }`). The reason names the
  directory and the thrown cause, whose errno appears once, because a Node fs error message already opens with it
  ("declared working directory … cannot be resolved: ENOENT: no such file or directory, realpath '…'"). It never falls
  back to the logical path.
- **One entry point.** `locateDeclaredTaskGraph(declared)` (`engine/src/config.ts`) resolves the directory, then
  locates the graph from the resolved base. It returns `DomainResult<DeclaredTaskGraph, TaskGraphLocationRefusal>`:
  the base and the absolute graph path (the creation path when none exists), or one of two refusals on one
  channel, `unresolvable-cwd` or `git-unobservable` (Git cannot be observed for the repository holding the base).
  Nothing in it throws. The State File location rule it composes, `locateStateFile`, now returns the root probe's
  failure as a Result too, and the engine launcher's walk, which cannot fail, types its failure `never`. The
  finder below the entry point is private and still takes only a `ResolvedBaseDirectory`.
- Every caller asks the entry point, so one declared directory names one graph in every stage, and each maps the
  refusal at its own boundary:
  - `locateRuntimeTaskGraph` (behind `taskGraphPath()` and `TASK_GRAPH_PATH`) honours `LOOM_STATE_PATH`, else
    locates from `process.cwd()`. A process cwd that was removed (`process.cwd()` throws ENOENT) is an
    `unresolvable-cwd` refusal. `taskGraphPath()` throws a refusal at its boundary as one named error
    ("loom: cannot locate the TaskGraph: …"), so a removed cwd or an unobservable repository is never reported as
    no graph.
  - `registerTaskExecutionBatch` and `rollbackTaskExecutionRegistration` share `spawnTaskGraph`, which takes the
    runtime graph when no cwd is declared and the declared graph otherwise, on the same typed channel. Either
    refusal blocks both with its reason. Registration roots its repository baseline at the resolved base too, and
    rollback discards distill snapshots from it.
  - Pi's `observeSpawnBatchGraph` returns `DomainResult<SpawnBatchGraph, SpawnBatchGraphRefusal>`: an observed graph
    (`runtime` or `spawn`), or a refusal (`diverged`, `unresolvable-cwd`, `git-unobservable`). `prepareSpawnBatch`
    blocks every refusal by its reason and matches the observed graph exhaustively, so a new variant cannot fall
    through as the runtime graph. Items that name one repository through different spellings observe one graph.
- `resolveRepositoryRoot` (`engine/src/utils/git.ts`) returns a `ResolvedBaseDirectory`. It resolves
  `CLAUDE_PROJECT_DIR` through the same parse, and parses Git's own `--show-toplevel` answer through it too. Its
  roots reach `inspectRepositoryPath`, which refuses a root that is not canonical, so a symlinked project directory
  refused every reviewed-workspace and lint-wave-gate read. A root that cannot be resolved is named on stderr and
  answers none, as a failed `git rev-parse` already did.
- Pi's write grant resolves the spawn cwd once with `resolveBaseDirectory` instead of a private `realpath` wrapper.
  It stores that physical cwd, and normalizes every scope dir against it. Before, a scope dir was normalized
  against the cwd as spelled while the guarded-state and cwd-or-ancestor checks compared physical paths, so a
  spawn that named its cwd through a symlink could be granted `.` (the whole project) unchecked.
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
| `locateRuntimeTaskGraph` → `taskGraphPath()`, `TASK_GRAPH_PATH`, every helper's `statePath` | `process.cwd()` | physical already; now through `locateDeclaredTaskGraph`, and a removed cwd is a named refusal |
| `registerTaskExecutionBatch`, `rollbackTaskExecutionRegistration` | spawn's declared cwd (Pi `piSpawnCwd`) | fixed: one typed channel in `spawnTaskGraph` |
| `observeSpawnBatchGraph` (Pi) | each item's cwd, the batch cwd, `ctx.cwd` | fixed: through `locateDeclaredTaskGraph`; every refusal refuses the batch |
| `renderTaskImplementationBrief`, Pi write grant `taskGraphPath`, Pi pointer binding | the observed graph path | fixed transitively: the observation is canonical |
| `issuePiWriteGrant`, `consumePiWriteGrant` | spawn cwd, child `ctx.cwd` | already resolved; now through `resolveBaseDirectory`, and scope dirs normalize against it |
| `resolveRepositoryRoot` → `repositoryRoot()`, `inspectRepositoryPath` | `CLAUDE_PROJECT_DIR`, `git rev-parse` | fixed: resolved through the shared parse, returned branded |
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
- A declared cwd that does not exist, or whose repository Git cannot observe, is refused by name at registration,
  at rollback and at Pi's observation, instead of surfacing as a Git probe crash or a thrown error.
- The invariant that one declared directory names one graph lives in one function, pinned once
  (`locateDeclaredTaskGraph` in `spawn-graph-observation.test.ts`), not kept by three callers agreeing.
- A new caller cannot locate a graph without going through the entry point or minting a base through
  `resolveBaseDirectory`.
- Paths the engine records from a declared cwd (the graph path in a write grant, its scope dirs, a pointer, a brief)
  are spelled physically, so two spellings of one repository no longer look like two graphs.
- `inspectRepositoryPath` still takes a plain root and re-checks it: its roots also come from `repositoryContext`
  and from callers' own resolution, so requiring the brand there is a wider change than this one.
