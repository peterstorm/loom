/**
 * Antigravity CLI (`agy`) Child `Stop` handler: request-bound capture, phase
 * advancement (with phase-end hold & refusal-note publication), `agy`-native
 * implementation stop checks & Task settlement, and full cleanup (ADR-0233).
 */

import { match, P } from "ts-pattern";
import { observeTaskGraphProjectBoundary } from "../config";
import { isImplementationAgent, PHASE_AGENT_MAP } from "../core/agent-catalog-projections";
import {
  agyBashTestOutput,
  agyTranscriptCandidates,
  agyTranscriptWriteTargets,
  parseAgyTranscript,
} from "../core/agy-transcript-projection";
import { parseDecomposeAgentId } from "../core/decompose-capture";
import { environmentFault } from "../core/attempt-fault";
import { identifyImplementationAttempt } from "../core/implementation-binding";
import { parseSpecArtifactDirectory } from "../core/phase-artifact-paths";
import { parseAgentType, parseSessionId, readEvidence } from "../machine";
import { snapshotImplementationAttemptSidecar } from "../implementation-attempt-sidecar";
import { agyRunContext } from "../orchestration/agy-run-authority";
import { removeAgySpawnSidecar, type AgySpawnSidecar } from "../orchestration/agy-spawn-sidecar";
import { CLAUDE_TRANSCRIPT_MAX_BYTES, readClaudeTranscriptText } from "../orchestration/claude-transcript-file";
import { contractStubStopNote } from "../orchestration/contract-stub-materialization";
import { openRunDirectory } from "../orchestration/run-directory-handle";
import { observeTaskMutation } from "../orchestration/task-mutation-record";
import { observeTaskOwnerCheck } from "../orchestration/task-owner-check-record";
import { StateManager } from "../state-manager";
import { publishStopCheckNote } from "../stop-check-note-sidecar";
import { describeCause } from "../utils/describe-cause";
import { LOOM_COMMANDS } from "../utils/loom-package-root";
import { readSettledJsonl } from "../utils/read-settled-jsonl";
import { stripNamespace } from "../utils/strip-namespace";
import { observeChangedFileLint } from "../handlers/helpers/changed-file-lint-observation";
import {
  applyEligiblePhaseTransition,
  decidePhaseResult,
  isPhaseResultEligible,
  notReadyDiagnostic,
  observePhaseEnd,
  transitionAuthority,
  transitionAuthorityMatches,
} from "../handlers/helpers/phase-end-judgement";
import { parseRegisteredFacadeProgram } from "../handlers/helpers/programs";
import { PRODUCTION_STOP_CHECK_PORTS } from "../handlers/subagent-stop/acceptance-stop-check";
import cleanupSubagentFlag from "../handlers/subagent-stop/cleanup-subagent-flag";
import { captureDecomposeStop, decomposeAnswerOf } from "../handlers/subagent-stop/decompose-capture-stop";
import { categorize, stopCheckDecision } from "../handlers/subagent-stop/dispatch";
import { refusePhaseEnd, releasePhaseAgent, type PhaseAgentStop } from "../handlers/subagent-stop/phase-end-hold";
import { clearAgentBlocks, FILE_PHASE_END_BLOCK_COUNTER } from "../handlers/subagent-stop/stop-block-counters";
import { epochChangedFiles, runStopChecks } from "../handlers/subagent-stop/stop-checks";
import {
  claudeEpochLedger,
  runUpdateTaskStatus,
  type EvidenceSnapshot,
  type ImplementationTranscriptObservation,
} from "../handlers/subagent-stop/update-task-status";
import { rollbackTaskExecutionRegistration } from "../handlers/task-execution";
import {
  captureAgyStop,
  establishAgyStopRun,
  resolveAgyRequestAuthority,
  type AgyStopSubject,
} from "./capture-orchestration-result";
import {
  AGY_EMPTY_RESPONSE,
  agyContinueStop,
  readAgySpillFile,
  type AgyHookPayload,
  type AgyHookResponse,
} from "./payload";

const isNormalStop = (payload: AgyHookPayload): boolean =>
  payload.terminationReason === null || payload.terminationReason === "NO_TOOL_CALL";

function snapshotEvidence(rootConversationId: string): EvidenceSnapshot {
  const sessionId = parseSessionId(rootConversationId);
  if (sessionId === null) return { kind: "snapshot-failed" };
  try {
    return { kind: "snapshot", events: readEvidence(sessionId) };
  } catch (error) {
    process.stderr.write(`loom(agy): evidence snapshot failed: ${describeCause(error)}\n`);
    return { kind: "snapshot-failed" };
  }
}

