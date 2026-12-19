/**
 * Where one finished Pi subagent result goes — the pure routing decisions of
 * the SubagentStop dispatcher (`pi/subagent-stop.ts`).
 *
 * The dispatcher interleaves three I/O observations per result (request-bound
 * authority, the launcher's startup outcome, request-bound capture) and only
 * then may touch the TaskGraph. Every decision taken between those
 * observations lives here, over plain facts, so the ordering invariants the
 * dispatcher depends on are testable at one interface:
 *
 * - a child the batch's dispatch guard refused before launch (a checkout move
 *   or an unreadable checkout, loom#226) is never captured or settled, and the
 *   batch names that one cause once;
 * - a result whose agent contradicts its reserved slot is ignored before any
 *   capture;
 * - a proven pre-prompt emission startup refusal retains semantic capture
 *   authority and never reaches capture;
 * - capture runs before the standalone short-circuit, so a standalone result
 *   is captured exactly when a run directory exists to collect it;
 * - every Loom-owned result under explicit run authority needs exact captured
 *   evidence before protected state can change;
 * - an ad-hoc batch (no TaskGraph at spawn) never reaches the TaskGraph;
 * - the applier is chosen by agent kind, and a failed process is never parsed
 *   as positive evidence.
 *
 * Each route carries the exact operator line it emits and whether that line
 * counts as an orchestration processing error; the shell only writes them.
 */

import { describeCaptureFailure, type CaptureOutcome } from "../engine/src/orchestration/harness-capture-runtime";
// `isReviewAgent` lives in `core/agent-catalog-projections` beside the
// review-agent roster it reads, NOT in `core/review-output` beside the
// review-output helpers, whose parse/merge rules stay free of it. Importing it
// from the wrong module is a LINK-time ESM failure that takes the whole extension
// with it — every hook, not just review capture. `engine/tests/pi-imports.test.ts`
// resolves every engine import in `pi/` against the real exports so the next
// move of a shared symbol fails a test instead of silently disarming Pi.
import { isReviewAgent, PHASE_AGENT_MAP, IMPL_AGENTS } from "../engine/src/core/agent-catalog-projections";
import type { TaskExecutionSpawn } from "../engine/src/core/validate-task-execution";
import type { BatchRefusalSummary } from "../engine/src/core/slot-disposition";
import type { Phase } from "../engine/src/types";
import { parseDecomposeAgentId, type DecomposeAgentId } from "../engine/src/core/decompose-capture";
import {
  WORKER_EVIDENCE_CAPABILITIES,
  type WorkerEvidenceCapability,
} from "../engine/src/core/worker-result";

/** One operator-visible stderr line (without its newline) and the processing
 *  error it raises, `null` when it is informational only. */
export type PiResultNotice = Readonly<{ stderr: string; processingError: string | null }>;

const notice = (stderr: string, processingError: string | null = null): PiResultNotice =>
  Object.freeze({ stderr, processingError });

/** Results under these agent types are Loom orchestration evidence: exactly
 *  the agents a named applier settles (`piResultApplier`), so the agent
 *  roster is classified in one place. */
export const isLoomOwnedResultAgent = (agentType: string): boolean =>
  piResultApplier(agentType, false).kind !== "none";

/** A result whose agent is not the agent its slot reserved is ignored, before
 *  any capture; under run authority that is a processing error. `null`: the
 *  result answers for its slot (or no slot was reserved). */
export function reservedAgentMismatch(input: Readonly<{
  agentType: string;
  reservedAgentType: string | undefined;
  resultIndex: number;
  runBound: boolean;
}>): PiResultNotice | null {
  if (input.reservedAgentType === undefined || input.agentType === input.reservedAgentType) return null;
  const diagnostic = `result ${input.resultIndex + 1} agent ${JSON.stringify(input.agentType)} does not match ` +
    `reserved ${JSON.stringify(input.reservedAgentType)}`;
  return notice(`loom(pi): ${diagnostic} — evidence ignored`, input.runBound ? `request-bound ${diagnostic}` : null);
}

/** A request-bound result whose authority did not match its correlated
 *  request: rejected uncaptured, and the same diagnostic terminalises its
 *  capture slot. */
