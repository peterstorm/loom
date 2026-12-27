/**
 * Advance current_phase when phase agents complete.
 * Extracts and stores phase artifacts from transcript.
 *
 * Canonical phase-agent chain (happy path; transitions may skip stages per
 * core/phase-policy VALID_TRANSITIONS — types.ts PHASES is the authoritative order,
 * which includes init as the first phase).
 */

import { readFileSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { match, P } from "ts-pattern";
import type { HookHandler, HookResult, Phase, TaskGraph } from "../../types";
import { PHASE_ORDER, observeTaskGraphProjectBoundary } from "../../config";
import { CLARIFY_THRESHOLD } from "../../core/phase-policy";
import { PHASE_AGENT_MAP } from "../../core/agent-catalog-projections";
import { StateManager } from "../../state-manager";
import { parseWrittenPaths } from "../../parsers/parse-phase-artifacts";
import { parseSubagentLifecycleStdin } from "../../parsers/parse-subagent-lifecycle-input";
import { stripNamespace } from "../../utils/strip-namespace";
import { findFile } from "../../utils/find-file";
import { resolveAgentTranscriptPath, resolveAgentType } from "../../utils/agent-transcript-path";
import { PLAN_ARTIFACT_ROOT } from "../../core/orchestration-records";
import {
  parseSpecArtifactDirectory,
  projectRootForStateFile,
  resolvesWithin,
  type SpecArtifactDirectory,
} from "../../core/phase-artifact-paths";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { readSettledJsonl } from "../../utils/read-settled-jsonl";
import { claudeFinalTurnHandedBack, claudeTranscriptCandidates, parseClaudeTranscript } from "../../core/claude-transcript-projection";
import { captureDecomposeStop, decomposeAnswerOf, type DecomposeAnswer, type DecomposeStopOutcome } from "./decompose-capture-stop";
import { parseDecomposeAgentId, type AgentLiveness } from "../../core/decompose-capture";
import {
  observeLeftArtifacts,
  phaseArtifactExists,
  planArtifactDefect,
  specArtifactDefect,
  withinBoundary,
  type LeftArtifacts,
} from "../helpers/phase-artifact-check";
import { refusePhaseEnd, releasePhaseAgent } from "./phase-end-hold";

// Re-exported because this module's own containment rule moved to the pure core
// so the Pi shell could share it verbatim; the name stays importable from here.
export { resolvesWithin, projectRootForStateFile };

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
    throw new Error(
      `cannot read phase artifact ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** The outcomes of resolving a phase's artifact. The declared set equals the
 *  produced set — no resolver returns a full ready transition — so the call
 *  sites narrow on the union's own `kind` discriminant. */
type ReadableArtifact =
  | Readonly<{ kind: "ready"; artifact: string }>
  | Readonly<{ kind: "not-ready"; reason: string }>;

/** A resolved artifact the later phase's parser has judged too. */
type AcceptedArtifact = ReadableArtifact | Readonly<{ kind: "defective"; reason: string }>;

/** Judge a resolved artifact with the later phase's own parser (ADR-0202). */
function acceptedArtifact(
  resolved: ReadableArtifact,
  defectOf: (path: string, baseDir: string) => string | null,
  baseDir: string,
): AcceptedArtifact {
  if (resolved.kind === "not-ready") return resolved;
  const reason = defectOf(resolved.artifact, baseDir);
  return reason === null ? resolved : { kind: "defective", reason };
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
      ? { kind: "ready", artifact: recorded }
      : transitionNotReady(`recorded spec_file ${recorded} is not readable`);
  }
  const discovered = discoverArtifactWithin(specDir, "spec.md", baseDir);
  return discovered !== null && phaseArtifactExists(discovered, baseDir)
    ? { kind: "ready", artifact: discovered }
    : transitionNotReady(`no readable spec.md is available inside ${specDir}`);
}

/** The run's spec as population will accept it. */
const acceptedSpec = (state: TaskGraph, specDir: SpecArtifactDirectory, baseDir: string): AcceptedArtifact =>
  acceptedArtifact(readableSpecArtifact(state, specDir, baseDir), specArtifactDefect, baseDir);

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
    return { kind: "ready", artifact: recorded };
  }
  const bySlug = slugPlanPath(state.spec_dir);
  return bySlug !== null && phaseArtifactExists(bySlug, baseDir)
    ? { kind: "ready", artifact: bySlug }
    : transitionNotReady(
      `no readable plan artifact is available inside ${PLAN_ARTIFACT_ROOT}` +
      (bySlug === null ? "" : ` (expected ${bySlug}, or a plan the architecture agent wrote)`),
    );
}

/** The run's one plan as decompose will accept it. Several on disk name no plan, whichever is recorded: none is picked. */
function acceptedPlan(state: TaskGraph, plans: LeftArtifacts["plans"], baseDir: string): AcceptedArtifact {
  return plans.length > 1
    ? {
        kind: "defective",
        reason: `this run has ${plans.length} plans on disk: ${plans.join(", ")}. A run has one plan: ` +
          "keep everything it needs in one of these files and delete the others",
      }
    : acceptedArtifact(resolvePlanArtifact(state, baseDir), planArtifactDefect, baseDir);
}

/** The run's canonical Plan path, named by its spec directory's slug. */
function slugPlanPath(specDir: string | null | undefined): string | null {
  const slug = !specDir ? "" : (specDir.split("/").pop() ?? "");
  return slug === "" ? null : `${PLAN_ARTIFACT_ROOT}/${slug}.md`;
}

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
 *  (Claude's handler below and Pi's settlement) apply this one decision; only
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

const transitionReady = (
  nextPhase: Phase,
  artifact: string,
  skipClarify?: boolean,
): PhaseTransitionResolution => ({
  kind: "ready",
  nextPhase,
  artifact,
  ...(skipClarify === undefined ? {} : { skipClarify }),
});

const transitionNotReady = (reason: string): Extract<PhaseTransitionResolution, { kind: "not-ready" }> =>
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

function transitionAuthority(state: TaskGraph): PhaseTransitionAuthority {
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

/** Exact phase capability check shared by every unlocked/locked observation. */
function phaseAuthorityRefusal(current: Phase, completed: Phase): HookResult | null {
  if (isPhaseResultEligible(current, completed)) return null;
  const currentIdx = PHASE_ORDER.indexOf(current);
  const completedIdx = PHASE_ORDER.indexOf(completed);
  return currentIdx > completedIdx
    ? passthroughDiagnostic(`Phase ${completed} already past (current: ${current}), skipping.\n`)
    : {
        kind: "error",
        message: `advance-phase: ${completed} result cannot advance current phase ${current}; exact phase authority required`,
      };
}

/** Imperative-shell observation of phase artifacts. Never call under the TaskGraph lock.
 *
 * `baseDir` is REQUIRED — the project boundary every relative artifact path is
 * probed against: production callers pass the root derived from the TaskGraph's
 * own location (`projectRootForStateFile`), because the runtime's cwd may be a
 * different checkout than the run being advanced. Requiring the argument makes
 * the omission a compile error instead of a silent cross-checkout drift; there
 * is no cwd default anywhere in this concept.
 *
 * `plans` is every plan of the run on disk (`observeLeftArtifacts`). A spec or
 * plan is ready only when the later phase's parser accepts it (ADR-0202).
 */
export function observePhaseTransition(
  completedPhase: Phase,
  state: TaskGraph,
  specDir: SpecArtifactDirectory,
  baseDir: string,
  plans: LeftArtifacts["plans"],
): PhaseTransitionObservation {
  const resolution = match(completedPhase)
    .with("brainstorm", () => {
      // The parser supplies the current run directory, or the legacy root fallback.
      const file = discoverArtifactWithin(specDir, "brainstorm.md", baseDir);
      if (!file) return transitionNotReady(`brainstorm.md was not found under ${specDir}`);
      return transitionReady("specify", file);
    })
    .with("specify", () => {
      const spec = acceptedSpec(state, specDir, baseDir);
      if (spec.kind !== "ready") return spec;
      const markers = countMarkers(spec.artifact, baseDir);
      if (markers > CLARIFY_THRESHOLD) return transitionReady("clarify", spec.artifact);
      return transitionReady("architecture", spec.artifact, true);
    })
    .with("clarify", () => {
      const spec = acceptedSpec(state, specDir, baseDir);
      if (spec.kind !== "ready") return spec;
      const markers = countMarkers(spec.artifact, baseDir);
      if (markers > 0) {
        return transitionNotReady(`${markers} NEEDS CLARIFICATION marker(s) remain unresolved in ${spec.artifact}`);
      }
      return transitionReady("architecture", spec.artifact);
    })
    .with("architecture", () => {
      const plan = acceptedPlan(state, plans, baseDir);
      if (plan.kind !== "ready") return plan;
      return state.skipped_phases.includes("plan-alignment")
        ? transitionReady("decompose", plan.artifact)
        : transitionReady("plan-alignment", plan.artifact);
    })
    .with("plan-alignment", () => {
      // Loop-back (re-running architecture) is orchestrator-driven via `set-phase` helper,
      // not handled in this hook. We only advance to decompose when the gap report exists.
      const gapReport = discoverArtifactWithin(specDir, "plan-alignment.md", baseDir);
      if (!gapReport) {
        return transitionNotReady(`plan-alignment.md was not found under ${specDir}`);
      }
      return transitionReady("decompose", gapReport);
    })
    .with("decompose", (): PhaseTransitionResolution => ({
      kind: "awaits-population",
      reason: DECOMPOSE_AWAITS_POPULATION,
    }))
    .with("init", () => transitionNotReady("init has no completed phase transition"))
    .with("execute", () => transitionNotReady("execute is terminal and has no next phase"))
    .exhaustive();
  return Object.freeze({ authority: transitionAuthority(state), resolution });
}

/** The decompose agent's final message from its Claude transcript, and whether it is still live or handed back. */
async function readDecomposeAnswer(
  input: Parameters<typeof resolveAgentTranscriptPath>[0],
): Promise<Readonly<{ answer: DecomposeAnswer; liveness: AgentLiveness }> | Readonly<{ error: string }>> {
  const path = resolveAgentTranscriptPath(input);
  if (path === null) return { error: "the decompose agent's transcript is unavailable, so its answer cannot be captured" };
  let raw: string;
  try {
    raw = await readSettledJsonl(() => readFileSync(path, "utf-8"));
  } catch (error) {
    return { error: `cannot read the decompose agent's transcript at ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const transcript = parseClaudeTranscript(raw.split("\n"));
  const candidates = claudeTranscriptCandidates(transcript);
  if (!candidates.ok) return { error: `the decompose agent's final turn is malformed: ${candidates.error}` };
  return {
    answer: decomposeAnswerOf(candidates.value),
    liveness: claudeFinalTurnHandedBack(transcript) ? { kind: "handed-back" } : { kind: "live" },
  };
}

/** What the decompose stop returns: a held-open agent is a block, a refusal or failure an error. */
const decomposeStopResult = (outcome: DecomposeStopOutcome): HookResult =>
  match(outcome)
    .with({ kind: "admitted" }, ({ message }) => passthroughDiagnostic(message))
    .with({ kind: "hold-open" }, ({ message }): HookResult => ({ kind: "block", message }))
    .with({ kind: "not-in-decompose" }, ({ phase }) =>
      passthroughDiagnostic(`advance-phase: the run left decompose (now ${phase}) before this decompose stop; nothing was captured`))
    .with({ kind: P.union("refused", "failed") }, ({ message }): HookResult => ({ kind: "error", message: `advance-phase: ${message}` }))
    .exhaustive();

async function claudeDecomposeStop(mgr: StateManager, input: Parameters<typeof resolveAgentTranscriptPath>[0] & Readonly<{ agent_id?: string }>): Promise<HookResult> {
  const agentId = parseDecomposeAgentId(input.agent_id);
  if (!agentId.ok) {
    return {
      kind: "error",
      message: `advance-phase: the decompose stop carries no usable agent_id (${agentId.error}), so its answer cannot be captured`,
    };
  }
  const read = await readDecomposeAnswer(input);
  if ("error" in read) return { kind: "error", message: `advance-phase: decompose capture failed: ${read.error}` };
  return decomposeStopResult(await captureDecomposeStop({
    store: mgr,
    statePath: mgr.getPath(),
    agentId: agentId.value,
    answer: read.answer,
    liveness: read.liveness,
    now: new Date().toISOString(),
  }));
}

const handler: HookHandler = async (stdin) => {
  const parsedInput = parseSubagentLifecycleStdin("SubagentStop", stdin);
  if (!parsedInput.ok) {
    return {
      kind: "error",
      message: `advance-phase: invalid SubagentStop input — phase transition NOT evaluated: ${parsedInput.error}`,
    };
  }
  const input = parsedInput.value;
  const agentId = input.agent_id?.trim() || null;

  const completedPhase = PHASE_AGENT_MAP[stripNamespace(resolveAgentType(input))];
  if (!completedPhase) return { kind: "passthrough" };

  let mgr: StateManager | null;
  try {
    mgr = StateManager.fromSession(input.session_id);
  } catch (error) {
    return {
      kind: "error",
      message: `advance-phase: session TaskGraph authority unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!mgr) {
    return {
      kind: "error",
      message: `advance-phase: no TaskGraph authority for session ${JSON.stringify(input.session_id)}`,
    };
  }

  // The phase result is a capability for exactly one current phase. A stale
  // duplicate is a diagnosed no-op; a result from the future cannot skip work.
  let currentState: TaskGraph;
  try {
    currentState = mgr.load();
  } catch (error) {
    return {
      kind: "error",
      message: `advance-phase: failed to read TaskGraph authority: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const initialPhaseRefusal = phaseAuthorityRefusal(currentState.current_phase, completedPhase);
  if (initialPhaseRefusal !== null) return initialPhaseRefusal;
  // The decompose agent moves no phase: its stop captures and admits its
  // answer where it was produced (ADR-0129).
  if (completedPhase === "decompose") return claudeDecomposeStop(mgr, input);
  // Every relative artifact path is probed against the project root that owns
  // this TaskGraph, not process.cwd(): the runtime's cwd may be a different
  // checkout (a parent session in the main checkout advancing a worktree run).
  const artifactBaseDir = observeTaskGraphProjectBoundary(mgr.getPath()).root;
  const initialSpecDir = parseSpecArtifactDirectory(currentState.spec_dir);
  if (!initialSpecDir.ok) {
    return { kind: "error", message: `advance-phase: ${initialSpecDir.message}; phase NOT advanced` };
  }

  // Extract artifacts from transcript before checking transition. Resolved,
  // not read off the payload: without the derived fallback a harness that
  // sends no `agent_transcript_path` records no spec_file/plan_file here and
  // leans entirely on the filesystem sweep further down.
  const transcriptPath = resolveAgentTranscriptPath(input);
  if (input.agent_transcript_path?.trim() && transcriptPath === null) {
    return {
      kind: "error",
      message: `advance-phase: supplied transcript is unavailable: ${input.agent_transcript_path}`,
    };
  }
  let left: LeftArtifacts = { updates: {}, plans: [] };
  // Why a block could not reach the agent; without its transcript nothing proves it still runs.
  let ended: string | null = "its transcript is unavailable";
  if (transcriptPath) {
    let transcript: string;
    try {
      transcript = await readSettledJsonl(() => readFileSync(transcriptPath, "utf-8"));
      ended = claudeFinalTurnHandedBack(parseClaudeTranscript(transcript.split("\n"))) ? "it already handed back" : null;
    } catch (e) {
      return {
        kind: "error",
        message: `advance-phase: failed to read or parse transcript at ${transcriptPath}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // Observe candidate artifact readability before taking the TaskGraph lock.
    // What is stored is the parsed project-relative path, never the
    // transcript's spelling (an absolute path would bind the run to this checkout).
    try {
      left = observeLeftArtifacts(parseWrittenPaths(transcript), currentState.plan_file, initialSpecDir.value, artifactBaseDir);
    } catch (e) {
      return {
        kind: "error",
        message: `advance-phase: failed to observe phase artifacts: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    const artifactAuthority = transitionAuthority(currentState);
    let artifactPhaseRefusal: HookResult | null = null;
    try {
      await mgr.update((s) => {
        artifactPhaseRefusal = phaseAuthorityRefusal(s.current_phase, completedPhase);
        if (artifactPhaseRefusal !== null) return s;
        if (!transitionAuthorityMatches(s, artifactAuthority)) {
          artifactPhaseRefusal = {
            kind: "error",
            message: "advance-phase: TaskGraph artifact authority changed before persistence; phase artifacts NOT stored",
          };
          return s;
        }
        return Object.keys(left.updates).length > 0 ? { ...s, ...left.updates } : s;
      });
    } catch (e) {
      return {
        kind: "error",
        message: `advance-phase: failed to persist artifacts: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (artifactPhaseRefusal !== null) return artifactPhaseRefusal;
  }

  // Reload after potential artifact writes and prove the phase capability is
  // still current before doing artifact-dependent transition work.
  let state: TaskGraph;
  try {
    state = mgr.load();
  } catch (error) {
    return {
      kind: "error",
      message: `advance-phase: failed to reload TaskGraph authority: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const reloadedPhaseRefusal = phaseAuthorityRefusal(state.current_phase, completedPhase);
  if (reloadedPhaseRefusal !== null) return reloadedPhaseRefusal;
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) {
    return { kind: "error", message: `advance-phase: ${specDir.message}; phase NOT advanced` };
  }

  let observation: PhaseTransitionObservation;
  try {
    observation = observePhaseTransition(completedPhase, state, specDir.value, artifactBaseDir, left.plans);
  } catch (error) {
    return {
      kind: "error",
      message: `advance-phase: phase artifact discovery failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const decision = decidePhaseResult(observation.resolution);
  if (decision.kind !== "advance") {
    return match(decision)
      .with({ kind: "refuse" }, ({ reason }): HookResult => ({
        kind: "error",
        message: `advance-phase: ${notReadyDiagnostic(completedPhase, reason)}; phase NOT advanced`,
      }))
      .with({ kind: "refuse-artifact" }, ({ reason }) => refusePhaseEnd(
        { sessionId: input.session_id, agentId, phase: completedPhase, ended },
        notReadyDiagnostic(completedPhase, reason),
      ))
      .with({ kind: "note" }, ({ reason }) => passthroughDiagnostic(reason))
      .exhaustive();
  }
  const resolution = decision.transition;

  type LockedTransitionOutcome =
    | Extract<PhaseTransitionResolution, { kind: "ready" | "not-ready" }>
    | Readonly<{ kind: "refused"; result: HookResult }>;

  let lockedOutcome: LockedTransitionOutcome;
  try {
    lockedOutcome = await mgr.updateAndReturn<LockedTransitionOutcome>((s) => {
      const refusal = phaseAuthorityRefusal(s.current_phase, completedPhase);
      if (refusal !== null) return { state: s, value: { kind: "refused", result: refusal } };

      // Filesystem observation happened before the lock. Commit only when the
      // locked TaskGraph still names that exact phase/artifact authority.
      if (!transitionAuthorityMatches(s, observation.authority)) {
        return {
          state: s,
          value: transitionNotReady("TaskGraph phase artifact authority changed after filesystem observation"),
        };
      }
      return {
        state: applyEligiblePhaseTransition(
          s,
          completedPhase,
          resolution,
          new Date().toISOString(),
        ),
        value: resolution,
      };
    });
  } catch (e) {
    return {
      kind: "error",
      message: `advance-phase: failed to write phase transition: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (lockedOutcome.kind === "refused") return lockedOutcome.result;
  if (lockedOutcome.kind === "not-ready") {
    return {
      kind: "error",
      message: `advance-phase: ${completedPhase} completed but locked phase transition is not ready: ${lockedOutcome.reason}; phase NOT advanced`,
    };
  }

  releasePhaseAgent(input.session_id, agentId);
  process.stderr.write(`Phase advanced:${completedPhase} → ${lockedOutcome.nextPhase}\n`);
  if (lockedOutcome.skipClarify) {
    process.stderr.write(`  (clarify auto-skipped: markers ≤ ${CLARIFY_THRESHOLD})\n`);
  }

  return { kind: "passthrough" };
};

export default handler;