async function cleanupAgyChild(payload: AgyHookPayload, agentType: string): Promise<void> {
  const claudeStopStdin = JSON.stringify({
    session_id: payload.rootConversationId,
    agent_id: payload.conversationId,
    agent_type: agentType,
  });
  try {
    const res = await cleanupSubagentFlag(claudeStopStdin, []);
    if (res.kind === "error" || res.kind === "block") {
      process.stderr.write(`loom(agy): cleanup-subagent-flag failed: ${res.message}\n`);
    }
  } catch (error) {
    process.stderr.write(`loom(agy): cleanup-subagent-flag crashed: ${describeCause(error)}\n`);
  }
  const clearWarnings = clearAgentBlocks(`${payload.rootConversationId}.${payload.conversationId}`);
  for (const warning of clearWarnings) process.stderr.write(`loom(agy): ${warning}\n`);
  removeAgySpawnSidecar(payload.rootConversationId, payload.conversationId);
}

async function readBoundedAgyTranscriptText(transcriptPath: string): Promise<string> {
  return readSettledJsonl(() => readClaudeTranscriptText(transcriptPath, CLAUDE_TRANSCRIPT_MAX_BYTES));
}

async function settleAgyDecompose(
  mgr: StateManager,
  payload: AgyHookPayload,
): Promise<AgyHookResponse | null> {
  const agentId = parseDecomposeAgentId(payload.conversationId);
  if (!agentId.ok) {
    process.stderr.write(`loom(agy): invalid decompose agent id: ${agentId.error}\n`);
    return null;
  }
  if (payload.transcriptPath === null) {
    process.stderr.write("loom(agy): decompose stop missing transcriptPath\n");
    return null;
  }
  let raw: string;
  try {
    raw = await readBoundedAgyTranscriptText(payload.transcriptPath);
  } catch (error) {
    process.stderr.write(`loom(agy): cannot read decompose transcript: ${describeCause(error)}\n`);
    return null;
  }
  const candidates = agyTranscriptCandidates(parseAgyTranscript(raw.split("\n")));
  if (!candidates.ok) {
    process.stderr.write(`loom(agy): corrupt decompose transcript: ${candidates.error}\n`);
    return null;
  }
  const liveness = isNormalStop(payload)
    ? { kind: "live" as const }
    : { kind: "handed-back" as const, why: `agy child terminated (${payload.terminationReason})` };
  const outcome = await captureDecomposeStop({
    store: mgr,
    statePath: mgr.getPath(),
    agentId: agentId.value,
    answer: decomposeAnswerOf(candidates.value),
    liveness,
    now: new Date().toISOString(),
  });
  return match(outcome)
    .with({ kind: "hold-open" }, ({ message }) => agyContinueStop(message))
    .with({ kind: "admitted" }, { kind: "not-in-decompose" }, () => null)
    .with({ kind: P.union("refused", "failed") }, ({ message }) => {
      process.stderr.write(`loom(agy): decompose capture failed: ${message}\n`);
      return null;
    })
    .exhaustive();
}

type PhaseWrittenPathsResult =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "observed"; paths: readonly string[] }>
  | Readonly<{ kind: "failed"; reason: string }>;

async function readPhaseWrittenPaths(transcriptPath: string | null): Promise<PhaseWrittenPathsResult> {
  if (transcriptPath === null) return { kind: "absent" };
  let raw: string;
  try {
    raw = await readBoundedAgyTranscriptText(transcriptPath);
  } catch (error) {
    return { kind: "failed", reason: `cannot read phase transcript: ${describeCause(error)}` };
  }
  const transcript = parseAgyTranscript(raw.split("\n"));
  const badLine = transcript.lines.find((line) => line.kind === "json-error");
  if (badLine !== undefined && badLine.kind === "json-error") {
    return { kind: "failed", reason: `corrupt agy phase transcript JSON at line ${badLine.lineNumber}: ${badLine.error}` };
  }
  return { kind: "observed", paths: agyTranscriptWriteTargets(transcript) };
}

function handleRefusedAgyPhase(
  payload: AgyHookPayload,
  phase: NonNullable<(typeof PHASE_AGENT_MAP)[string]>,
  diagnostic: string,
): AgyHookResponse | null {
  const agent: PhaseAgentStop["agent"] = isNormalStop(payload)
    ? { kind: "reachable", agentId: payload.conversationId }
    : { kind: "unreachable", agentId: payload.conversationId, why: `agy child terminated (${payload.terminationReason})` };
  const outcome = refusePhaseEnd(
    { sessionId: payload.rootConversationId, phase, agent },
    diagnostic,
    FILE_PHASE_END_BLOCK_COUNTER,
  );
  if (outcome.kind === "block") return agyContinueStop(outcome.message);
  if (outcome.kind === "error") process.stderr.write(`loom(agy): ${outcome.message}\n`);
  return null;
}