export function resultAuthorityRejection(
  agentType: string,
  problem: string,
): Readonly<{ notice: PiResultNotice; captureRejection: string }> {
  const diagnostic = `request-bound result authority rejected for ${agentType}: ${problem}`;
  return Object.freeze({
    notice: notice(`loom(pi): ${diagnostic}; transcript was not captured`, diagnostic),
    captureRejection: diagnostic,
  });
}

/** The marker-absence problem a request-bound result's authority check names. */
export const missingResultMarkersProblem = (resultIndex: number, agentType: string): string =>
  `request-bound result ${resultIndex + 1}/${agentType} has no request/context markers`;

/** The launcher's startup outcome, as `pi/review-capture.ts` classified it. */
export type PiEmissionStartupOutcome =
  | Readonly<{ kind: "ordinary" }>
  | Readonly<{ kind: "untrusted-marker"; reason: string }>
  | Readonly<{
      kind: "proven-startup-refusal";
      marker: Readonly<{ requestId: string; toolName: string; reason: string }>;
    }>;

export type PiEmissionStartupRoute =
  /** Continue to capture, after the notice (if any). */
  | Readonly<{ kind: "capture"; notice: PiResultNotice | null }>
  /** A proven pre-prompt refusal: semantic capture authority is retained. */
  | Readonly<{ kind: "retain-authority"; notice: PiResultNotice }>;

export function routeEmissionStartup(
  outcome: PiEmissionStartupOutcome,
  agentType: string,
  resultIndex: number,
): PiEmissionStartupRoute {
  switch (outcome.kind) {
    case "ordinary":
      return Object.freeze({ kind: "capture" as const, notice: null });
    case "untrusted-marker": {
      const diagnostic = `untrusted emission launch outcome for ${agentType}[${resultIndex}]: ${outcome.reason}`;
      return Object.freeze({
        kind: "capture" as const,
        notice: notice(`loom(pi): ${diagnostic}; applying the ordinary failed-result lifecycle`, diagnostic),
      });
    }
    case "proven-startup-refusal": {
      const { marker } = outcome;
      const diagnostic =
        `Emission startup refused before the Task prompt for issued request ${marker.requestId} ` +
        `(${agentType}, ${marker.toolName}): ${marker.reason}. ` +
        "Correct the launcher/readiness infrastructure and retry this same issued request with a new subagent tool call.";
      return Object.freeze({
        kind: "retain-authority" as const,
        notice: notice(`loom(pi): ${diagnostic} Semantic capture authority was retained.`, diagnostic),
      });
    }
  }
}

/**
 * A batch whose dispatch guard refused children before launch, because the
 * checkout moved or could not be hashed (loom#226): one processing error for
 * the whole batch, naming the one cause (with its recovery) and how many of
 * the batch's children it refused. The parent model reads it in place of one
 * "absent or unusable" per killed child.
 */
export function checkoutMoveBatchNotice(refusal: BatchRefusalSummary): PiResultNotice {
  const diagnostic = `Loom refused ${refusal.refused} of ${refusal.slotCount} children of this batch before launch: ` +
    refusal.cause;
  return notice(`loom(pi): ${diagnostic}`, diagnostic);
}

/** One child the dispatch guard refused, for a checkout move or an unreadable
 *  checkout: its result is neither captured nor applied, so its issued request
 *  keeps its authority (an implementation attempt was settled as unavailable,
 *  which spends no retry budget). The batch's notice carries the cause; this
 *  line only names the slot. */
export const dispatchRefusedSlotNotice = (agentType: string, resultIndex: number): PiResultNotice =>
  notice(
    `loom(pi): ${agentType}[${resultIndex}] was refused before launch by the batch's dispatch guard ` +
      "(the batch notice names the cause); its result was not captured or applied, " +
      "and its attempt and issued request stay retriable",
  );

/** Which named applier in `pi/subagent-result` settles a result. */
export type PiResultApplier =
  | Readonly<{ kind: "failed" }>
  /** A phase agent other than decompose: its result may advance the phase. */
  | Readonly<{ kind: "phase"; phase: Exclude<Phase, "decompose"> }>
  /** The decompose agent: its answer is captured and admitted (ADR-0129). */
  | Readonly<{ kind: "decompose" }>
  | Readonly<{ kind: "implementation" }>
  | Readonly<{ kind: "review" }>
  | Readonly<{ kind: "spec-check" }>
  /** No applier owns this agent: the result changes nothing. */
  | Readonly<{ kind: "none" }>;

