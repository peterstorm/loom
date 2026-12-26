/**
 * Wave Gate authority membership: whether one request, captured attempt,
 * persisted retry, panel commit, or user decision still belongs to the exact
 * current Wave Gate run. Every check is a pure judgment over an already-loaded
 * protected TaskGraph; the program volume loads, judges here, then refuses or
 * writes. A `string` result is the exact refusal; `null` means "belongs".
 */
import type { Task, TaskGraph } from "../types";
import type { ContextPacket } from "./context-packets";
import {
  canonicalStructuralEquals,
  parseRequestId,
  parseStoredAgentRequestAuthority,
  type AgentRequestAuthority,
  type DomainResult,
  type RequestId,
} from "./orchestration-contract";
import type { RefutationPanelAuthority } from "./panel-authority";
import { priorFindingIds, type IssuedWaveReviewerProtocol } from "./review-output";
import { buildFindingBrief } from "./review-panel";
import { parseWaveRetryDiagnosticSection } from "./reviewer-retry";
import { settleSpecCheck } from "./spec-check";
import { deriveWaveAdvisoryDecisionRequest } from "./wave-gate-preparation";
import { advisoryDefault } from "./advisory-fix-round";
import { advisoryDecisionTasks, openAdvisories, type OpenAdvisoryReason } from "./advisory-disposition";
import type { RegisteredWaveGateProgram } from "./wave-gate-program";
import { runIssuance } from "./wave-review-carry-plan";
import {
  taskReviewScope,
  waveReviewView,
  waveRunRosterProblem,
  waveSpecCheckDocumentsMatch,
  type WaveReviewContextAuthority,
} from "./wave-review-authority";

/** What each open reason asks of the operator before approval (ADR-0131). */
const OPEN_REASON_REMEDY: Readonly<Record<OpenAdvisoryReason, string>> = Object.freeze({
  "undecided": "no disposition: record it fixed, deferred or dismissed",
  "fixed-unresolved": "recorded fixed but still active: fix it through Acting on a Finding so a reviewer resolves it, or record it deferred or dismissed",
  "legacy-deferral": "deferred to free text before typed targets: record it again, deferred to a pending Task of a later Wave or after-run, or dismissed",
  "awaiting-redecision": "deferred to a Task of this Wave: record it again in this Wave, dismissed (naming what resolved it) or deferred",
});

/**
 * Why approving a Wave Gate's advisories is refused, or null (ADR-0090,
 * ADR-0131): an advisory the pending decision request issues has no standing
 * decision that closes it (`openAdvisories`). It reads the same advisory
 * derivation (`waveAdvisories`) as the request and the disposition operation,
 * so it names exactly the advisories the request issued and the operation
 * accepts, each with what it still needs, and in a later review round how to
 * defer them all (ADR-0190).
 */
export function waveAdvisoryApprovalRefusal(graph: TaskGraph, registration: RegisteredWaveGateProgram): string | null {
  const wave = registration.input.wave;
  if (wave === null) return "approval refused: the Wave Gate registration names no Wave";
  const open = openAdvisories(graph, wave);
  if (open.length === 0) return null;
  const standard = advisoryDefault(graph, wave);
  return [
    `approval refused: ${open.length} advisor${open.length === 1 ? "y is" : "ies are"} still open; ` +
      "decide each with helper orchestration disposition, then approve:",
    ...open.map(({ advisory, reason }) => `  - ${advisory.identity}: ${OPEN_REASON_REMEDY[reason]}`),
    ...(standard.kind === "decide-each" ? [] : [
      `This is review round ${standard.round} of Wave ${wave} and no critical is open, so advisories default to deferred: ` +
        'record all that are open with "remaining", or fix one with the operator\'s quoted word in "instruction".',
    ]),
  ].join("\n");
}

/**
 * Which dimension of a Wave Gate decision's authority failed to match, or `null`
 * when the decision is the exact pending one for this run.
 *
 * This is the guard that stops a decision meant for one Wave Gate run from being
 * applied to a stale or foreign one — a correctness rule, not I/O plumbing. Its
 * dimensions (run, wave, authority digest, the registered Tasks against the
 * Wave's `advisoryDecisionTasks`, decision id) each have their own refusal so
 * every mismatch is independently reachable.
 *
 * Pure: the caller reads and parses the protected graph; this only judges it.
 */
