/**
 * Whether a phase may end, judged once for every harness (ADR-0202): which
 * artifact the phase left, whether the later phase's parser accepts it, and the
 * transition that follows.
 *
 * `observePhaseEnd` is the entry point of both SubagentStop shells (Claude's
 * `advance-phase`, Pi's settlement): it observes what the agent left, merges
 * the artifact fields and judges the result. `set-phase` has no agent's writes
 * to observe and calls `observePhaseTransition`, the judging part, alone.
 *
 * Shell: every path is read against the project that owns the TaskGraph, and
 * never under its lock. The decisions a lock re-applies (`decidePhaseResult`,
 * `transitionAuthorityMatches`, `applyEligiblePhaseTransition`) are pure.
 */

import { isAbsolute, relative } from "node:path";
import { match } from "ts-pattern";
import type { Phase, TaskGraph } from "../../types";
import { CLARIFY_THRESHOLD } from "../../core/phase-policy";
import { PLAN_ARTIFACT_ROOT } from "../../core/orchestration-records";
import { resolvesWithin, type PhaseArtifactUpdates, type SpecArtifactDirectory } from "../../core/phase-artifact-paths";
import { describeCause } from "../../utils/describe-cause";
import { findFile } from "../../utils/find-file";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import {
  NOTHING_OBSERVED,
  observeLeftArtifacts,
  phaseArtifactExists,
  planArtifactDefect,
  specArtifactDefect,
  withinBoundary,
  type LeftArtifacts,
  type ObservedPlans,
} from "./phase-artifact-check";

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Why a finished decompose agent never moves the phase. populate-task-graph
 *  is the only writer of decompose → execute, and it refuses an empty Task
 *  list in that same write, so an execute graph always holds Tasks and a
 *  decompose agent that produced nothing can simply be re-spawned. The stop
 *  captures and admits the agent's answer instead (`captureDecomposeStop`). */
export const DECOMPOSE_AWAITS_POPULATION =
  "decompose completed; the phase stays decompose until populate-task-graph installs the approved task graph";

/** The fields only a ready transition carries, absent from every other kind. */
type NoTransition = Readonly<{ nextPhase?: never; artifact?: never; skipClarify?: never }>;

export type PhaseTransitionResolution =
  | Readonly<{ kind: "ready"; nextPhase: Phase; artifact: string; skipClarify?: boolean }>
  | (Readonly<{ kind: "not-ready"; reason: string }> & NoTransition)
  /** The artifact is there, and the later phase's parser refuses it; `reason` is that parser's message. */
  | (Readonly<{ kind: "defective"; reason: string }> & NoTransition)
  | (Readonly<{ kind: "awaits-population"; reason: string }> & NoTransition);

/** What a phase agent's result does to the TaskGraph. Both SubagentStop shells
 *  (Claude's `advance-phase` and Pi's settlement) apply this one decision; only
 *  how each surfaces a refusal or a note is theirs. */
export type PhaseResultDecision =
  | Readonly<{ kind: "advance"; transition: Extract<PhaseTransitionResolution, { kind: "ready" }> }>
  | Readonly<{ kind: "refuse"; reason: string }>
  /** Refused, and the agent that wrote the artifact can repair it: a harness that can hold it open does. */
  | Readonly<{ kind: "refuse-artifact"; reason: string }>
  | Readonly<{ kind: "note"; reason: string }>;

export const decidePhaseResult = (resolution: PhaseTransitionResolution): PhaseResultDecision =>
  match(resolution)
    .with({ kind: "ready" }, (transition): PhaseResultDecision => ({ kind: "advance", transition }))
    .with({ kind: "not-ready" }, ({ reason }): PhaseResultDecision => ({ kind: "refuse", reason }))
    .with({ kind: "defective" }, ({ reason }): PhaseResultDecision => ({ kind: "refuse-artifact", reason }))
    .with({ kind: "awaits-population" }, ({ reason }): PhaseResultDecision => ({ kind: "note", reason }))
    .exhaustive();

