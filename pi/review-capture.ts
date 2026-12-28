/**
 * Pi capture of one request-bound subagent result.
 *
 * Authenticates a launcher's pre-prompt emission startup refusal against the
 * reserved launch, and turns a finalized Pi transcript into the shared
 * capture runtime's observation: the correlated request is authenticated by
 * the same `authenticatePiIssuedReviewRequest` spawn admission crosses, the
 * issued reviewer emission binding selects between emission-tool arguments
 * and final-message extraction, archived and refutation requests keep
 * explicit extraction, and every refusal stays typed.
 */

import { isRecord } from "../engine/src/core/plain-record";
import { parseSessionId } from "../engine/src/machine";
import {
  captureAuditLine,
  captureCandidates,
  captureHarnessResult,
  captureUnavailable,
  captureEmissionObservation,
  describeCaptureFailure,
  resolveCorrelatedRequest,
  RUN_DIR_ENV,
  RUNS_ROOT_ENV,
  terminalCaptureRefusal,
  type CaptureObservation,
  type CaptureOutcome,
  type TerminalCaptureRefusal,
} from "../engine/src/orchestration/harness-capture-runtime";
import type { SessionRunBinding } from "../engine/src/orchestration/session-run-bindings";
import { isAnswerOnly, type WorkerMessages } from "../engine/src/core/worker-result";
import { piAttemptBackend } from "../engine/src/core/attempt-backend";
import type { IssuedEmissionBinding } from "../engine/src/core/emission-tool";
import { issueProducerClaimBinding } from "../engine/src/core/issued-emission-capability";
import {
  boundDiagnosticMessage,
  boundedThrownCause,
} from "../engine/src/core/orchestration-contract/identity";
import {
  parseContextDigest,
  parseRequestId,
  type ContextDigest,
  type RequestId,
} from "../engine/src/core/orchestration-contract";
import { piEmissionCallFrames, piResultFinalPayloadCandidates } from "./transcript-adapter";
import type { PiSubagentResultEntry } from "./subagent-result-batch";
import { exactFields, parsePiSubagentLaunchSlot } from "./emission-launch-bridge";
import { sameLaunchSlot, type PiSubagentLaunchSlot } from "../engine/src/core/pi-launch-slot";
import {
  authenticatePiIssuedReviewRequest,
  piRequestCorrelation,
  type PiIssuedReviewRequestClass,
} from "./review-run-authority";
import type { PiSessionId, PiSpawnReservation, PiSpawnReservationItem } from "./spawn-reservation";
import { piSpawnRosterId } from "./tool-input";

type PiEmissionStartupRefusalMarker = Readonly<{
  kind: "emission-startup-refused";
  sessionId: PiSessionId;
  toolCallId: string;
  slot: PiSubagentLaunchSlot;
  requestId: RequestId;
  contextDigest: ContextDigest;
  toolName: string;
  phase: "before-task-prompt";
  reason: string;
}>;

type PiEmissionStartupMarkerObservation =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "malformed"; reason: string }>
  | Readonly<{ kind: "parsed"; marker: PiEmissionStartupRefusalMarker }>;

/** Parse only the installed launcher's closed pre-prompt outcome. This is
 * transport evidence, not model text: stderr, errorMessage, and guessed stop
 * reasons deliberately have no constructor here. */
function parsePiEmissionStartupMarker(rawResult: unknown): PiEmissionStartupMarkerObservation {
  if (!isRecord(rawResult) || !Object.hasOwn(rawResult, "launchOutcome")) {
    return Object.freeze({ kind: "absent" as const });
  }
  const raw = rawResult.launchOutcome;
  const fields = [
    "kind", "sessionId", "toolCallId", "slot", "requestId", "contextDigest", "toolName", "phase", "reason",
  ] as const;
  if (!isRecord(raw) || !exactFields(raw, fields)) {
    return Object.freeze({ kind: "malformed" as const, reason: "launchOutcome is not the exact startup-refusal record" });
  }
  if (raw.kind !== "emission-startup-refused" || raw.phase !== "before-task-prompt") {
    return Object.freeze({ kind: "malformed" as const, reason: "launchOutcome does not attest the before-task-prompt phase" });
  }
  const sessionId = typeof raw.sessionId === "string" ? parseSessionId(raw.sessionId) : null;
  const requestId = parseRequestId(raw.requestId);
  const contextDigest = parseContextDigest(raw.contextDigest);
  const parsedSlot = parsePiSubagentLaunchSlot(raw.slot);
  if (sessionId === null || !requestId.ok || !contextDigest.ok ||
      typeof raw.toolCallId !== "string" || raw.toolCallId.length === 0 ||
      typeof raw.toolName !== "string" || raw.toolName.length === 0 ||
      typeof raw.reason !== "string" || raw.reason.length === 0 || Buffer.byteLength(raw.reason, "utf8") > 1024 ||
      parsedSlot === null) {
    return Object.freeze({ kind: "malformed" as const, reason: "launchOutcome carries malformed identity, slot, or reason fields" });
  }
  return Object.freeze({
    kind: "parsed" as const,
    marker: Object.freeze({
      kind: "emission-startup-refused" as const,
      sessionId,
      toolCallId: raw.toolCallId,
      slot: parsedSlot,
      requestId: requestId.value,
      contextDigest: contextDigest.value,
      toolName: raw.toolName,
      phase: "before-task-prompt" as const,
      reason: raw.reason,
    }),
  });
}