/** A failed process is settled as a failure whatever its agent, so its
 *  valid-looking assistant text is never parsed as evidence. */
export function piResultApplier(agentType: string, resultFailed: boolean): PiResultApplier {
  if (resultFailed) return Object.freeze({ kind: "failed" as const });
  const phase = PHASE_AGENT_MAP[agentType];
  if (phase === "decompose") return Object.freeze({ kind: "decompose" as const });
  if (phase) return Object.freeze({ kind: "phase" as const, phase });
  if (IMPL_AGENTS.has(agentType)) return Object.freeze({ kind: "implementation" as const });
  if (isReviewAgent(agentType)) return Object.freeze({ kind: "review" as const });
  if (agentType === "spec-check-invoker") return Object.freeze({ kind: "spec-check" as const });
  return Object.freeze({ kind: "none" as const });
}

/**
 * The decompose agent's identity on Pi: the spawning tool call's id with the
 * result's place in its batch, so a retry under the same call counts against
 * the same agent. A result with no tool call id cannot be attributed to one
 * agent, so it is refused by name rather than given a made-up identity.
 */
export function piDecomposeAgentId(
  toolCallId: unknown,
  resultIndex: number,
): Readonly<{ ok: true; value: DecomposeAgentId }> | Readonly<{ ok: false; error: string }> {
  if (typeof toolCallId !== "string" || toolCallId.trim() === "") {
    return {
      ok: false,
      error: `decompose capture failed: Pi result ${resultIndex + 1} carries no tool call id ` +
        `(${JSON.stringify(toolCallId)}), so its answer cannot be attributed to one decompose agent; nothing was ` +
        "captured, so populate-task-graph will refuse. Re-spawn decompose-agent",
    };
  }
  const agentId = parseDecomposeAgentId(`pi:${toolCallId.trim()}:${resultIndex}`);
  return agentId.ok ? agentId : { ok: false, error: `decompose capture failed: ${agentId.error}` };
}

/** The evidence-capability marker a worker result carries. Pi-native results
 *  predate the marker and stay pi-transcript; an agy result is answer-only
 *  even if an older envelope omitted the explicit marker. */
export function resultEvidenceCapabilityOf(result: Readonly<{
  backend?: "pi" | "agy";
  evidence?: "pi-transcript" | "agy-result";
}>): WorkerEvidenceCapability {
  return result.evidence === WORKER_EVIDENCE_CAPABILITIES.agy || result.backend === "agy"
    ? WORKER_EVIDENCE_CAPABILITIES.agy
    : WORKER_EVIDENCE_CAPABILITIES.pi;
}

export type PiCapturedResultFacts = Readonly<{
  agentType: string;
  /** The reserved slot's lifecycle kind; `undefined` when none was reserved. */
  reservedKind: TaskExecutionSpawn["kind"] | undefined;
  runBound: boolean;
  /** The result's task carries Standalone Review context. */
  standaloneContext: boolean;
  resultFailed: boolean;
  spawnedWithoutTaskGraph: boolean;
  capture: CaptureOutcome;
  /** What the result actually carries: Pi transcript or agy answer only. */
  evidence: WorkerEvidenceCapability;
}>;

export type PiCapturedResultRoute =
  | Readonly<{ kind: "skip"; notice: PiResultNotice }>
  /** Resolve the TaskGraph and hand the result to this applier. */
  | Readonly<{ kind: "settle"; applier: PiResultApplier }>;

const skip = (reason: PiResultNotice): PiCapturedResultRoute => Object.freeze({ kind: "skip" as const, notice: reason });

/** The notice a transcript-dependent applier returns when handed answer-only
 *  agy evidence outside the routing shell (defense in depth). */
export function answerOnlyRefusalNotice(
  agentType: string,
  role: "implementation" | "phase",
): PiResultNotice {
  const diagnostic = `${agentType} agy result carries answer-only evidence, not a Pi transcript — ` +
    `${role} settlement was not attempted; protected state unchanged; use subagent`;
  return notice(`loom(pi): ${diagnostic}`, diagnostic);
}