async function persistPhaseArtifactUpdates(
  mgr: StateManager,
  completedPhase: NonNullable<(typeof PHASE_AGENT_MAP)[string]>,
  state: ReturnType<StateManager["load"]>,
  updates: Readonly<Record<string, unknown>>,
): Promise<void> {
  if (Object.keys(updates).length === 0) return;
  const artifactAuth = transitionAuthority(state);
  await mgr.update((s) =>
    isPhaseResultEligible(s.current_phase, completedPhase) && transitionAuthorityMatches(s, artifactAuth)
      ? { ...s, ...updates }
      : s,
  );
}

async function settleAgyPhase(
  mgr: StateManager,
  payload: AgyHookPayload,
  agentType: string,
): Promise<AgyHookResponse | null> {
  const completedPhase = PHASE_AGENT_MAP[agentType];
  if (completedPhase === undefined) return null;
  const state = mgr.load();
  if (!isPhaseResultEligible(state.current_phase, completedPhase)) return null;
  if (completedPhase === "decompose") return settleAgyDecompose(mgr, payload);

  const baseDir = observeTaskGraphProjectBoundary(mgr.getPath()).root;
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) {
    process.stderr.write(`loom(agy): invalid spec artifact directory: ${specDir.message}\n`);
    return null;
  }

  const written = await readPhaseWrittenPaths(payload.transcriptPath);
  if (written.kind === "failed") {
    process.stderr.write(`loom(agy): phase ${completedPhase} advancement aborted: ${written.reason}\n`);
    return null;
  }
  const writtenPaths = written.kind === "observed" ? written.paths : null;
  const end = observePhaseEnd({ completedPhase, state, writtenPaths, specDir: specDir.value, baseDir });
  if (end.kind === "unobserved") {
    process.stderr.write(`loom(agy): phase ${completedPhase} end unobserved: ${describeCause(end.cause)}\n`);
    return null;
  }
  if (writtenPaths !== null) await persistPhaseArtifactUpdates(mgr, completedPhase, state, end.updates);
  if (end.kind === "unjudged") {
    process.stderr.write(`loom(agy): phase ${completedPhase} end unjudged: ${describeCause(end.cause)}\n`);
    return null;
  }

  const { authority, resolution } = end.transition;
  const decision = decidePhaseResult(resolution);
  if (decision.kind === "refuse-artifact" || decision.kind === "refuse") {
    return handleRefusedAgyPhase(payload, completedPhase, notReadyDiagnostic(agentType, decision.reason));
  }
  if (decision.kind !== "advance") return null;

  await mgr.update((s) =>
    isPhaseResultEligible(s.current_phase, completedPhase) && transitionAuthorityMatches(s, authority)
      ? applyEligiblePhaseTransition(s, completedPhase, decision.transition, new Date().toISOString())
      : s,
  );
  releasePhaseAgent(
    { sessionId: payload.rootConversationId, phase: completedPhase, agent: { kind: "reachable", agentId: payload.conversationId } },
    FILE_PHASE_END_BLOCK_COUNTER,
  );
  return null;
}

async function readAgyImplementationTranscript(
  transcriptPath: string | null,
  childConversationId: string,
): Promise<ImplementationTranscriptObservation> {
  if (transcriptPath === null) {
    return {
      kind: "fault",
      fault: environmentFault("transcript-unavailable", "Antigravity CLI transcript unavailable: no transcriptPath supplied"),
    };
  }
  let raw: string;
  try {
    raw = await readBoundedAgyTranscriptText(transcriptPath);
  } catch (error) {
    return {
      kind: "fault",
      fault: environmentFault("transcript-unavailable", `Antigravity CLI transcript unreadable: ${describeCause(error)}`),
    };
  }
  const transcript = parseAgyTranscript(raw.split("\n"));
  const badLine = transcript.lines.find((line) => line.kind === "json-error");
  if (badLine !== undefined && badLine.kind === "json-error") {
    return {
      kind: "fault",
      fault: environmentFault("transcript-malformed", `corrupt agy transcript JSON at line ${badLine.lineNumber}: ${badLine.error}`),
    };
  }
  return {
    kind: "observed",
    filesModified: agyTranscriptWriteTargets(transcript),
    bashTestOutput: agyBashTestOutput(transcript, childConversationId, readAgySpillFile),
  };
}