type PiEmissionStartupClassification =
  | Readonly<{ kind: "ordinary" }>
  | Readonly<{ kind: "untrusted-marker"; reason: string }>
  | Readonly<{ kind: "proven-startup-refusal"; marker: PiEmissionStartupRefusalMarker }>;

export function classifyPiEmissionStartupRefusal(input: Readonly<{
  rawResult: unknown;
  result: Extract<PiSubagentResultEntry, { ok: true }>["result"];
  reservation: PiSpawnReservation;
  reservedItem: PiSpawnReservationItem;
  runBinding: SessionRunBinding;
  toolCallId: unknown;
  resultIndex: number;
  agentType: string;
}>): PiEmissionStartupClassification {
  let observed: PiEmissionStartupMarkerObservation;
  try {
    observed = parsePiEmissionStartupMarker(input.rawResult);
  } catch (thrown) {
    const cause = boundedThrownCause(thrown, "launchOutcome");
    return Object.freeze({
      kind: "untrusted-marker" as const,
      reason: `launchOutcome inspection failed (${cause.name}: ${cause.message})`,
    });
  }
  if (observed.kind === "absent") return Object.freeze({ kind: "ordinary" as const });
  if (observed.kind === "malformed") {
    return Object.freeze({ kind: "untrusted-marker" as const, reason: observed.reason });
  }
  const expected = input.reservedItem.emissionLaunch;
  const marker = observed.marker;
  if (expected === null || input.result.exitCode === 0 ||
      !Array.isArray(input.result.messages) || input.result.messages.length !== 0 ||
      marker.sessionId !== input.reservation.sessionId || marker.toolCallId !== input.toolCallId ||
      !sameLaunchSlot(marker.slot, expected.slot) || marker.requestId !== expected.binding.requestId ||
      marker.contextDigest !== expected.contextDigest || marker.toolName !== expected.binding.toolName) {
    return Object.freeze({
      kind: "untrusted-marker" as const,
      reason: "launchOutcome does not exactly match the reserved failed launch and its empty pre-prompt transcript",
    });
  }
  const correlation = piRequestCorrelation(input.runBinding, input.toolCallId, input.resultIndex, input.agentType);
  if (!correlation.ok || correlation.value.request.requestId !== expected.binding.requestId ||
      correlation.value.request.contextDigest !== expected.contextDigest) {
    return Object.freeze({
      kind: "untrusted-marker" as const,
      reason: "launchOutcome has no independently authenticated issued request binding",
    });
  }
  return Object.freeze({ kind: "proven-startup-refusal" as const, marker });
}

/**
 * What Pi observed of one authenticated request's child: its emission-tool
 * calls and its final-message candidates. The capture runtime selects from the
 * two once, under the authority the run directory certifies, as it does for
 * Claude. The calls are scanned on their own, so a transcript whose final
 * message cannot be read may still prove one successfully executed call; no
 * candidates can then authorize extraction, and the reader's own refusal goes
 * with them.
 */
export function piEmissionCaptureObservation(messages: unknown, issued: IssuedEmissionBinding): CaptureObservation {
  const frames = piEmissionCallFrames(messages, issued);
  if (!frames.ok) return terminalCaptureRefusal("emission-observation", frames.errors.join("; "));
  const candidates = piResultFinalPayloadCandidates(messages, "standalone-successor");
  return candidates.ok
    ? captureEmissionObservation(frames.value, candidates.value)
    : captureEmissionObservation(frames.value, { kind: "unreadable", problem: candidates.errors.join("; ") });
}

const archivedReviewerCaptureObservation = (messages: unknown): CaptureObservation => {
  const candidates = piResultFinalPayloadCandidates(messages ?? [], "standalone-successor");
  return candidates.ok
    ? captureCandidates(candidates.value)
    : terminalCaptureRefusal("transcript-shape", candidates.errors.join("; "));
};

/** The production capture observation after request/program/publication
 * authority has been authenticated. An archived reviewer-v1 request and a
 * security verifier's owe no emission-tool payload, so only their final message
 * is read. Every other claim must mint its exact issued binding; a malformed one
 * is unavailable evidence and can never be reclassified as an archived
 * extraction result. */
