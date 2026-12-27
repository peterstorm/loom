/**
 * Advance current_phase when phase agents complete.
 * Extracts and stores phase artifacts from transcript.
 *
 * Claude Code's shell around `phase-end-judgement.ts`, which decides whether a
 * phase may end: this handler reads the transcript, commits what was judged
 * under the TaskGraph lock, and answers the stop.
 *
 * Canonical phase-agent chain (happy path; transitions may skip stages per
 * core/phase-policy VALID_TRANSITIONS — types.ts PHASES is the authoritative order,
 * which includes init as the first phase).
 */

import { readFileSync } from "node:fs";
import { match, P } from "ts-pattern";
import type { HookHandler, HookResult, Phase, TaskGraph } from "../../types";
import { PHASE_ORDER, observeTaskGraphProjectBoundary } from "../../config";
import { CLARIFY_THRESHOLD } from "../../core/phase-policy";
import { PHASE_AGENT_MAP } from "../../core/agent-catalog-projections";
import { StateManager } from "../../state-manager";
import { parseWrittenPaths } from "../../parsers/parse-phase-artifacts";
import { parseSubagentLifecycleStdin } from "../../parsers/parse-subagent-lifecycle-input";
import { stripNamespace } from "../../utils/strip-namespace";
import { resolveAgentTranscriptPath, resolveAgentType } from "../../utils/agent-transcript-path";
import { parseSpecArtifactDirectory } from "../../core/phase-artifact-paths";
import { describeCause } from "../../utils/describe-cause";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import { readSettledJsonl } from "../../utils/read-settled-jsonl";
import {
  claudeFinalTurnHandedBack,
  claudeTranscriptCandidates,
  parseClaudeTranscript,
  type ClaudeTranscript,
} from "../../core/claude-transcript-projection";
import { captureDecomposeStop, decomposeAnswerOf, type DecomposeAnswer, type DecomposeStopOutcome } from "./decompose-capture-stop";
import { parseDecomposeAgentId, type AgentLiveness } from "../../core/decompose-capture";
import {
  applyEligiblePhaseTransition,
  decidePhaseResult,
  isPhaseResultEligible,
  notReadyDiagnostic,
  observePhaseEnd,
  transitionAuthority,
  transitionAuthorityMatches,
  transitionNotReady,
  type PhaseTransitionResolution,
} from "../helpers/phase-end-judgement";
import { refusePhaseEnd, releasePhaseAgent, stoppedPhaseAgent, type PhaseAgentStop } from "./phase-end-hold";
import { FILE_PHASE_END_BLOCK_COUNTER, type PhaseEndBlockCounter } from "./stop-block-counters";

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