async function runAgyImplStopChecks(
  mgr: StateManager,
  payload: AgyHookPayload,
  agentType: string,
  evidenceSnapshot: EvidenceSnapshot,
  sidecar: Extract<ReturnType<typeof snapshotImplementationAttemptSidecar>, { kind: "authority-observed" }>["sidecar"],
): Promise<AgyHookResponse | null> {
  const hookStartedAtMs = PRODUCTION_STOP_CHECK_PORTS.now();
  const stubNote = await contractStubStopNote(mgr, sidecar.authority.taskId);
  const epoch = claudeEpochLedger(
    evidenceSnapshot.kind === "snapshot"
      ? { kind: "read", records: evidenceSnapshot.events }
      : { kind: "unreadable", reason: `evidence snapshot failed for session ${sidecar.sessionId}` },
    sidecar.agentId,
    parseAgentType(agentType),
  );
  const outcome = await runStopChecks({
    loadGraph: () => mgr.load(),
    stateFilePath: mgr.getPath(),
    taskId: sidecar.authority.taskId,
    attempt: sidecar.authority.authorityDigest,
    agentKey: `${sidecar.sessionId}.${sidecar.agentId}`,
    changedFiles: epochChangedFiles(epoch, PRODUCTION_STOP_CHECK_PORTS),
    taskMutation: observeTaskMutation(LOOM_COMMANDS),
    taskOwnerCheck: observeTaskOwnerCheck(LOOM_COMMANDS),
    lint: observeChangedFileLint,
    hookStartedAtMs,
    undelivered: async (blockMessage) => isNormalStop(payload)
      ? null
      : `${blockMessage}\n(agy child terminated (${payload.terminationReason}) and cannot be held open: it settles now, and the Wave Gate judges the Task.)`,
  }, PRODUCTION_STOP_CHECK_PORTS);
  const decision = stopCheckDecision(stubNote, outcome);
  if (decision.kind === "block") return agyContinueStop(decision.message);
  if (decision.note !== null) {
    const published = publishStopCheckNote(sidecar.sessionId, sidecar.agentId, {
      taskId: sidecar.authority.taskId,
      message: decision.note,
    });
    if (!published.ok) {
      process.stderr.write(`loom(agy): failed to publish stop-check note for ${sidecar.authority.taskId}: ${published.reason}\n`);
    }
  }
  return null;
}

async function settleAgyImpl(
  mgr: StateManager,
  payload: AgyHookPayload,
  agentType: string,
  evidenceSnapshot: EvidenceSnapshot,
): Promise<AgyHookResponse | null> {
  const sidecarObservation = snapshotImplementationAttemptSidecar(payload.rootConversationId, payload.conversationId);
  if (sidecarObservation.kind === "authority-observed") {
    const held = await runAgyImplStopChecks(mgr, payload, agentType, evidenceSnapshot, sidecarObservation.sidecar);
    if (held !== null) return held;
  }

  const claudeStopStdin = JSON.stringify({
    session_id: payload.rootConversationId,
    agent_id: payload.conversationId,
    agent_type: agentType,
  });
  const settled = await runUpdateTaskStatus(
    claudeStopStdin,
    [],
    evidenceSnapshot,
    sidecarObservation,
    () => readAgyImplementationTranscript(payload.transcriptPath, payload.conversationId),
    "Antigravity CLI",
  );
  if (settled.kind === "error" || settled.kind === "block") {
    process.stderr.write(`loom(agy): update-task-status failed: ${settled.message}\n`);
  }
  return null;
}

/** Whether this correlated run owns the child's completion (true = skip legacy TaskGraph settlement; fail closed on unreadable). */
function isRunOwnedCompletion(
  program: string,
  runsRoot: string,
  runDirectory: string,
): boolean {
  if (program !== "wave-gate") return true;
  const opened = openRunDirectory(runsRoot, runDirectory);
  if (!opened.ok) {
    process.stderr.write(`loom(agy): cannot open run directory for wave-gate check (failing closed): ${opened.error.message}\n`);
    return true;
  }
  const reg = opened.value.readProgramRegistration();
  if (!reg.ok) {
    process.stderr.write(`loom(agy): cannot read wave-gate registration (failing closed): ${reg.error.message}\n`);
    return true;
  }
  const parsed = parseRegisteredFacadeProgram(reg.value);
  return parsed?.kind === "registered" && parsed.program.kind === "wave-gate" && parsed.program.schemaVersion === 2;
}