function settleAgyResult(facts: PiCapturedResultFacts, standaloneNotice: string): PiCapturedResultRoute {
  const { agentType } = facts;
  if (facts.reservedKind === "standalone" || facts.standaloneContext) {
    return skip(notice(facts.resultFailed
      ? `loom(pi): failed standalone ${agentType} result ignored — task state untouched`
      : standaloneNotice));
  }
  if (facts.spawnedWithoutTaskGraph) {
    return skip(notice(
      `loom(pi): ad-hoc ${agentType} completion — no TaskGraph existed at spawn, protected state untouched`,
    ));
  }
  const applier = piResultApplier(agentType, facts.resultFailed);
  if (applier.kind === "implementation" || applier.kind === "phase") {
    return skip(answerOnlyRefusalNotice(agentType, applier.kind));
  }
  return Object.freeze({ kind: "settle" as const, applier });
}

/**
 * Route an unbound answer-only agy result. It may settle only roles whose
 * settlement reads the final answer text (review findings, spec-check,
 * decompose); it never reaches a transcript-dependent applier, request-bound
 * capture, or a standalone review run.
 */
function routeAnswerOnlyResult(facts: PiCapturedResultFacts): PiCapturedResultRoute {
  return settleAgyResult(
    facts,
    `loom(pi): ${facts.agentType} belongs to a standalone review run — agy answer-only evidence cannot be captured without a run binding; task state untouched`,
  );
}

/**
 * Route a run-bound agy result after its final-answer capture ran. The captured
 * bytes are the request's evidence; a missing capture is a processing error,
 * and transcript-dependent implementation/phase appliers stay refused.
 */
function routeCapturedAgyResult(facts: PiCapturedResultFacts): PiCapturedResultRoute {
  if (facts.capture.kind !== "captured") {
    const diagnostic = `request-bound capture failed for ${facts.agentType}: ${describeCaptureFailure(facts.capture)}`;
    return skip(notice(`loom(pi): ${diagnostic}; task state untouched`, diagnostic));
  }
  return settleAgyResult(
    facts,
    `loom(pi): ${facts.agentType} belongs to a standalone review run — task state untouched`,
  );
}

/**
 * Route a result after request-bound capture ran. Standalone results are run
 * artifacts: they never reach a TaskGraph, and under run authority their
 * failed capture is a processing error rather than a harmless short-circuit.
 * A rejected capture, or a Loom-owned result under run authority without
 * exact captured evidence, leaves protected state unchanged. An ad-hoc batch
 * has no TaskGraph to change.
 */
export function routeCapturedPiResult(facts: PiCapturedResultFacts): PiCapturedResultRoute {
  const { agentType, capture } = facts;
  if (facts.evidence === WORKER_EVIDENCE_CAPABILITIES.agy) {
    return facts.runBound ? routeCapturedAgyResult(facts) : routeAnswerOnlyResult(facts);
  }
  if (facts.runBound || facts.reservedKind === "standalone" || facts.standaloneContext) {
    if (facts.runBound && capture.kind !== "captured") {
      const diagnostic = `standalone request-bound capture failed for ${agentType}: ${describeCaptureFailure(capture)}`;
      return skip(notice(`loom(pi): ${diagnostic}; task state untouched`, diagnostic));
    }
    return skip(notice(facts.resultFailed
      ? `loom(pi): failed standalone ${agentType} result ignored — task state untouched`
      : `loom(pi): ${agentType} belongs to a standalone review run — task state untouched`));
  }
  if (capture.kind === "terminal-rejection" || capture.kind === "retriable-failure" ||
      (facts.runBound && isLoomOwnedResultAgent(agentType) && capture.kind !== "captured")) {
    const diagnostic = `request-bound capture rejected for ${agentType}: ${describeCaptureFailure(capture)}`;
    return skip(notice(`loom(pi): ${diagnostic}; protected state unchanged`, diagnostic));
  }
  if (facts.spawnedWithoutTaskGraph) {
    return skip(notice(
      `loom(pi): ad-hoc ${agentType} completion — no TaskGraph existed at spawn, protected state untouched`,
    ));
  }
  return Object.freeze({ kind: "settle" as const, applier: piResultApplier(agentType, facts.resultFailed) });
}

/** A settled result whose session has no TaskGraph: Loom-owned evidence was
 *  dropped (a processing error); any other agent's result is simply ignored. */
export function missingTaskGraphNotice(agentType: string, sessionId: string): PiResultNotice | null {
  if (!isLoomOwnedResultAgent(agentType)) return null;
  const diagnostic = `no task graph for session ${JSON.stringify(sessionId)}; ${agentType} completion was NOT applied`;
  return notice(`loom(pi): ${diagnostic}`, diagnostic);
}
