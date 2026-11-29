# ADR-0107: Phase Artifacts are stored project-relative, and relocated by an audited edit

## Status
Accepted (2026-11-29). Enforces the rule `core/phase-artifact-paths.ts` already documented ("phase artifacts
are stored as project-relative paths"); leaves ADR-0098 as it is.

## Context
A TaskGraph names its Phase Artifacts by path: `spec_file`, `plan_file` and the `phase_artifacts` entries.
Every brief, Wave Gate and plan-reading gate resolves those paths against the TaskGraph Project Boundary.

Both harnesses record `spec_file`/`plan_file` from the paths an agent's write calls name. The classifier
(classifyPhaseArtifact, since replaced) decided only *which* artifact a written path was; each harness then stored the
path as the agent spelled it. An architecture agent that wrote its plan by absolute path therefore pinned
`plan_file`, and through the architecture transition `phase_artifacts.architecture`, to one checkout's
location on one machine.

A live run was handed from one machine to another mid-Wave. On the new machine `plan_file` named
`/Users/<user>/dev/java/alert-bridge/.claude/plans/….md`, a directory that does not exist there.
`helper orchestration brief` refused every dispatch (`cannot read the plan … ENOENT`). The Wave Gate's
document observation refuses the same path as outside the Project Boundary. The State File is read-only,
and no helper could re-anchor it.

## Options Considered

1. **Store the parsed project-relative path at the writer, and relocate existing graphs through an audited
   helper (chosen).**
   - Pros: new runs cannot record a machine-bound path. An existing graph is repaired in place, with the
     former root named by the operator and every rewrite audited. No reader changes.
   - Cons: one more audit history on the TaskGraph.
2. **Resolve at every reader: re-anchor an absolute path by its `.claude/` suffix.**
   - Cons: a guess (the former root can itself contain `.claude/`), repeated at five readers that compare
     `plan_file` by string against recorded documents (spec-check documents, the Wave review epoch). A
     guess at a gate-evidence seam is worse than a refusal.
3. **Refuse an absolute `plan_file` at load, like the legacy shapes of ADR-0098.**
   - Cons: the graph that needs repair could no longer be loaded, so nothing could repair it, and a
     same-checkout absolute path that works today would start failing.

## Decision

- **The writer stores the parsed form.** `parsePhaseArtifact(filePath, specDir, baseDir)` replaces
  the former kind-only classifier and returns `{ kind, path }`, where `path` is a `ProjectRelativePath`
  (`projectRelativePath`): relative to the Project Boundary, `/`-separated, never escaping it, whatever
  spelling the agent wrote. `advance-phase` (Claude Code) and `phaseArtifactUpdates` (Pi) store only that
  path. Transitions copy recorded authority or a slug path, both already relative.
- **Existing graphs are relocated by the operator.** `helper orchestration relocate-phase-artifacts --from
  <former project root> --reason <text>` runs the pure `relocatePhaseArtifacts`
  (`engine/src/core/phase-artifact-relocation.ts`) under the TaskGraph lock, in a thin shell that first
  proves no subagent is active.
  - Every absolute Phase Artifact path must resolve inside `--from`, or inside this checkout (an absolute
    path recorded in place). It is rewritten as its project-relative path.
  - A rewritten `spec_file` must still parse as the run's spec and a rewritten `plan_file` as a plan.
  - Every rewritten path must name a regular file in this checkout.
  - It refuses while a Wave Gate run is live: the run's review epoch binds `specCheckDocuments` to the
    current `plan_file`/`spec_file`, and the gate blocks when they disagree. A `terminal-abandoned`
    tombstone is no longer authority (the rule `reopenableWave` and the spec-trace amendment apply), and the
    successor install retires its epoch, so relocating under it is allowed: refusing there would deadlock a
    moved run whose gate was abandoned, since the successor cannot start on foreign paths either. A leftover
    epoch with no registration still refuses.
  - Any refusal writes nothing. A graph with no absolute artifact path is `unchanged`, so a replay is a
    no-op.
  - The engine never infers the former root. The operator names it. The brief's refusal suggests the
    likely value when the stored path has a `.claude/` segment.
- **Audit.** Each relocation appends one `phase-artifacts-relocated` entry to `phase_artifact_relocations`:
  the former root, the reason, and each rewrite (`field`, `before`, `after`). It is built by
  `phaseArtifactsRelocatedEntry`, the one constructor the State File parser also uses. The relocation is
  not a plan edit: it names no Wave or Task and changes no plan, so it stays out of `wave_plan_edits` and
  out of the retro's plan-change count. Re-population keeps it, because the pointers it rewrote survive
  re-population.
- **Historic evidence stays as written.** Proof receipts and test evidence that quote another machine's
  command lines are records of what ran. Nothing re-executes them, so they are not relocated.
- **Discovery.** The brief, where a moved run first fails, names the relocation when the plan or spec it
  needs is an absolute path outside this checkout. Status is unchanged: the failure is a spawn-time cause,
  which the brief is designed to name.

## Consequences

**Positive:**
- A run can be handed between worktrees and machines; new runs need no repair.
- The re-anchoring is explicit, audited and fail-closed. No reader guesses.

**Negative:**
- A graph recorded before this rule still needs one operator command after a move.
- The readers keep their own handling of an absolute path (four spellings of "resolve a stored artifact
  path against the root"). With writers fixed and old graphs relocatable, that branch only ever sees
  legacy data. Merging the four into one seam is a separate deepening.