export function waveGateDecisionMismatch(
  graph: TaskGraph,
  registration: RegisteredWaveGateProgram,
  runId: string,
  decisionId: string,
): string | null {
  const active = graph.active_wave_gate;
  if (active?.runId !== runId ||
      active.wave !== registration.input.wave ||
      active.authorityDigest !== registration.authorityDigest) {
    return "protected active Wave Gate authority differs from this decision run";
  }
  const tasks = advisoryDecisionTasks(graph, active.wave);
  if (!canonicalStructuralEquals(tasks.map(({ id }) => id), registration.taskIds)) {
    return "registered Wave Gate Tasks differ from the current Wave's Tasks";
  }
  const pending = deriveWaveAdvisoryDecisionRequest(runId, graph, active.wave);
  if (!pending.ok) {
    return `decision request ${decisionId} is not the exact pending advisory request: ${pending.error.message}`;
  }
  return decisionId === pending.value.requestId
    ? null
    : `decision request ${decisionId} is not the exact pending advisory request ${pending.value.requestId}`;
}

/** Whether a run's event journal records an exact `{ kind: "approve" }` user
 *  decision for this advisory decision request. */
export function advisoryDecisionApproved(
  events: readonly Readonly<{ event: unknown }>[],
  requestId: string,
): boolean {
  return events.some(({ event }) => {
    if (typeof event !== "object" || event === null) return false;
    const record = event as Record<string, unknown>;
    const decision = record.decision;
    return record.kind === "user-decision-recorded" &&
      record.decisionId === requestId &&
      typeof decision === "object" && decision !== null && !Array.isArray(decision) &&
      Object.keys(decision).length === 1 && (decision as Record<string, unknown>).kind === "approve";
  });
}

/** Exact spec-check packet membership does not depend on open reviewer runs. */
export function specCheckSlotBelongsToWaveEpoch(
  graph: Pick<TaskGraph, "wave_review_epoch" | "spec_file" | "plan_file">,
  request: Readonly<{ runId: string; slotId: string; attempt: 1 | 2 }>,
  context: Pick<WaveReviewContextAuthority, "wave" | "batchEpoch" | "specCheckDocuments">,
): boolean {
  const epoch = graph.wave_review_epoch;
  return context.specCheckDocuments !== null &&
    graph.spec_file === context.specCheckDocuments.spec.path &&
    graph.plan_file === context.specCheckDocuments.plan.path &&
    waveSpecCheckDocumentsMatch(epoch?.specCheckDocuments, context.specCheckDocuments) &&
    epoch?.runId === request.runId && epoch.wave === context.wave &&
    epoch.batchEpoch === context.batchEpoch &&
    epoch.specCheckSlotAuthority?.slot_id === request.slotId &&
    epoch.specCheckSlotAuthority.attempted === request.attempt;
}

/** Apply a capture rejection only while its exact spec-check capability is current. */
export function applyCurrentSpecCheckCaptureRejection(
  graph: TaskGraph,
  request: Readonly<{ runId: string; slotId: string; attempt: 1 | 2 }>,
  context: Pick<WaveReviewContextAuthority, "wave" | "batchEpoch" | "authorityDigest" | "specCheckDocuments">,
  error: string,
  runAt: string,
): Readonly<{ state: TaskGraph; applied: boolean }> {
  const active = graph.active_wave_gate;
  if (graph.current_phase !== "execute" || graph.current_wave !== context.wave ||
      active?.runId !== request.runId || active.wave !== context.wave ||
      active.authorityDigest !== context.authorityDigest ||
      !specCheckSlotBelongsToWaveEpoch(graph, request, context)) {
    return Object.freeze({ state: graph, applied: false });
  }
  const settlement = settleSpecCheck(graph, {
    kind: "capture-failure",
    wave: context.wave,
    runAt,
    error,
  });
  return Object.freeze({ state: settlement.state, applied: true });
}

export function waveRefutationCommitProblem(
  graph: TaskGraph,
  registration: RegisteredWaveGateProgram,
  expectedActive: Pick<NonNullable<TaskGraph["active_wave_gate"]>, "runId" | "wave" | "authorityDigest" | "revision">,
  panel: Pick<RefutationPanelAuthority, "runId" | "findings">,
): string | null {
  const wave = registration.input.wave;
  const active = graph.active_wave_gate;
  if (wave === null || graph.current_phase !== "execute" || graph.current_wave !== wave ||
      active === undefined || active.terminalOutcome !== null ||
      active.runId !== expectedActive.runId || active.runId !== panel.runId ||
      active.wave !== expectedActive.wave || active.wave !== wave ||
      active.authorityDigest !== expectedActive.authorityDigest ||
      active.authorityDigest !== registration.authorityDigest || active.revision !== expectedActive.revision) {
    return "Refutation Panel no longer owns the exact active Wave Gate authority";
  }
  const waveTasks = graph.tasks.filter((task) => task.wave === wave);
  if (!canonicalStructuralEquals(waveTasks.map(({ id }) => id), registration.taskIds)) {
    return "Refutation Panel task authority differs from the locked current Wave";
  }
  const collecting = waveTasks.some((task) => task.review_run !== undefined);
  if (collecting || waveReviewView(waveTasks).outstanding.length > 0) {
    return "Refutation Panel cannot commit while locked current-Wave review evidence is incomplete";
  }
  const lockedFindings = buildFindingBrief(wave, graph.tasks).findings;
  return canonicalStructuralEquals(lockedFindings, panel.findings)
    ? null
    : "Refutation Panel findings differ from the locked current-Wave Finding authority";
}