/** `blocks` keeps how often a phase agent was held open over its artifact; production keeps files. */
const handler = (async (
  stdin: string,
  _args: string[],
  blocks: PhaseEndBlockCounter = FILE_PHASE_END_BLOCK_COUNTER,
): Promise<HookResult> => {
  const parsedInput = parseSubagentLifecycleStdin("SubagentStop", stdin);
  if (!parsedInput.ok) {
    return {
      kind: "error",
      message: `advance-phase: invalid SubagentStop input — phase transition NOT evaluated: ${parsedInput.error}`,
    };
  }
  const input = parsedInput.value;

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
  let state: TaskGraph;
  try {
    state = mgr.load();
  } catch (error) {
    return {
      kind: "error",
      message: `advance-phase: failed to read TaskGraph authority: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const initialPhaseRefusal = phaseAuthorityRefusal(state.current_phase, completedPhase);
  if (initialPhaseRefusal !== null) return initialPhaseRefusal;
  // The decompose agent moves no phase: its stop captures and admits its
  // answer where it was produced (ADR-0129).
  if (completedPhase === "decompose") return claudeDecomposeStop(mgr, input);
  // Every relative artifact path is probed against the project root that owns
  // this TaskGraph, not process.cwd(): the runtime's cwd may be a different
  // checkout (a parent session in the main checkout advancing a worktree run).
  const baseDir = observeTaskGraphProjectBoundary(mgr.getPath()).root;
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) {
    return { kind: "error", message: `advance-phase: ${specDir.message}; phase NOT advanced` };
  }

  // The transcript names what the agent wrote. Resolved, not read off the
  // payload: without the derived fallback a harness that sends no
  // `agent_transcript_path` records no spec_file/plan_file here and leans
  // entirely on the filesystem sweep of the judgement.
  const transcriptPath = resolveAgentTranscriptPath(input);
  if (input.agent_transcript_path?.trim() && transcriptPath === null) {
    return {
      kind: "error",
      message: `advance-phase: supplied transcript is unavailable: ${input.agent_transcript_path}`,
    };
  }
  let writtenPaths: readonly string[] | null = null;
  let transcript: ClaudeTranscript | null = null;
  if (transcriptPath) {
    try {
      const text = await readSettledJsonl(() => readFileSync(transcriptPath, "utf-8"));
      transcript = parseClaudeTranscript(text.split("\n"));
      writtenPaths = parseWrittenPaths(text);
    } catch (e) {
      return {
        kind: "error",
        message: `advance-phase: failed to read or parse transcript at ${transcriptPath}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  // Observe and judge before taking the TaskGraph lock. What is stored is the
  // parsed project-relative path, never the transcript's spelling (an absolute
  // path would bind the run to this checkout).
  const end = observePhaseEnd({ completedPhase, state, writtenPaths, specDir: specDir.value, baseDir });
  if (end.kind === "unobserved") {
    return { kind: "error", message: `advance-phase: failed to observe phase artifacts: ${describeCause(end.cause)}` };
  }

  // Record what the agent wrote even when the phase does not end: the
  // re-spawned agent is then judged on the document this one left.
  if (writtenPaths !== null) {
    const artifactAuthority = transitionAuthority(state);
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
        return Object.keys(end.updates).length > 0 ? { ...s, ...end.updates } : s;
      });
    } catch (e) {
      return {
        kind: "error",
        message: `advance-phase: failed to persist artifacts: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (artifactPhaseRefusal !== null) return artifactPhaseRefusal;
  }

  if (end.kind === "unjudged") {
    return { kind: "error", message: `advance-phase: phase artifact discovery failed: ${describeCause(end.cause)}` };
  }
  const { authority, resolution } = end.transition;
  const stop: PhaseAgentStop = {
    sessionId: input.session_id,
    phase: completedPhase,
    agent: stoppedPhaseAgent(input.agent_id?.trim() || null, transcript),
  };
  const decision = decidePhaseResult(resolution);
  if (decision.kind !== "advance") {
    return match(decision)
      .with({ kind: "refuse" }, ({ reason }): HookResult => ({
        kind: "error",
        message: `advance-phase: ${notReadyDiagnostic(completedPhase, reason)}; phase NOT advanced`,
      }))
      .with({ kind: "refuse-artifact" }, ({ reason }) => refusePhaseEnd(stop, notReadyDiagnostic(completedPhase, reason), blocks))
      .with({ kind: "note" }, ({ reason }) => passthroughDiagnostic(reason))
      .exhaustive();
  }
  const { transition } = decision;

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
      if (!transitionAuthorityMatches(s, authority)) {
        return {
          state: s,
          value: transitionNotReady("TaskGraph phase artifact authority changed after filesystem observation"),
        };
      }
      return {
        state: applyEligiblePhaseTransition(
          s,
          completedPhase,
          transition,
          new Date().toISOString(),
        ),
        value: transition,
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

  releasePhaseAgent(stop, blocks);
  process.stderr.write(`Phase advanced: ${completedPhase} → ${lockedOutcome.nextPhase}\n`);
  if (lockedOutcome.skipClarify) {
    process.stderr.write(`  (clarify auto-skipped: markers ≤ ${CLARIFY_THRESHOLD})\n`);
  }

  return { kind: "passthrough" };
}) satisfies HookHandler;

export default handler;
