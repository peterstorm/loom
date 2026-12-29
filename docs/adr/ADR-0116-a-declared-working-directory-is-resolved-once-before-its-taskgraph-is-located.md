# ADR-0116: A declared working directory is resolved once, before its TaskGraph is located

## Status
Accepted (2026-12-02). Amends ADR-0115 ("Symlinked paths and the refusal drain"). "Comparing supplied paths" was
added the same day, after macOS CI on PR #303, and extended to settlement after review ("Settlement", below).
Amended by [ADR-0220](ADR-0220-a-hook-script-only-rules-a-taskgraph-out.md): with no declared directory the graph's own
project is used, not `CLAUDE_PROJECT_DIR`.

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
  `unique symbol`, so no other module can spell the type. Its one minting point is the module-private
  `parseBaseDirectory`, which returns a Result. `resolveDeclaredWorkingDirectory` maps its failure to the typed
  refusal below; `resolveBaseDirectory` is that same Result unwrapped, rethrowing the underlying cause so callers that
  read its errno (ENOENT meaning "never written") keep it; `ensureResolvedBaseDirectory` goes through
  `resolveBaseDirectory`. A test refuses a cast to the type in any other production module.
- `resolveNamedBaseDirectory(path, role)` is that Result for a shell that must not throw: its failure is
  `NamedBaseFailure` (`absent` for ENOENT, `unresolvable` otherwise), with a reason naming the role, the path and the
  cause. It replaces every hand-rolled try/`resolveBaseDirectory`/catch/describe at a boundary. A State File's
  project root goes through `observeResolvedTaskGraphProjectBoundary` (`config.ts`), which observes the boundary and
  resolves its root once, on one string error channel, for settlement and reconciliation; the conformance and
  skeleton readers resolve theirs through `resolveNamedBaseDirectory` directly.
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
    rollback discards distill snapshots from it. With no declared cwd both use the graph's own project (ADR-0220).
  - Pi's `observeSpawnBatchGraph` returns `DomainResult<SpawnBatchGraph, SpawnBatchGraphRefusal>`: an observed graph
    (`runtime` or `spawn`), or a refusal (`diverged`, `unresolvable-cwd`, `git-unobservable`). `prepareSpawnBatch`
    blocks every refusal by its reason and matches the observed graph exhaustively, so a new variant cannot fall
    through as the runtime graph. Items that name one repository through different spellings observe one graph.
  - A Pi session's own graph is `sessionTaskGraphPath(ctx.cwd)` (loom#573): the declared graph of the session's
    directory, a refusal thrown as `taskGraphPath()` throws it. Pi can open a session of one project while its
    process runs in another, so nothing in `pi/` asks `taskGraphPath()`. The direct-edit check, the state-file
    guard, the resume text and `/loom-status` read it. A batch observed as `runtime` registers there, its rollback
    goes there, and `StateManager.fromLocalSession` falls back to it when the session has no pointer. Claude Code
    keeps `taskGraphPath()`: each of its hooks is a new process, started in the session's current directory. The
    scripts that start those processes only rule a graph out from there (ADR-0220).
- `resolveRepositoryRoot` (`engine/src/utils/git.ts`) returns a `ResolvedBaseDirectory`. It resolves
  `CLAUDE_PROJECT_DIR` through the same parse, and parses Git's own `--show-toplevel` answer through it too. Before,
  its roots reached `inspectRepositoryPath` unresolved, and its canonical-root re-check refused a symlinked project
  directory at every reviewed-workspace and lint-wave-gate read. A root that cannot be resolved is named on stderr and
  answers none, as a failed `git rev-parse` already did. `repositoryContext` parses Git's answer the same way, so its
  root is a `ResolvedBaseDirectory` too, and `CanonicalRepositoryRoot` (`workspace-digest`) is a
  `ResolvedBaseDirectory` whose spelling was already canonical.