/** The one wording of a refused phase result; each shell names its own subject
 *  (Claude the completed phase, Pi the agent type) and its own framing. */
export const notReadyDiagnostic = (subject: string, reason: string): string =>
  `${subject} completed but phase transition is not ready: ${reason}`;

export const transitionNotReady = (reason: string): Extract<PhaseTransitionResolution, { kind: "not-ready" }> =>
  ({ kind: "not-ready", reason });

/**
 * An exact current-Phase completion is always eligible, including `init` for
 * compatibility callers. The first brainstorm result may additionally
 * bootstrap `init`; every other result must match the active Phase exactly.
 */
export function isPhaseResultEligible(
  currentPhase: Phase,
  completedPhase: Phase,
): boolean {
  return currentPhase === completedPhase ||
    (currentPhase === "init" && completedPhase === "brainstorm");
}

type ReadyPhaseTransition = Readonly<
  Omit<Extract<PhaseTransitionResolution, { kind: "ready" }>, "kind">
>;

/** Pure locked-state command: apply a ready transition only while eligible. */
export function applyEligiblePhaseTransition(
  state: TaskGraph,
  completedPhase: Phase,
  transition: ReadyPhaseTransition,
  updatedAt: string,
): TaskGraph {
  if (!isPhaseResultEligible(state.current_phase, completedPhase)) return state;
  return {
    ...state,
    current_phase: transition.nextPhase,
    ...(completedPhase === "architecture" ? { plan_file: transition.artifact } : {}),
    phase_artifacts: {
      ...state.phase_artifacts,
      [completedPhase]: transition.artifact,
    },
    skipped_phases: transition.skipClarify
      ? ([...new Set([...state.skipped_phases, "clarify" as Phase])] as Phase[])
      : state.skipped_phases,
    updated_at: updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Authority
// ---------------------------------------------------------------------------

type PhaseTransitionAuthority = Readonly<{
  currentPhase: Phase;
  specDir: string | null;
  specFile: string | null;
  planFile: string | null;
  skippedPhases: readonly Phase[];
}>;

export type PhaseTransitionObservation = Readonly<{
  authority: PhaseTransitionAuthority;
  resolution: PhaseTransitionResolution;
}>;

/** The fields of the TaskGraph a judgement rests on, to be compared again under the lock. */
export function transitionAuthority(state: TaskGraph): PhaseTransitionAuthority {
  return Object.freeze({
    currentPhase: state.current_phase,
    specDir: state.spec_dir ?? null,
    specFile: state.spec_file,
    planFile: state.plan_file,
    skippedPhases: Object.freeze([...state.skipped_phases]),
  });
}

/** Pure exact authority recheck used inside the TaskGraph lock. */
export function transitionAuthorityMatches(
  state: TaskGraph,
  authority: PhaseTransitionAuthority,
): boolean {
  return state.current_phase === authority.currentPhase &&
    (state.spec_dir ?? null) === authority.specDir &&
    state.spec_file === authority.specFile &&
    state.plan_file === authority.planFile &&
    state.skipped_phases.length === authority.skippedPhases.length &&
    state.skipped_phases.every((phase, index) => phase === authority.skippedPhases[index]);
}

// ---------------------------------------------------------------------------
// Resolving and judging an artifact
// ---------------------------------------------------------------------------

/** The outcomes of resolving a phase's spec or plan. The declared set equals
 *  the produced set — no resolver returns a full ready transition. */
type ReadableArtifact =
  | Readonly<{ kind: "readable"; artifact: string }>
  | Extract<PhaseTransitionResolution, { kind: "not-ready" }>;

declare const ACCEPTED_ARTIFACT: unique symbol;
/** The path of a spec or plan the later phase's parser accepted. Minted only by `acceptedArtifact`. */
type AcceptedArtifactPath = string & { readonly [ACCEPTED_ARTIFACT]: true };

/** A resolved artifact the later phase's parser has judged too. */
type JudgedArtifact =
  | Readonly<{ kind: "accepted"; artifact: AcceptedArtifactPath }>
  | Extract<PhaseTransitionResolution, { kind: "not-ready" | "defective" }>;

/** Judge a resolved artifact with the later phase's own parser (ADR-0202). */
function acceptedArtifact(
  resolved: ReadableArtifact,
  defectOf: (path: string, baseDir: string) => string | null,
  baseDir: string,
): JudgedArtifact {
  if (resolved.kind === "not-ready") return resolved;
  const reason = defectOf(resolved.artifact, baseDir);
  return reason === null
    // The one place the brand is minted: the parser found no defect.
    ? { kind: "accepted", artifact: resolved.artifact as AcceptedArtifactPath }
    : { kind: "defective", reason };
}

/** The transition a spec or plan justifies: only a judged one can. */
const transitionReady = (
  nextPhase: Phase,
  artifact: AcceptedArtifactPath,
  skipClarify?: boolean,
): PhaseTransitionResolution => ({
  kind: "ready",
  nextPhase,
  artifact,
  ...(skipClarify === undefined ? {} : { skipClarify }),
});

/** Count NEEDS CLARIFICATION markers; unreadable authority fails the transition.
 *
 * `baseDir` is REQUIRED: the artifact is probed against the project boundary
 * that owns the TaskGraph, never the caller's ambient cwd — an optional base
 * here silently reintroduces the cross-checkout drift this seam was built to
 * close. */
export function countMarkers(filePath: string, baseDir: string): number {
  try {
    return (readRunBytesNoFollow(withinBoundary(filePath, baseDir)).toString("utf-8")
      .match(/NEEDS CLARIFICATION/g) ?? []).length;
  } catch (error) {
    throw new Error(`cannot read phase artifact ${filePath}: ${describeCause(error)}`, { cause: error });
  }
}

/**
 * Find an artifact under `specDir` and return it in the form it is STORED in.
 *
 * A relative `specDir` is boundary-joined and the found path is re-relativized
 * against the boundary, so the stored form stays canonical project-relative.
 * An absolute `specDir` is searched directly and the absolute hit is returned,
 * exactly as the pre-boundary behavior did — `join` would otherwise splice a
 * relative base onto an absolute path and search a directory that does not
 * exist.
 */
function discoverArtifactWithin(
  specDir: string,
  filename: string,
  baseDir: string,
): string | null {
  const found = findFile(withinBoundary(specDir, baseDir), filename);
  if (found === null) return null;
  return isAbsolute(specDir) ? found : relative(baseDir, found);
}

/** The transition of a phase whose document no later parser reads: it is ready once the document exists.
 *  `specDir` is the current run directory, or the legacy root fallback. */
function unparsedDocumentTransition(
  filename: "brainstorm.md" | "plan-alignment.md",
  nextPhase: Phase,
  specDir: SpecArtifactDirectory,
  baseDir: string,
): PhaseTransitionResolution {
  const artifact = discoverArtifactWithin(specDir, filename, baseDir);
  return artifact === null
    ? transitionNotReady(`${filename} was not found under ${specDir}`)
    : { kind: "ready", nextPhase, artifact };
}

function readableSpecArtifact(
  state: TaskGraph,
  specDir: SpecArtifactDirectory,
  baseDir: string,
): ReadableArtifact {
  const recorded = state.spec_file;
  if (recorded !== null) {
    if (!resolvesWithin(recorded, specDir, baseDir)) {
      return transitionNotReady(`spec_file ${recorded} is outside run spec_dir ${specDir}`);
    }
    return phaseArtifactExists(recorded, baseDir)
      ? { kind: "readable", artifact: recorded }
      : transitionNotReady(`recorded spec_file ${recorded} is not readable`);
  }
  const discovered = discoverArtifactWithin(specDir, "spec.md", baseDir);
  return discovered !== null && phaseArtifactExists(discovered, baseDir)
    ? { kind: "readable", artifact: discovered }
    : transitionNotReady(`no readable spec.md is available inside ${specDir}`);
}

/** The run's spec as population will accept it. */
const acceptedSpec = (state: TaskGraph, specDir: SpecArtifactDirectory, baseDir: string): JudgedArtifact =>
  acceptedArtifact(readableSpecArtifact(state, specDir, baseDir), specArtifactDefect, baseDir);

/** Resolve the Plan artifact for the architecture arm: recorded authority
 * first, then the canonical slug path `.claude/plans/<spec_dir slug>.md`.
 * Nothing else is adopted. A same-day plan with another name belongs to some
 * other run, and adopting it once advanced the phase on an architecture agent
 * stop that had written no plan, then pinned that foreign plan as `plan_file`
 * (population trusts `plan_file` over the decompose payload). A plan written
 * under another name is still recorded from the agent's transcript. Every
 * candidate must be a readable regular file and all containment is resolved
 * against the TaskGraph Project Boundary. */
function resolvePlanArtifact(
  state: Pick<TaskGraph, "plan_file" | "spec_dir">,
  baseDir: string,
): ReadableArtifact {
  const recorded = state.plan_file;
  if (recorded && !resolvesWithin(recorded, PLAN_ARTIFACT_ROOT, baseDir)) {
    return transitionNotReady(`plan_file ${recorded} is outside ${PLAN_ARTIFACT_ROOT}`);
  }
  if (recorded !== null && recorded !== "" && phaseArtifactExists(recorded, baseDir)) {
    return { kind: "readable", artifact: recorded };
  }
  const bySlug = slugPlanPath(state.spec_dir);
  return bySlug !== null && phaseArtifactExists(bySlug, baseDir)
    ? { kind: "readable", artifact: bySlug }
    : transitionNotReady(
      `no readable plan artifact is available inside ${PLAN_ARTIFACT_ROOT}` +
      (bySlug === null ? "" : ` (expected ${bySlug}, or a plan the architecture agent wrote)`),
    );
}

/** The run's canonical Plan path, named by its spec directory's slug. */
function slugPlanPath(specDir: string | null | undefined): string | null {
  const slug = !specDir ? "" : (specDir.split("/").pop() ?? "");
  return slug === "" ? null : `${PLAN_ARTIFACT_ROOT}/${slug}.md`;
}

/** The run's one plan as decompose will accept it. Several observed ones name no plan, whichever is recorded: none is
 *  picked. Where no plans were observed, that rule cannot be applied and the recorded or slug plan alone is judged. */
function acceptedPlan(state: TaskGraph, observed: ObservedPlans, baseDir: string): JudgedArtifact {
  if (observed.kind === "observed" && observed.plans.length > 1) {
    const { plans } = observed;
    return {
      kind: "defective",
      reason: `this run has ${plans.length} plans on disk: ${plans.join(", ")}. A run has one plan: ` +
        "keep everything it needs in one of these files and delete the others",
    };
  }
  return acceptedArtifact(resolvePlanArtifact(state, baseDir), planArtifactDefect, baseDir);
}

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

/** Imperative-shell observation of phase artifacts. Never call under the TaskGraph lock.
 *
 * `baseDir` is REQUIRED — the project boundary every relative artifact path is
 * probed against: production callers pass the root derived from the TaskGraph's
 * own location (`projectRootForStateFile`), because the runtime's cwd may be a
 * different checkout than the run being advanced. Requiring the argument makes
 * the omission a compile error instead of a silent cross-checkout drift; there
 * is no cwd default anywhere in this concept.
 *
 * `plans` says which plans the run was seen to have, or that nobody looked. A
 * spec or plan is ready only when the later phase's parser accepts it (ADR-0202).
 */
export function observePhaseTransition(
  completedPhase: Phase,
  state: TaskGraph,
  specDir: SpecArtifactDirectory,
  baseDir: string,
  plans: ObservedPlans,
): PhaseTransitionObservation {
  const resolution = match(completedPhase)
    .with("brainstorm", () => unparsedDocumentTransition("brainstorm.md", "specify", specDir, baseDir))
    .with("specify", () => {
      const spec = acceptedSpec(state, specDir, baseDir);
      if (spec.kind !== "accepted") return spec;
      const markers = countMarkers(spec.artifact, baseDir);
      if (markers > CLARIFY_THRESHOLD) return transitionReady("clarify", spec.artifact);
      return transitionReady("architecture", spec.artifact, true);
    })
    .with("clarify", () => {
      const spec = acceptedSpec(state, specDir, baseDir);
      if (spec.kind !== "accepted") return spec;
      const markers = countMarkers(spec.artifact, baseDir);
      if (markers > 0) {
        return transitionNotReady(`${markers} NEEDS CLARIFICATION marker(s) remain unresolved in ${spec.artifact}`);
      }
      return transitionReady("architecture", spec.artifact);
    })
    .with("architecture", () => {
      const plan = acceptedPlan(state, plans, baseDir);
      if (plan.kind !== "accepted") return plan;
      return state.skipped_phases.includes("plan-alignment")
        ? transitionReady("decompose", plan.artifact)
        : transitionReady("plan-alignment", plan.artifact);
    })
    // Loop-back (re-running architecture) is orchestrator-driven via the `set-phase` helper, not handled here.
    .with("plan-alignment", () => unparsedDocumentTransition("plan-alignment.md", "decompose", specDir, baseDir))
    .with("decompose", (): PhaseTransitionResolution => ({
      kind: "awaits-population",
      reason: DECOMPOSE_AWAITS_POPULATION,
    }))
    .with("init", () => transitionNotReady("init has no completed phase transition"))
    .with("execute", () => transitionNotReady("execute is terminal and has no next phase"))
    .exhaustive();
  return Object.freeze({ authority: transitionAuthority(state), resolution });
}

/** The end of one phase, to be judged. `writtenPaths` is null when the agent's transcript is unavailable. */
export type PhaseEnd = Readonly<{
  completedPhase: Phase;
  state: TaskGraph;
  writtenPaths: readonly string[] | null;
  specDir: SpecArtifactDirectory;
  baseDir: string;
}>;

/** The artifact fields to record, and the transition judged as if they were recorded already. */
export type JudgedPhaseEnd = Readonly<{ updates: PhaseArtifactUpdates; transition: PhaseTransitionObservation }>;

export type PhaseEndObservation =
  | (Readonly<{ kind: "judged" }> & JudgedPhaseEnd)
  /** What the agent wrote could not be read. */
  | Readonly<{ kind: "unobserved"; cause: unknown }>
  /** What it wrote is known, but an artifact the judgement needs could not be read. */
  | Readonly<{ kind: "unjudged"; updates: PhaseArtifactUpdates; cause: unknown }>;

/** Observe what a phase agent left, merge it into the graph's artifact fields and judge the end of its phase. Never throws. */
export function observePhaseEnd({ completedPhase, state, writtenPaths, specDir, baseDir }: PhaseEnd): PhaseEndObservation {
  let left: LeftArtifacts;
  try {
    left = writtenPaths === null
      ? NOTHING_OBSERVED
      : observeLeftArtifacts(writtenPaths, state.plan_file, specDir, baseDir);
  } catch (cause) {
    return { kind: "unobserved", cause };
  }
  const { updates, plans } = left;
  try {
    return {
      kind: "judged",
      updates,
      transition: observePhaseTransition(completedPhase, { ...state, ...updates }, specDir, baseDir, plans),
    };
  } catch (cause) {
    return { kind: "unjudged", updates, cause };
  }
}