/** Protected membership is rechecked inside every Task write, independently of payload admission. */
export function waveReviewerSlotProblem(
  graph: TaskGraph,
  task: Task,
  context: WaveReviewContextAuthority,
  protocol: IssuedWaveReviewerProtocol,
  checkAttempt = true,
): string | null {
  const request = protocol.request;
  const run = task.review_run;
  const taskRun = context.taskRun;
  const epoch = graph.wave_review_epoch;
  const active = graph.active_wave_gate;
  const slot = run?.slot_authority?.find(({ agent }) => agent === request.role);
  if (graph.current_phase !== "execute" || graph.current_wave !== context.wave ||
      active?.runId !== request.runId || active.wave !== context.wave || active.terminalOutcome !== null ||
      active.authorityDigest !== context.authorityDigest || epoch?.runId !== request.runId ||
      epoch.wave !== context.wave || epoch.batchEpoch !== context.batchEpoch ||
      run === undefined || taskRun === null || taskRun.taskId !== task.id ||
      taskRun.generation !== run.generation || (task.review_generation ?? 0) !== run.generation ||
      taskRun.packetId !== run.packet_id || taskRun.headSha !== run.head_sha ||
      context.batchEpoch !== run.head_sha || slot?.slot_id !== request.slotId ||
      (checkAttempt && slot.attempted !== request.attempt)) {
    return "request does not belong to the exact current Wave Review Packet slot";
  }
  if (protocol.protocolVersion === 2) {
    // The run's own narrowing (ADR-0094): the install wrote it from the
    // registration, and the batch epoch this run is bound to commits to it.
    if (run.reviewer_protocol === undefined ||
        waveRunRosterProblem(graph, 2, task, run, runIssuance(run)) !== null ||
        !canonicalStructuralEquals(run.reviewer_protocol, protocol.reviewerProtocol) ||
        run.wave_gate_run_id !== request.runId || run.wave_gate_authority_digest !== context.authorityDigest ||
        run.workspace_head_sha !== taskRun.workspaceHeadSha ||
        !canonicalStructuralEquals(run.workspace_scope, protocol.subject.scope) ||
        !canonicalStructuralEquals(taskReviewScope(task), protocol.subject.scope) ||
        !canonicalStructuralEquals(run.prior_finding_ids, priorFindingIds(protocol.subject)) ||
        (checkAttempt && (slot.request_id !== request.requestId || slot.context_digest !== request.contextDigest))) {
      return "current reviewer protocol differs from protected workspace/request/context authority";
    }
  } else if (run.reviewer_protocol !== undefined) {
    return "historical reviewer cannot settle a current Review Run";
  }
  return null;
}

const sameContextSections = (
  left: ContextPacket["fixedContext"],
  right: ContextPacket["fixedContext"],
): boolean => left.length === right.length && left.every((section, index) => {
  const candidate = right[index];
  return candidate !== undefined && section.label === candidate.label &&
    section.byteLength === candidate.byteLength && section.digest === candidate.digest;
});

/** The canonical attempt-2 request id of one Wave attempt 1: its `:1` suffix
 *  replaced by `:2`. The retry packet binds it before the envelope exists. */
export function waveAttemptTwoRequestId(attemptOne: AgentRequestAuthority): DomainResult<RequestId, string> {
  const requestId = parseRequestId(attemptOne.requestId.replace(/:1$/, ":2"));
  return requestId.ok && requestId.value !== attemptOne.requestId
    ? { ok: true, value: requestId.value }
    : { ok: false, error: `Wave request ${attemptOne.requestId} cannot derive canonical attempt-2 identity` };
}

/**
 * The canonical attempt-2 request envelope of one Wave attempt 1 whose retry
 * context has `contextDigest`: the same authority with the attempt-2 request
 * id, attempt and output slot. The only definition, shared by retry issuance
 * and the persisted-retry compatibility check, so the two cannot disagree
 * about retry identity.
 *
 * Stored mode: attempt 1 was read back from this run's durable artifacts, so
 * its role-to-profile and skill couplings belong to the policy tables in force
 * when it was ISSUED. Checking them against today's tables would strand every
 * run on disk across an agent's profile promotion.
 */