async function settleAgyTaskGraph(
  payload: AgyHookPayload,
  agentType: string,
  evidenceSnapshot: EvidenceSnapshot,
): Promise<AgyHookResponse | null> {
  let mgr: StateManager | null;
  try {
    mgr = StateManager.fromLocalSession(payload.rootConversationId, payload.cwd);
  } catch (error) {
    process.stderr.write(`loom(agy): cannot resolve TaskGraph for child stop: ${describeCause(error)}\n`);
    return null;
  }
  if (mgr === null) return null;
  const category = categorize(agentType);
  if (category === "phase") return settleAgyPhase(mgr, payload, agentType);
  if (category === "impl") return settleAgyImpl(mgr, payload, agentType, evidenceSnapshot);
  return null;
}

/** Run request-bound capture and return whether the stop is fully settled (skip TaskGraph settlement). */
async function captureRunBoundAgyStop(
  payload: AgyHookPayload,
  agentType: string,
  spawnPrompt: string,
): Promise<boolean> {
  const subject: AgyStopSubject = {
    rootConversationId: payload.rootConversationId,
    childConversationId: payload.conversationId,
    transcriptPath: payload.transcriptPath,
    agentType,
    spawnPrompt,
  };
  const established = await establishAgyStopRun(subject, agyRunContext(payload.rootConversationId));
  if (!established.ok) {
    process.stderr.write(`loom(agy): request-bound capture rejected: ${established.message}\n`);
    return true;
  }
  const capture = await captureAgyStop(subject, established.value);
  if (capture.kind === "error") {
    process.stderr.write(`loom(agy): capture failed: ${capture.message}\n`);
    return true;
  }
  const resolved = resolveAgyRequestAuthority(payload.conversationId, established.value);
  if (!resolved.ok) {
    process.stderr.write(`loom(agy): request authority failed: ${resolved.message}\n`);
    return true;
  }
  if (resolved.bound === null) return false;
  if (resolved.bound.request.role !== agentType) {
    process.stderr.write(`loom(agy): child role ${agentType} does not match issued request role ${resolved.bound.request.role}\n`);
    return true;
  }
  return isRunOwnedCompletion(resolved.bound.request.program, resolved.bound.run.runsRoot, resolved.bound.run.runDirectory);
}

async function rollbackPendingAgyImplReservation(
  payload: AgyHookPayload,
  sidecar: AgySpawnSidecar,
  agentType: string,
): Promise<void> {
  if (!isImplementationAgent(agentType)) return;
  let mgr: StateManager | null;
  try {
    mgr = StateManager.fromLocalSession(payload.rootConversationId, payload.cwd);
  } catch (error) {
    process.stderr.write(`loom(agy): cannot inspect TaskGraph for pending stop rollback: ${describeCause(error)}\n`);
    return;
  }
  if (mgr === null) return;
  const identified = identifyImplementationAttempt({ kind: "prompt", text: sidecar.prompt }, mgr.load());
  if (identified.kind !== "identified") return;
  const rolled = await rollbackTaskExecutionRegistration([identified.authority], payload.cwd);
  if (rolled.kind === "error" || rolled.kind === "block") {
    process.stderr.write(`loom(agy): pending stop reservation rollback failed: ${rolled.message}\n`);
  }
}

/** Child `Stop` handler for a Loom-owned `agy` subagent. */
export async function handleAgyChildStop(
  payload: AgyHookPayload,
  sidecar: AgySpawnSidecar,
): Promise<AgyHookResponse> {
  const agentType = stripNamespace(sidecar.agentType);
  // A child that never reached startState:"ready" never initialized; release any pending reservation and clean up without burning capture or TaskGraph state.
  if (sidecar.startState !== "ready") {
    if (sidecar.startState === "pending") {
      await rollbackPendingAgyImplReservation(payload, sidecar, agentType);
    }
    await cleanupAgyChild(payload, agentType);
    return AGY_EMPTY_RESPONSE;
  }
  // Background tasks still running on a normal turn wait for wakeup; non-normal terminations proceed straight to settlement/cleanup.
  if (payload.fullyIdle === false && isNormalStop(payload)) return AGY_EMPTY_RESPONSE;

  const evidenceSnapshot = snapshotEvidence(payload.rootConversationId);
  let holdResponse: AgyHookResponse | null = null;
  try {
    if (await captureRunBoundAgyStop(payload, agentType, sidecar.prompt)) {
      return AGY_EMPTY_RESPONSE;
    }
    holdResponse = await settleAgyTaskGraph(payload, agentType, evidenceSnapshot);
    return holdResponse ?? AGY_EMPTY_RESPONSE;
  } finally {
    if (holdResponse === null) {
      await cleanupAgyChild(payload, agentType);
    }
  }
}