- **A graph's project is observed once, from its State File** (loom#484). `observeGraphProject(statePath)`
  (`engine/src/orchestration/graph-project.ts`) answers the resolved root or a refusal that names the graph and the
  cause, and `locateInProject` places a recorded path in it. Population, `validate-task-graph --decompose-payload`,
  the decompose stop, `repair-task-graph`, `accept-plan-design-review`, `amend-spec`, `amend-spec-trace`, the
  implementation brief, `loom status` and the Wave Gate take plan, spec, verification manifest, proof boundary and
  Task files from that one value. Neither the process's directory nor `CLAUDE_PROJECT_DIR` is asked, so one decision
  cannot pair two repositories. Outside any repository the project is the directory the State File's place names.
  For the Wave Gate that is every entry point: the start (lint, runtime seams, settled code, carry and rosters), the
  review requests and their installation, readiness before and under the lock, the final lint, the restart, a completed
  Wave's reopening, an advisory's disposition and `lint-wave-gate`. `gateObserversIn` builds the plan, Lifecycle and
  reviewed-bytes readers of both the gate and `loom status`. An unknown project refuses each of them by name.
  `observeReviewedWorkspace` and `runFullTierWaveLint` require the resolved root: a default would let a gate resumed
  from another checkout compare the accepted reviews with that checkout's bytes and complete over an unreviewed edit.
  Because the manifest names commands Loom runs, population takes one there only from a canonical place
  (`<root>/.claude/state` or `<root>/.pi/state`) and refuses any other, wherever it runs.
- **Resolved once, typed.** Every reader that compares a repository path with its root takes the brand:
  `inspectRepositoryPath`, `canonicalRepositoryPaths`, `repositoryChangedPaths` and the repository change baseline,
  `resolveLintTargets`, `observeReviewedWorkspace`, the declared-artifact snapshot, the runtime baseline restore and
  the distill snapshot store (`DistillSnapshotPort<Root>`, `gitDistillSnapshots` over `ResolvedBaseDirectory`). None of
  them resolves again; the outermost shell resolves once, and the compiler follows every caller. `inspectRepositoryPath`
  keeps only its lstat check that the root is still a real directory.
