/**
 * SubagentStop dispatcher — routes by agent_type to relevant handlers.
 * Invoked via the dispatch.sh shim; reads stdin once, calls only relevant
 * handlers.
 */

import { observeChangedFileLint } from "../helpers/changed-file-lint-observation";
import { match } from "ts-pattern";
import type { HookHandler, HookResult } from "../../types";
import type { AgentRequestAuthority } from "../../core/orchestration-contract";
import { PHASE_AGENT_MAP, IMPL_AGENTS, REVIEW_SUB_AGENTS } from "../../core/agent-catalog-projections";
import { StateManager } from "../../state-manager";
import { stripNamespace } from "../../utils/strip-namespace";
import { resolveAgentType } from "../../utils/agent-transcript-path";
import { parseAgentType, parseReportedAgentId, parseSessionId, readActiveAgentRoles, readEvidence } from "../../machine";
import { ensureRosteredImplementationBinding, suppliedTranscript } from "../implementation-binding";
import { PENDING_BINDING_ESCALATION } from "../../core/implementation-binding";
import { parseSubagentLifecycleStdin, type SubagentLifecycleInput } from "../../parsers/parse-subagent-lifecycle-input";
import { claudeRunContext, type ClaudeRunAuthority } from "../../orchestration/claude-run-authority";
import type { RunLocation } from "../../orchestration/session-run-bindings";
import { openRunDirectory } from "../../orchestration/run-directory-handle";
import { parseRegisteredFacadeProgram, reviewerProtocolResolver } from "../helpers/programs";

import {
  captureClaudeStop,
  establishClaudeStopRun,
  resolveClaudeRequestAuthority,
} from "./capture-orchestration-result";
import cleanupSubagentFlag from "./cleanup-subagent-flag";
import advancePhase from "./advance-phase";
import { runUpdateTaskStatus, type EvidenceSnapshot } from "./update-task-status";
import storeReviewerFindings from "./store-reviewer-findings";
import { runStoreSpecCheckFindings } from "./store-spec-check-findings";
import { passthroughDiagnostic } from "../../utils/hook-diagnostic";
import { PRODUCTION_STOP_CHECK_PORTS, type StopCheckShellPorts } from "./acceptance-stop-check";
import { epochChangedFiles, runStopChecks } from "./stop-checks";
import type { StopChecksOutcome } from "../../core/affected-stop-check-types";
import { claudeEpochLedger } from "./update-task-status";
import { publishStopCheckNote } from "../../stop-check-note-sidecar";
import { contractStubStopNote } from "../../orchestration/contract-stub-materialization";
import { observeTaskMutation } from "../../orchestration/task-mutation-record";
import { observeTaskOwnerCheck } from "../../orchestration/task-owner-check-record";
import { LOOM_COMMANDS } from "../../utils/loom-package-root";
import { readFileSync } from "node:fs";
import { claudeFinalTurnHandedBack, parseClaudeTranscript } from "../../core/claude-transcript-projection";
import { resolveAgentTranscriptPath } from "../../utils/agent-transcript-path";
import { readSettledJsonl } from "../../utils/read-settled-jsonl";

/**
 * Whether this stop is final: the agent already handed its report back with
 * `SubagentHandback`, so a block cannot keep it working. Read only when a stop
 * check would block. Any read fault answers false, which keeps the block.
 */
export type StopFinality = (input: SubagentLifecycleInput) => Promise<boolean>;

export const transcriptStopFinality: StopFinality = async (input) => {
  try {
    const path = resolveAgentTranscriptPath(input);
    if (path === null) return false;
    const raw = await readSettledJsonl(() => readFileSync(path, "utf-8"));
    return claudeFinalTurnHandedBack(parseClaudeTranscript(raw.split("\n")));
  } catch {
    return false;
  }
};

/** The note a block becomes when the agent can no longer be held open. */
export const handedBackBlockNote = (blockMessage: string): string =>
  `${blockMessage}\n(The agent already ended its turn with SubagentHandback, so this stop cannot be held open: ` +
  "it settles now, and the Wave Gate judges the Task.)";

import {
  snapshotImplementationAttemptSidecar,
  type ImplementationAuthorityObservation,
} from "../../implementation-attempt-sidecar";