export function piIssuedCaptureObservation(
  classified: PiIssuedReviewRequestClass,
  messages: unknown,
): CaptureObservation {
  const { claim } = classified;
  if (classified.kind === "security-verification-extraction" ||
      (claim.producerKind === "reviewer-payload" && claim.version === "v1")) {
    return archivedReviewerCaptureObservation(messages);
  }
  const issued = issueProducerClaimBinding(claim);
  return issued.ok
    ? piEmissionCaptureObservation(messages ?? [], issued.value)
    : captureUnavailable("emission-binding", boundDiagnosticMessage(
        `issued emission binding is unavailable [${issued.error.code}]: ${issued.error.message}`,
      ));
}

const captureUnclaimedProgramObservation = (
  registration: unknown | null,
  messages: unknown,
): CaptureObservation => {
  if (registration !== null) {
    return captureUnavailable(
      "program-registration",
      "program registration is unavailable: program registration does not name a registered orchestration program",
    );
  }
  // Proven file absence cannot authorize semantic parsing, but the bounded
  // structural walk still rejects hostile decoded input terminally.
  const bounded = piResultFinalPayloadCandidates(messages ?? [], "standalone-successor");
  return bounded.ok
    ? captureUnavailable("program-registration", "program registration is unavailable: program registration does not name a registered orchestration program")
    : terminalCaptureRefusal("transcript-shape", bounded.errors.join("; "));
};

/**
 * Every successful tool result's text in a Pi child's messages, in order: the
 * read-coverage observation's input (ADR-0022). An error result delivered
 * nothing creditable. Each message is read on its own, like the Claude
 * adapter's line walk: one malformed unrelated message withholds only its own
 * text, never credit for every page read — and no message can grant credit,
 * because each counted page is re-verified against the frozen diff text.
 */
export function piToolOutputs(messages: unknown): readonly string[] {
  if (!Array.isArray(messages)) return Object.freeze([]);
  return Object.freeze(messages.flatMap((message: unknown) => {
    if (!isRecord(message) || message["role"] !== "toolResult" || message["isError"] === true || !Array.isArray(message["content"])) return [];
    return [(message["content"] as unknown[]).flatMap((block) =>
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : []).join("\n")];
  }));
}

/**
 * Capture one request-bound result of a worker Pi hosts. Both workers' answers
 * cross the same authenticated request path. A CLI worker's messages hold only
 * its final answer, so its read coverage is recorded as unobservable: an empty
 * list of tool outputs would claim that it read nothing. `model` is the one the
 * launcher started it with (ADR-0195).
 */
export async function capturePiSubagentResult(
  toolCallId: unknown,
  resultIndex: number,
  agentType: string,
  { evidence, messages, model }: WorkerMessages & Readonly<{ model?: unknown }>,
  runBinding: SessionRunBinding | null = null,
  observationRefusal: TerminalCaptureRefusal | null = null,
): Promise<CaptureOutcome> {
  const runsRoot = runBinding?.runsRoot ?? process.env[RUNS_ROOT_ENV];
  const runDirectory = runBinding?.runDirectory ?? process.env[RUN_DIR_ENV];
  const observe = (): CaptureObservation => {
    if (observationRefusal !== null) return observationRefusal;
    const correlation = resolveCorrelatedRequest({ harness: "pi", runsRoot, runDirectory,
      nativeId: piSpawnRosterId(toolCallId, resultIndex, agentType) });
    if (!correlation.ok) {
      return captureUnavailable("request-correlation", describeCaptureFailure(correlation.outcome));
    }
    const { handle, request } = correlation.value;
    const authenticated = authenticatePiIssuedReviewRequest(handle, request, 16_777_216);
    switch (authenticated.kind) {
      case "authenticated":
        return piIssuedCaptureObservation(authenticated.classified, messages ?? []);
      case "registration-unreadable":
      case "registration-invalid":
        return captureUnavailable("program-registration", `program registration is unavailable: ${authenticated.message}`);
      case "unclaimed-program":
        return captureUnclaimedProgramObservation(authenticated.registration, messages);
      case "unclassified":
        return captureUnavailable("program-registration", authenticated.message);
      case "publication-unavailable":
        return captureUnavailable("request-publication", `reviewer request publication is unavailable: ${authenticated.message}`);
      case "other-program":
        return archivedReviewerCaptureObservation(messages);
    }
  };
  const outcome = await captureHarnessResult({
    harness: "pi",
    runsRoot,
    runDirectory,
    nativeId: piSpawnRosterId(toolCallId, resultIndex, agentType),
    observe,
    ...(isAnswerOnly(evidence) ? {} : { observeToolOutputs: () => piToolOutputs(messages) }),
    observeBackend: () => piAttemptBackend(model, messages),
  });
  const audit = captureAuditLine("loom(pi): capture-orchestration-result", outcome);
  if (audit !== null) process.stderr.write(audit);
  return outcome;
}