- Pi's write grant resolves the spawn cwd once with `resolveDeclaredWorkingDirectory` instead of a private `realpath`
  wrapper. It stores that physical cwd, and normalizes every scope dir against it. Before, a scope dir was normalized
  against the cwd as spelled while the guarded-state and cwd-or-ancestor checks compared physical paths, so a
  spawn that named its cwd through a symlink could be granted `.` (the whole project) unchecked. Issue, consume and
  the scope check all mint through that one resolver, on one error channel. The stored cwd is JSON, so consumption
  re-mints it at the parse boundary and refuses a stored cwd that no longer resolves, or now resolves to a
  different path than the issuer stored; `ConsumedWriteGrant.cwd` and the scope check's grant cwd are typed
  `ResolvedBaseDirectory`.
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
| `registerTaskExecutionBatch`, `rollbackTaskExecutionRegistration` | spawn's declared cwd (Pi `piSpawnCwd`), else the graph's project (`CLAUDE_PROJECT_DIR` until ADR-0220) | fixed: one typed channel in `spawnTaskGraph` |
| `observeSpawnBatchGraph` (Pi) | each item's cwd, the batch cwd, `ctx.cwd` | fixed: through `locateDeclaredTaskGraph`; every refusal refuses the batch |
| `sessionTaskGraphPath` → Pi's tool-call guards, resume text, `/loom-status`, `StateManager.fromLocalSession` | `ctx.cwd` (the process's directory until loom#573) | fixed: through `locateDeclaredTaskGraph` |
| `renderTaskImplementationBrief`, Pi write grant `taskGraphPath`, Pi pointer binding | the observed graph path | fixed transitively: the observation is canonical |
| `issuePiWriteGrant`, `consumePiWriteGrant` | spawn cwd, child `ctx.cwd`, the stored grant cwd | already resolved; now through `resolveDeclaredWorkingDirectory`, scope dirs normalize against it, and the stored cwd is re-minted at consume |
| `resolveRepositoryRoot` → `repositoryRoot()`, `inspectRepositoryPath` | `CLAUDE_PROJECT_DIR`, `git rev-parse` | fixed: resolved through the shared parse, returned branded |
| `repositoryContext(cwd)` | spawn cwd, `CLAUDE_PROJECT_DIR`, `process.cwd()` | unchanged: Git answers the root physically |
| `launchTaskGraphPath` (engine launcher) | `process.cwd()` | unchanged: physical, and it reads with `readFileSync`, not a no-follow reader |
| `observeSubagentAuthorityContext` (Claude hook stdin `cwd`, Pi `ctx.cwd`) | hook input | unchanged: already canonicalised (`canonicalCwd`) |
| `block-direct-edits` (hook stdin `cwd`; the graph's project, `CLAUDE_PROJECT_DIR` until ADR-0220) | hook input | unchanged: already canonicalised (`canonicalEditTargets`, `canonicalWritePath`) |
| `rules-gate` `filesystemPorts`, `lint-coverage`, `type-diagnostics` | hook input, Pi `ctx.cwd` | unchanged: `realpath` or following reads, no strict reader |
| `agent-transcript-path` | `CLAUDE_PROJECT_DIR` | unchanged: already `realpath`s it |
| `LOOM_STATE_PATH` | operator override | deliberately strict, see above |

## Comparing supplied paths
Resolving a base once makes the base physical. A path that a caller, a marker or a harness supplies against it can
still spell the same directory logically, and a lexical containment check of a logical path against a physical base
refuses it. macOS CI found this first (PR #303, `verify (macos-15, unit-2-of-4)`): `resolveRepositoryRoot` now answers
`/private/var/folders/…`, while the test's `CLAUDE_PROJECT_DIR` and the `LOOM_CONTEXT_PATH` marker of a grandfathered
reviewer retry were spelled `/var/folders/…`. `anchoredRunDirectoryFromContextPath` then refused the engine's own
Run Directory ("context is not anchored to an in-repository Run Directory") and blocked the retry. A symlinked
checkout (`~/dev -> /data/dev`) fails the same way.

Rule: a supplied path is compared with a resolved base in the base's spelling, and only the spelling changes.
- `respellOntoRoot` (`core/repository-path.ts`, pure) resolves the path lexically, against the root when relative,
  so `..` collapses as `parseRepositoryPath` collapses it. A path already at or under the root is returned as
  resolved (absolute, `..` collapsed), and the filesystem is never asked. Otherwise each leading prefix is asked,
  shallowest first, whether it names the root, and the first that does is replaced by the root; every component below
  it is kept as supplied. A symlink further down that also leads to the root is a component below the root, never its
  spelling. It returns `DomainResult<string, E>`, the plain re-spelled path: its probe is injected, so it cannot
  prove the probe was physical. A probe that cannot answer is the failure, returned as given.
- `respellOntoResolvedBase` (`utils/repository-path.ts`) asks whether a prefix resolves physically to the
  `ResolvedBaseDirectory`, and mints the `SameSpellingPath`: the root and the path in one spelling, a core brand whose
  one minting point is this shell function, because only there are the root a resolved base and the probe physical.
  A pure rule that compares the two (the grandfathered rescue's `anchoredRunDirectoryFromContextPath`) cannot be
  handed a pair spelled differently, and `repository-path.test.ts` refuses a cast to the brand in any other
  production module. Only ENOENT and ENOTDIR mean the prefix names nothing, so the path keeps its spelling and the
  containment check that follows refuses it. Any other errno is the typed `PrefixProbeFailure`
  (`prefix-unprobeable`), which every caller refuses by name, so the refusal points at the real cause rather than at
  containment. Before, every resolution failure read as "names nothing". The failure carries `reaches`, what the
  cause proves about the prefix: `nothing` for ELOOP and ENAMETOOLONG (no path through it resolves at all), `unknown`
  for anything else (EACCES, EIO: it could not be inspected, so it may still name the base).
- **One entry point for supplied paths.** `canonicalRepositoryPaths(base: ResolvedBaseDirectory, …)` is the only way a
  list of repository paths is parsed against a resolved base. It spells each path on the base first
  (`spellSuppliedOnBase`: an absolute path is re-spelled, a relative one is already spelled against the base and is
  parsed as given, so a `..` that leaves the base stays outside it), then parses them lexically. A probe failure
  throws, naming `label[index]` and the prefix. A path already in the base's spelling is never probed, so engine-issued
  paths (Git's answers, the State File path) go through it at no filesystem cost.
- **One anchoring composition for markers.** `anchorMarkerPathOnBase(base, marker, label, anchor)` re-spells the
  marker, applies the pure `anchor` rule to the `SameSpellingPath`, and refuses an anchored path reached through a
  symlink below the base (`inspectRepositoryPath`). Its failure is `MarkerAnchorRefusal`: `prefix-unprobeable`,
  `unanchored` or `indirect`. `describeMarkerAnchorRefusal(refusal, refused)` describes each fully: the caller's
  refused context, then the cause when the refusal has one.
- Containment and the no-follow rule are unchanged and run after the re-spelling, on one spelling. A path that leaves
  the root through `..` stays outside it. A symlink below the root stays a component, and the no-follow walk
  (`inspectRepositoryPath`) refuses it. A symlink to a directory below the root is not a spelling of the root.

Sites audited: every consumer of `resolveRepositoryRoot`, `locateDeclaredTaskGraph` and `resolveBaseDirectory` as this
ADR changed them, and every caller that compares a Task-, Agent- or transcript-supplied path with a repository root.

| Site | Base | Supplied path | Verdict |
| --- | --- | --- | --- |
| grandfathered model rescue (`validate-agent-model`, `anchoredRunDirectory`) | `resolveRepositoryRoot` | the spawn's `LOOM_CONTEXT_PATH` marker | fixed: through `anchorMarkerPathOnBase`, so it is re-spelled onto the root, then anchored, and the anchored Run Directory must be reached through no symlink below the root. Before, a symlinked run or layout directory carried the rescue's reads to a forged authority outside the repository. A probe failure is named in the refusal. The reads of `requests/*.json` are unchanged. |
| `resolveLintTargets` (`lint-wave-gate`) | the State File's project, resolved (`repositoryRoot()` until loom#484); a settlement's own attempt root | a Task's `files_modified`, a file or a declared directory | fixed: through `canonicalRepositoryPaths` against the resolved root; a directory is listed under its re-spelled path |
| `observeReviewedWorkspace` (`reviewed-workspace`) | the State File's project, resolved (`repositoryRoot()` until loom#484) | a Task's `file_list` and `files_modified` | fixed: the same |
| `prepareTaskReviewPacket` (`review-packet`) | `repoRoot()`, now a `ResolvedBaseDirectory` | a Task's `file_list` and `files_modified` | fixed: through `canonicalRepositoryPaths` |
| `recoverPacketEvidence` (`reconcile-implementation-proof`) | the State File's project boundary, resolved | a Task's `file_list` | fixed: the same |
| `updateTaskStatus` settlement (`update-task-status`) | the State File's project boundary, resolved | the transcript's `files_modified` | fixed: the same; see "Settlement" |
| `observeTaskLocalCompletion`, `authoritativeStateRepositoryPath` (`task-local-completion`) | `TaskLocalCompletionArgs.repositoryRoot`, typed `ResolvedBaseDirectory` | transcript write paths, prior attributed paths, sibling-owned paths, the State File path | fixed: the same; see "Settlement" |
| `productionExactSettlementPorts`, `currentWaveSiblingOwnedPaths` (`exact-implementation-settlement`) | `ExactSettlementRepositoryPort.root`, typed `ResolvedBaseDirectory` | sibling Tasks' `file_list` | fixed: the same |
| Pi `readImplementationModifiedPaths` (`subagent-result`) | `RepositoryProbe.root()`, typed `ResolvedBaseDirectory` and resolved in `subagent-stop` | the Pi transcript's write targets | fixed: the same |
| `epochChangedFiles` (`stop-checks`, Claude and Pi stop shells) | the stop's `CanonicalRepositoryRoot`, already resolved | the ledger epoch's `FileWrite` paths | fixed: a pure join over two injected ports. `spellWrite` (in production `spellSuppliedOnBase` over the physical prefixes) spells each write on the root before `changedFilesAtStop` compares lexically, and `pathExists` answers stop-time existence. Before, a write through a symlink to the root dropped out of the changed files, so the affected check saw fewer files than were written. A write that cannot be spelled is decided by its probe's `reaches`: `nothing` (a symlink loop) names no repository file, so it is external evidence, set aside like any write outside the root; `unknown` (EACCES, EIO) may name the root, so the epoch is `unavailable`, a note, never an empty set. The epoch never resolves the root: one that cannot be resolved is the stop shell's `repositoryRoot` port answering no root, noted as `repository-unavailable`. |
| `repositoryChangedPaths` (`repository-change-baseline`) | the root, resolved | Git's own repository-relative answers | through `canonicalRepositoryPaths`; nothing is probed |
| `currentPlan` (`accept-plan-design-review`) | the State File's project boundary, resolved (`resolve(".")` until loom#484) | the State File's plan path | compared as recorded: it must parse as the Standalone Review's scope parses the same path, so re-spelling one side alone would split them |
| `graphBindingDeps` (`populate-task-graph`, `validate-task-graph --decompose-payload`, the decompose stop, `repair-task-graph`) | the State File's project boundary, resolved (the process's directory until loom#484) | the recorded plan path and the files the plan names | read only, never compared; an unknown boundary refuses by name. `validate-task-graph` on JSON it is given reads them in its own directory: that JSON names no project |
| `observeSpecIndex` (population, `amend-spec`, `amend-spec-trace`), `gateObserversIn` (the Wave Gate, `loom status`) | the State File's project, resolved (the process's directory until loom#484) | the recorded spec and plan paths, the plan's machine files; the reviewed files go through `observeReviewedWorkspace` | read only; the spec keeps its recorded spelling as its identity |
| `renderTaskImplementationBrief` | the State File's project, resolved (the same project before loom#484, resolved again at each read) | the recorded spec and plan paths | read only; it places the spec first, so the brief's Spec Index is identified by its absolute path |
| `observePopulationManifest`, the proof boundary, the declared-tests scan (population, `validate-task-graph --decompose-payload`, the decompose stop) | the State File's project, resolved (`CLAUDE_PROJECT_DIR` or the process's repository until loom#484) | none: fixed paths and Git's own answers | safe |
| `runDirectoryRelativePath` (`remediation-candidate`), `documentPathWithinProject` (`wave-spec-check-documents`) | the canonical root, the project boundary | engine-issued Run Directories, engine-recorded spec documents | unchanged: the engine spells these itself |
| Pi write grant `scopeClearOfGuarded`, `scopeIsCwdOrAncestor` | the resolved spawn cwd | guarded dirs as configured (`LOOM_STATE_PATH`, `LOOM_SUBAGENT_DIR`, `LOOM_MACHINES_DIR`, the cwd-relative state dirs) | fixed: the scope and each guarded dir are compared as written and at their real location. One resolver owns a directory's real location for both checks (`directoryRealLocation`, over `resolveNamedBaseDirectory`, the resolver the grant's cwd is minted with): an existing directory is its resolved base, and an absent one is its nearest existing ancestor's real location with the absent remainder kept as written. A guarded dir configured through a symlink, or a scope dir that is itself a symlink into guarded state, refuses the grant. A directory that exists but whose real location cannot be established (permission denied, a loop, a dangling symlink) refuses the scoped grant at issue, naming it, rather than comparing the written spelling alone. Before, both overlaps were missed at issue. |
| Pi `grantWriteScope` cwd check | the grant's cwd, a `ResolvedBaseDirectory` | the tool's `ctx.cwd` | fixed: resolved by the same resolver (`resolveDeclaredWorkingDirectory`), not by `canonicalWritePath`'s `realpathSync`, which need not agree with `realpathSync.native` on a case-insensitive file system. No grant cwd, an unresolvable tool cwd and a mismatch are three distinct unresolved reasons. The scope dirs here keep `canonicalWritePath`, because their partner is a write target the guard canonicalises the same way. |
| `resolveClaudeAgentDefinitionPath` | `resolveRepositoryRoot` | none: fixed suffixes are joined to the root | safe |
| `git.ts` helpers (`diffFiles`, `isTracked`, `untrackedLeaves`, …) | `repositoryRoot()` as Git's cwd | repository-relative paths from the State File | safe: Git resolves pathspecs itself |
| `consumePiWriteGrant` | the stored grant cwd, re-minted at consume | the child's cwd | safe: both resolved by `resolveDeclaredWorkingDirectory`; a stored cwd that no longer resolves to itself refuses |
| `observeSpawnBatchGraph` divergence, `renderTaskImplementationBrief`, Pi pointer binding | `locateDeclaredTaskGraph` | the observed graph path | safe: both sides come from the one entry point, and the pointer binder `realpath`s its target |
| `registerTaskExecutionBatch`, its rollback | `locateDeclaredTaskGraph` | none: `repositoryContext(base)` asks Git, which answers physically | safe |
| `locateRuntimeTaskGraph`'s relative return | `process.cwd()` resolved | `process.cwd()` | safe: the OS answers the working directory physically |

### Settlement
An earlier revision of this section left settlement alone. That is withdrawn. Settlement (`update-task-status`,
`task-local-completion`, `exact-implementation-settlement`, Pi `subagent-result`) compares transcript write paths with
the State File's Git root. `partitionWriteEvidence` already kept a write through a symlinked alias of the repository
as repository evidence, and the lexical `canonicalRepositoryPaths` then refused it, so an attempt whose Agent named the
repository through a symlink settled as unobservable. That was closed, but false: the write was the Task's.

Decision: settlement takes its root as a `ResolvedBaseDirectory` and parses its evidence through the one entry point,
so such a write is credited to the Task as the file it names. What it may name is unchanged: a path outside the
repository is still external evidence, a symlink below the root is still refused by the no-follow walk, and a prefix
that cannot be probed refuses the evidence by name. The lexical-only variant was folded into the entry point rather
than kept private for engine-issued paths: no remaining caller needs to skip re-spelling, and a path already in the
base's spelling costs no probe, so a second entry point would only be a way to compare a supplied path lexically by
mistake.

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
- Every repository-path reader takes a `ResolvedBaseDirectory`, so the compiler proves each root was resolved, once,
  at its outermost shell; no reader re-resolves or re-checks the spelling.
- A path supplied against a resolved base (a marker, a Task's declared file, a configured guarded dir) is compared
  with the base in one spelling. A symlinked project directory no longer refuses the grandfathered model rescue, the
  Wave lint targets or the reviewed workspace. A symlink below the root still refuses, and the rescue now refuses one
  it used to follow.
- A write an Agent names through a symlink to the repository is credited to its Task at settlement and counted as a
  changed file at stop, instead of settling the attempt as unobservable or dropping out of the affected check.
- A prefix that cannot be probed (permission denied, a symlink loop) is refused by name, never read as "outside".
  The one exception is the stop epoch, where a write whose prefix provably reaches nothing (a loop) is external
  evidence, while one that may still name the root makes the epoch unavailable.
- A scoped Pi write grant whose scope or guarded directory has no establishable real location is refused at issue.
- Every settlement root is a `ResolvedBaseDirectory`, so the compiler proves no settlement path is parsed against a
  root that was not resolved; test suites whose repository is scripted mint a stand-in in their fixtures, not in
  production modules.