/** What a stop does once its checks ran: block (the same agent keeps
 *  working), or settle with the note it reports, if any. */
export type StopCheckDecision =
  | Readonly<{ kind: "block"; message: string }>
  | Readonly<{ kind: "settle"; note: string | null }>;

/**
 * The stop's decision from the contract stub note and the stop checks'
 * outcome. The checks' own message comes first: a note, a block, or — when
 * `handedBack` says the agent already ended its turn with SubagentHandback,
 * read only for a block — the handed-back block note the stop settles with.
 * The stub note is prefixed once, here, to whichever message the stop reports.
 */
export async function stopCheckDecision(
  stubNote: string | null,
  outcome: StopChecksOutcome,
  handedBack: () => Promise<boolean>,
): Promise<StopCheckDecision> {
  const checked: StopCheckDecision = outcome.kind === "block"
    ? await handedBack()
      ? { kind: "settle", note: handedBackBlockNote(outcome.message) }
      : { kind: "block", message: outcome.message }
    : { kind: "settle", note: outcome.kind === "note" ? outcome.message : null };
  const prefixed = (message: string): string => (stubNote === null ? message : `${stubNote}\n${message}`);
  return match(checked)
    .with({ kind: "block" }, ({ message }): StopCheckDecision => ({ kind: "block", message: prefixed(message) }))
    .with({ kind: "settle" }, ({ note }): StopCheckDecision => ({ kind: "settle", note: note === null ? stubNote : prefixed(note) }))
    .exhaustive();
}

type AgentCategory = "phase" | "impl" | "review" | "spec-check" | "unknown";

export function categorize(agentType: string): AgentCategory {
  if (PHASE_AGENT_MAP[agentType]) return "phase";
  if (IMPL_AGENTS.has(agentType)) return "impl";
  if (agentType === "spec-check-invoker") return "spec-check";
  if (REVIEW_SUB_AGENTS.has(agentType)) return "review";
  return "unknown";
}

/**
 * A rostered implementation Agent can reach SubagentStop still PENDING: its
 * binding is normally established by block-direct-edits before its first
 * write decision, and an Agent may never write (or run with the PreToolUse
 * hooks unavailable). Its transcript
 * exists now, so the binding is attempted once more from its OWN first prompt.
 * A binding that still cannot be proven stays an explicit missing-sidecar
 * observation carrying the reason: settlement then preserves execution
 * authority, and no other Task is ever settled in its place.
 */
function bindPendingImplementationAtStop(
  input: Readonly<{ session_id?: string; agent_id?: string; agent_transcript_path?: string }>,
  observation: ImplementationAuthorityObservation,
): ImplementationAuthorityObservation {
  if (observation.kind !== "authority-unavailable" || observation.failure.kind !== "missing-sidecar") return observation;
  const sessionId = parseSessionId(input.session_id ?? "");
  const agentId = parseReportedAgentId(input.agent_id ?? "");
  if (sessionId === null || agentId === null) return observation;
  const outcome = ensureRosteredImplementationBinding({
    sessionId,
    agentId,
    roster: readActiveAgentRoles(sessionId),
    ...suppliedTranscript(input.agent_transcript_path),
  });
  if (outcome === null) return observation;
  if (outcome.kind === "bound") return snapshotImplementationAttemptSidecar(sessionId, agentId);
  return Object.freeze({
    kind: "authority-unavailable",
    failure: Object.freeze({
      kind: "missing-sidecar",
      message: `implementation binding was still pending at SubagentStop and is ${outcome.kind}: ${outcome.reason}` +
        (outcome.kind === "pending" ? `. ${PENDING_BINDING_ESCALATION}` : ""),
    }),
  });
}

/** The session's TaskGraph manager, or the fault (if any) that kept it from resolving. */
type SessionManagerResolution =
  | Readonly<{ kind: "resolved"; manager: StateManager }>
  | Readonly<{ kind: "unresolved"; cause?: unknown }>;

function resolveSessionManager(sessionId: string | undefined): SessionManagerResolution {
  try {
    const manager = StateManager.fromSession(sessionId);
    return manager === null ? { kind: "unresolved" } : { kind: "resolved", manager };
  } catch (cause) {
    return { kind: "unresolved", cause };
  }
}