export function deriveWaveAttemptTwoAuthority(
  attemptOne: AgentRequestAuthority,
  contextDigest: string,
): DomainResult<AgentRequestAuthority, string> {
  const requestId = waveAttemptTwoRequestId(attemptOne);
  if (!requestId.ok) return requestId;
  const authority = parseStoredAgentRequestAuthority({
    ...attemptOne,
    requestId: requestId.value,
    attempt: 2,
    contextDigest,
    outputSlot: {
      kind: "fixed-artifact-slot",
      path: attemptOne.outputSlot.path.replace(/attempt-1\.raw$/, "attempt-2.raw"),
    },
  });
  return authority.ok
    ? authority
    : { ok: false, error: authority.error.violations.map(({ message }) => message).join("; ") };
}

/** Whether a persisted Wave attempt-2 request/context is the canonical
 *  derivation of its attempt 1: the same envelope with the attempt-2 identity,
 *  unchanged fixed authority, and either the legacy unchanged variable context
 *  or exactly one appended canonical rejection diagnostic. */
export function persistedWaveAttemptTwoCompatibilityProblem(
  attemptOne: AgentRequestAuthority,
  attemptTwo: AgentRequestAuthority,
  first: ContextPacket,
  second: ContextPacket,
): string | null {
  const requestId = waveAttemptTwoRequestId(attemptOne);
  if (!requestId.ok) return requestId.error;
  const expectedAuthority = deriveWaveAttemptTwoAuthority(attemptOne, attemptTwo.contextDigest);
  if (!expectedAuthority.ok || !canonicalStructuralEquals(expectedAuthority.value, attemptTwo)) {
    return "persisted attempt-2 request envelope does not derive from attempt 1";
  }

  if (first.digest !== attemptOne.contextDigest || first.requestId !== attemptOne.requestId ||
      first.role !== attemptOne.role || first.requiredSkill !== (attemptOne.requiredSkill ?? "none")) {
    return "persisted attempt-1 context does not match its request authority";
  }
  if (second.schemaVersion !== first.schemaVersion ||
      (first.schemaVersion === 2 && (second.schemaVersion !== 2 ||
        !canonicalStructuralEquals(first.reviewerProtocol, second.reviewerProtocol))) ||
      second.digest !== attemptTwo.contextDigest || second.requestId !== attemptTwo.requestId || second.role !== first.role ||
      second.requiredSkill !== first.requiredSkill || second.outputContract !== first.outputContract ||
      !sameContextSections(second.fixedContext, first.fixedContext)) {
    return "persisted attempt-2 context changed fixed attempt-1 authority";
  }

  const unchangedLegacyContext = sameContextSections(second.variableContext, first.variableContext);
  const appended = second.variableContext.at(-1);
  const diagnostic = second.variableContext.length === first.variableContext.length + 1 &&
    sameContextSections(second.variableContext.slice(0, -1), first.variableContext) &&
    appended?.label === "wave-review-attempt-1-rejection"
    ? parseWaveRetryDiagnosticSection(appended.bytes, first.schemaVersion)
    : ({ ok: false as const, message: "attempt-2 context carries no wave-review-attempt-1-rejection section" });
  if (first.schemaVersion === 2 || !unchangedLegacyContext) {
    if (!diagnostic.ok) {
      return `persisted attempt-2 context is neither a legacy retry nor one diagnostic-rich retry (${diagnostic.message})`;
    }
  }
  return null;
}

/**
 * What a resume does with a stored Wave attempt-2 retry whose envelope derives
 * from its attempt 1 (ADR-0110):
 *
 * - `as-derived`: an archived v1 retry, or one carrying the diagnostic this
 *   pass derives. It is adopted with the derived reason.
 * - `re-observe`: a current retry with a different diagnostic, which protected
 *   state binds the slot to exactly (`attempted: 2`, with the same request ID
 *   and context digest). It is the engine's own recorded decision, so its reason
 *   is read from its packet. Re-derivation cannot be trusted there: an attempt 1
 *   refused at the transition re-reads differently once its slot moved to
 *   attempt 2, and an engine upgrade may word or bound a diagnostic differently.
 * - `incompatible`: a current retry with a different diagnostic that protected
 *   state never bound. Adopting it would trust a stored diagnostic no record
 *   vouches for, so the resume refuses.
 */
export type StoredWaveRetryAdoption = "as-derived" | "re-observe" | "incompatible";

export function classifyStoredWaveRetry(input: Readonly<{
  protocolVersion: 1 | 2;
  derivedContextDigest: string;
  stored: Pick<AgentRequestAuthority, "requestId" | "contextDigest">;
  slot: Readonly<{ attempted: 1 | 2; request_id?: string; context_digest?: string }>;
}>): StoredWaveRetryAdoption {
  if (input.protocolVersion === 1 || input.derivedContextDigest === input.stored.contextDigest) return "as-derived";
  const recorded = input.slot.attempted === 2 && input.slot.request_id === input.stored.requestId &&
    input.slot.context_digest === input.stored.contextDigest;
  return recorded ? "re-observe" : "incompatible";
}