export const runDispatch = async (
  stdin: string,
  args: string[],
  cleanup: HookHandler = cleanupSubagentFlag,
  stopCheckPorts: StopCheckShellPorts = PRODUCTION_STOP_CHECK_PORTS,
  stopFinality: StopFinality = transcriptStopFinality,
): Promise<HookResult> => {
  // The hook budget (FR-025) is measured from the hook clock's first reading.
  const hookStartedAtMs = stopCheckPorts.now();
  const parsedInput = parseSubagentLifecycleStdin("SubagentStop", stdin);
  if (!parsedInput.ok) {
    // No trustworthy session or Agent identity exists, so cleanup cannot be
    // named. Fail closed rather than reporting a successful stop that settled
    // nothing and may have leaked runtime authority.
    return {
      kind: "error",
      message: `dispatch: invalid SubagentStop input — cleanup skipped, bindings may leak: ${parsedInput.error}`,
    };
  }
  const input = parsedInput.value;

  // Category handlers are evidence boundaries, not best-effort side effects:
  // a child that reports an error (e.g. storeReviewerFindings could not read
  // the reviewer transcript) must surface as a failed SubagentStop, or a wave
  // can look clean while review evidence was silently lost. Cleanup runs after
  // category settlement so the exact TaskGraph pointer lease remains live for
  // every handler that resolves session authority.
  type ChildFailure = Extract<HookResult, { kind: "error" | "block" }>;
  const runChild = async (name: string, fn: () => Promise<HookResult>): Promise<ChildFailure | null> => {
    try {
      const result = await fn();
      if (result.kind === "error" || result.kind === "block") return result;
      return null;
    } catch (e) {
      const message = `${name} crashed: ${e instanceof Error ? e.message : String(e)}`;
      process.stderr.write(`ERROR in ${name}: ${message}\n`);
      return { kind: "error", message };
    }
  };

  // Cleanup is available to every post-parse failure boundary. It never
  // preempts the category's one chance to settle protected state, but routing,
  // capture, and authority faults must all release their runtime capabilities.
  const runCleanup = async (): Promise<string | null> => {
    try {
      const cleanupResult = await cleanup(stdin, args);
      return cleanupResult.kind === "error" || cleanupResult.kind === "block"
        ? cleanupResult.message
        : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`ERROR in cleanupSubagentFlag: ${message}\n`);
      return `cleanupSubagentFlag crashed: ${message}`;
    }
  };
  const errorAfterCleanup = async (failure: string): Promise<HookResult> => {
    const cleanupFailure = await runCleanup();
    return {
      kind: "error",
      message: cleanupFailure === null
        ? failure
        : `${failure}; cleanup also failed: ${cleanupFailure}`,
    };
  };

  // Snapshot the ledger BEFORE cleanup unbinds: attribution runs through the
  // live binding, so once cleanup has unbound it update-task-status can no
  // longer tell this epoch's records apart from a sibling's in the file on
  // disk. It must judge from the pre-unbind snapshot instead. (The bind itself
  // no longer truncates — machine/ledger.ts's `bindMachineAgent` documents why
  // that was removed.) The EvidenceSnapshot union (owned by
  // update-task-status.ts — keep both sides in sync) keeps a FAILED read
  // distinct from a genuinely empty ledger: downstream labels the verdict
  // snapshot-read-failed instead of minting a misleading "degraded".
  // Parse the session id once at this boundary — an unparseable id can name no
  // ledger file, so the snapshot is a (typed) failed read, not empty.
  const sessionId = input.session_id ? parseSessionId(input.session_id) : null;
  let evidenceSnapshot: EvidenceSnapshot;
  if (sessionId === null) {
    process.stderr.write(
      `dispatch: evidence snapshot failed for ${input.session_id ?? "(missing)"}: invalid session id\n`,
    );
    evidenceSnapshot = { kind: "snapshot-failed" };
  } else {
    try {
      evidenceSnapshot = { kind: "snapshot", events: readEvidence(sessionId) };
    } catch (e) {
      process.stderr.write(
        `dispatch: evidence snapshot failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}\n`,
      );
      evidenceSnapshot = { kind: "snapshot-failed" };
    }
  }

  // Request-bound capture runs BEFORE any legacy routing, and before the task
  // graph is resolved at all. Both orderings are load-bearing: the graph lookup
  // below returns early when there is none, which would skip capture for every
  // standalone run; and repository metadata is not request authority, so a
  // metadata fault must not prevent a reserved result from being captured.
  //
  // The run this stop speaks for is established ONCE (explicit environment
  // authority, else the Claude Code session run binding) and that one value is
  // threaded through capture, request resolution, and the reviewer-protocol
  // read below, so no step can re-derive a different run.
  let captureFailure: string | null = null;
  let runAuthority: ClaudeRunAuthority = { kind: "unbound" };
  try {
    const established = await establishClaudeStopRun(input, claudeRunContext(input.session_id));
    if (!established.ok) {
      captureFailure = `request-bound capture rejected: ${established.message}`;
    } else {
      runAuthority = established.value;
      const capture = await captureClaudeStop(input, runAuthority);
      if (capture.kind === "error") captureFailure = capture.message;
    }
  } catch (error) {
    captureFailure = `captureOrchestrationResult crashed: ${error instanceof Error ? error.message : String(error)}`;
    process.stderr.write(`ERROR in captureOrchestrationResult: ${captureFailure}\n`);
  }

  // Which PROGRAM a stop belongs to decides whether legacy category settlement
  // applies at all, and it is decided from the same correlation, in the same
  // run, the capture above used.
  let requestBinding: Readonly<{ request: AgentRequestAuthority; run: RunLocation }> | null = null;
  if (captureFailure === null) {
    const resolved = resolveClaudeRequestAuthority(input, runAuthority);
    if (resolved.ok) requestBinding = resolved.bound;
    else captureFailure = `request authority resolution failed: ${resolved.message}`;
  }
  const requestAuthority = requestBinding?.request ?? null;

  if (captureFailure !== null) return errorAfterCleanup(captureFailure);

  // Request-bound non-Wave programs own no TaskGraph mutation. A successful
  // capture is their complete SubagentStop settlement; falling through would
  // falsely require unrelated protected state and report an error after the
  // Run Directory had already accepted the evidence. They never need weaker
  // transcript metadata or implementation-sidecar routing observations.
  if (requestAuthority !== null && requestAuthority.program !== "wave-gate") {
    const cleanupFailure = await runCleanup();
    return cleanupFailure === null
      ? { kind: "passthrough" }
      : { kind: "error", message: cleanupFailure };
  }

  // Resolve legacy routing only after request authority. Claude may omit
  // agent_type, so this can touch transcript metadata; every filesystem fault
  // is converted to an explicit settlement failure and still runs cleanup.
  let resolvedAgentType: string;
  let sidecarObservation: ImplementationAuthorityObservation;
  try {
    resolvedAgentType = resolveAgentType(input);
    sidecarObservation = bindPendingImplementationAtStop(input, snapshotImplementationAttemptSidecar(
      input.session_id ?? "",
      input.agent_id ?? "",
    ));
  } catch (error) {
    const routingFailure = `dispatch: routing observation failed: ${error instanceof Error ? error.message : String(error)}`;
    return errorAfterCleanup(routingFailure);
  }

  // A request-bound Wave Gate stop is routed only by the exact engine-issued
  // role that capture resolved from the correlator and immutable reservation.
  // Reported/transcript metadata may be absent, but a contradictory role is a
  // refusal rather than an opportunity to settle one request through another
  // role's TaskGraph transition.
  let category: AgentCategory;
  if (requestBinding !== null) {
    const { request: issued, run: requestRun } = requestBinding;
    const authorityRole = stripNamespace(issued.role);
    const authorityCategory = categorize(authorityRole);
    if (authorityCategory !== "review" && authorityCategory !== "spec-check") {
      const message = `Wave Gate request ${issued.requestId} has unroutable issued role ${JSON.stringify(issued.role)}`;
      return errorAfterCleanup(message);
    }
    const reportedRole = stripNamespace(resolvedAgentType);
    if (reportedRole !== "" && reportedRole !== authorityRole) {
      const message = `Wave Gate request ${issued.requestId} is issued to ${JSON.stringify(issued.role)}, ` +
        `but SubagentStop reported ${JSON.stringify(resolvedAgentType)}`;
      return errorAfterCleanup(message);
    }
    category = authorityCategory;
    if (category === "review") {
      const opened = openRunDirectory(requestRun.runsRoot, requestRun.runDirectory);
      if (!opened.ok) return errorAfterCleanup(opened.error.message);
      const raw = opened.value.readProgramRegistration();
      if (!raw.ok) return errorAfterCleanup(raw.error.message);
      const registered = parseRegisteredFacadeProgram(raw.value);
      if (registered.kind !== "registered" || registered.program.kind !== "wave-gate") {
        return errorAfterCleanup("registered Wave reviewer authority unavailable; legacy settlement refused");
      }
      if (registered.program.schemaVersion === 2) {
        // Capture is complete. Registered resume owns admission, bounded retry,
        // and locked Task settlement; never also merge/count-poll these bytes.
        // It also refuses a packet it cannot read, which is no fault of this stop (ADR-0206).
        const cleanupFailure = await runCleanup();
        return cleanupFailure === null
          ? { kind: "passthrough" }
          : { kind: "error", message: cleanupFailure };
      }
      const protocol = reviewerProtocolResolver(opened.value, registered.program)(issued);
      if (!protocol.ok) return errorAfterCleanup(protocol.error.message);
    }
  } else {
    // A valid sidecar is engine-issued implementation routing authority. Claude
    // may omit or corrupt agent_type metadata, so routing cannot be conditional
    // on that weaker field. Unavailable sidecars do not reclassify unrelated
    // agents.
    category = sidecarObservation.kind === "authority-observed"
      ? "impl"
      : categorize(stripNamespace(resolvedAgentType));
  }
  const authorityObservation: ImplementationAuthorityObservation | undefined = category === "impl"
    ? sidecarObservation
    : undefined;
  const specCheckRequestAuthority = category === "spec-check" ? requestAuthority : null;
  const settlementStdin = requestAuthority === null
    ? stdin
    : JSON.stringify({ ...input, agent_type: requestAuthority.role });

  const noTaskGraphDiagnostic = (cause?: unknown): string =>
    `[loom] dispatch: no task graph resolvable for session ${JSON.stringify(input.session_id ?? "")}` +
    (cause === undefined ? "" : `: ${cause instanceof Error ? cause.message : String(cause)}`) +
    " — SubagentStop recorded NOTHING (task status, test evidence and findings all skipped)";
  const taskGraphRequired = category !== "unknown" || resolvedAgentType === "";
  const unresolvedTaskGraph = async (cause?: unknown): Promise<HookResult> => {
    const graphFailure = noTaskGraphDiagnostic(cause);
    if (taskGraphRequired) process.stderr.write(`${graphFailure}\n`);
    const cleanupFailure = await runCleanup();
    if (cleanupFailure !== null) {
      return { kind: "error", message: `${graphFailure}; cleanup also failed: ${cleanupFailure}` };
    }
    return taskGraphRequired
      ? { kind: "error", message: graphFailure }
      : passthroughDiagnostic(`${graphFailure}\n`);
  };

  // Known Loom categories require exact TaskGraph authority. Only an explicitly
  // named custom agent may legitimately have no graph and pass through.
  const resolution = resolveSessionManager(input.session_id);
  if (resolution.kind === "unresolved") return unresolvedTaskGraph(resolution.cause);
  const { manager } = resolution;

  // The stop checks (acceptance, affected tests, the Task mutation and owner records) run before settlement
  // and before cleanup: a blocked stop keeps this same agent working, so
  // nothing may settle the Task or release the agent's runtime bindings. They
  // are total and fail open. The changed files come from this agent's own
  // epoch in the pre-unbind snapshot, the same epoch settlement judges.
  let stopCheckNote: string | undefined;
  if (category === "impl" && sidecarObservation.kind === "authority-observed") {
    const { sidecar } = sidecarObservation;
    // A contract Task's stop first writes the stubs its contract's acceptance
    // tests import (AD-9), so the stop checks below already see them. Total:
    // what it cannot stub is a note, never a block.
    const stubNote = await contractStubStopNote(manager, sidecar.authority.taskId);
    if (stubNote !== null) process.stderr.write(`[loom] ${stubNote}\n`);
    const epoch = claudeEpochLedger(
      evidenceSnapshot.kind === "snapshot"
        ? { kind: "read", records: evidenceSnapshot.events }
        : { kind: "unreadable", reason: `the evidence snapshot for session ${sidecar.sessionId} failed` },
      sidecar.agentId,
      parseAgentType(stripNamespace(resolvedAgentType)),
    );
    const outcome = await runStopChecks({
      loadGraph: () => manager.load(),
      stateFilePath: manager.getPath(),
      taskId: sidecar.authority.taskId,
      attempt: sidecar.authority.authorityDigest,
      agentKey: `${sidecar.sessionId}.${sidecar.agentId}`,
      changedFiles: epochChangedFiles(epoch, stopCheckPorts),
      taskMutation: observeTaskMutation(LOOM_COMMANDS),
      taskOwnerCheck: observeTaskOwnerCheck(LOOM_COMMANDS),
      lint: observeChangedFileLint,
      hookStartedAtMs,
    }, stopCheckPorts);
    // A block keeps the agent working only if the harness can hold it open. An
    // agent that already delivered its SubagentHandback has ended: blocking it
    // would drop this stop's settlement and strand the Task's authority, so the
    // block becomes a note and the stop settles (the Wave Gate still judges).
    const decision = await stopCheckDecision(stubNote, outcome, () => stopFinality(input));
    if (decision.kind === "block") return { kind: "block", message: decision.message };
    const { note } = decision;
    if (note !== null) {
      // The systemMessage reaches only the operator. The sidecar carries the
      // note to the orchestrating model (#121), and is written before
      // settlement so a settlement failure cannot lose it.
      const published = publishStopCheckNote(sidecar.sessionId, sidecar.agentId, {
        taskId: sidecar.authority.taskId,
        message: note,
      });
      stopCheckNote = published.ok
        ? note
        : `${note}\n(the note was not kept for the orchestrator: ${published.reason})`;
    }
  }

  const childFailure: ChildFailure | null = await match(category)
    .with("phase", () => runChild("advancePhase", () => advancePhase(stdin, args)))
    .with("impl", () => runChild("updateTaskStatus", () =>
      runUpdateTaskStatus(stdin, args, evidenceSnapshot, authorityObservation)))
    .with("review", () => runChild("storeReviewerFindings", () => storeReviewerFindings(settlementStdin, args)))
    .with("spec-check", () => runChild("storeSpecCheckFindings", () =>
      runStoreSpecCheckFindings(settlementStdin, args, specCheckRequestAuthority ?? undefined)))
    .with("unknown", async () => {
      // Genuinely-unknown agents (a user's own subagent) legitimately have no
      // orchestration hooks. An UNNAMEABLE one does not: it means neither the
      // payload nor the harness metadata could say what ran, so a loom agent
      // may have just been discarded. Name which case this is.
      const message = resolvedAgentType === ""
        ? `[loom] dispatch: SubagentStop carried no agent_type and none could be derived for ` +
          `session ${JSON.stringify(input.session_id ?? "")} / agent ${JSON.stringify(input.agent_id ?? "")} — ` +
          `nothing was recorded; if this was a loom agent its result is LOST`
        : `[loom] dispatch: no orchestration route for agent type ${JSON.stringify(resolvedAgentType)} — nothing recorded`;
      process.stderr.write(`${message}\n`);
      return resolvedAgentType === "" ? { kind: "error" as const, message } : null;
    })
    .exhaustive();

  // A blocked phase stop (a refused decomposition the decompose agent can
  // still revise, ADR-0129) keeps the same agent working: nothing is cleaned
  // up, as for a blocked stop check above.
  if (category === "phase" && childFailure?.kind === "block") return childFailure;

  const cleanupFailure = await runCleanup();
  const noted = stopCheckNote === undefined ? "" : `; stop checks noted: ${stopCheckNote}`;
  if (cleanupFailure !== null) {
    const categoryMessage = childFailure === null ? "" : `; category settlement also failed: ${childFailure.message}`;
    return { kind: "error", message: `${cleanupFailure}${categoryMessage}${noted}` };
  }
  if (childFailure !== null) return { ...childFailure, message: `${childFailure.message}${noted}` };
  return stopCheckNote === undefined ? { kind: "passthrough" } : { kind: "passthrough", systemMessage: stopCheckNote };
};

const handler: HookHandler = (stdin, args) => runDispatch(stdin, args);

export default handler;
