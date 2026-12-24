/**
 * Wave Gate post-review preparation — deriving the external actions a Wave
 * Gate run owes once its review roster has landed: the Refutation Panel for
 * active critical Findings, and the user's advisory decision.
 *
 * Every derivation starts from a canonical readiness snapshot
 * (`wave-gate-machine`), so Findings, lenses and advisory bytes are selected
 * by protected authority alone. Verifier slots are not derived here: the
 * shared verifier-issuance seam issues them from the refutation plan.
 */

import { match } from "ts-pattern";
import type { TaskGraph, WaveGateNextAction } from "../types";
import { sha256Bytes, sha256Hex } from "./digest";
import {
  awaitUserAction,
  canonicalRecord,
  parseArtifactByteLength,
  parseArtifactDigest,
  parseArtifactRef,
  parseContextDigest,
  parseOrchestrationRunId,
  parseRequestId,
  type ArtifactRef,
  type ContextDigest,
  type DomainResult,
  type NonEmpty,
  allOk,
  mapNonEmpty,
  nonEmpty,
  type OrchestrationRunId,
  type RequestId,
} from "./orchestration-contract";
import {
  buildFindingBrief,
  REVIEW_LENSES_DEFAULT,
  reviewSignals,
  selectReviewLenses,
  type BriefFinding,
  type ReviewLens,
} from "./review-panel";
import {
  isCanonicalWaveReadiness,
  projectWaveGateLifecycle,
  proveWaveGateNextAction,
  type WaveGateState,
  type WaveReadinessSnapshot,
} from "./wave-gate-machine";
import { waveReviewView } from "./wave-review-authority";
import { waveAdvisories, type DecisionRecords, type WaveAdvisory } from "./advisory-disposition";

export type WavePreparationError = Readonly<{
  kind: "wave-preparation-rejected";
  message: string;
}>;

const preparationFailure = <T>(message: string): DomainResult<T, WavePreparationError> =>
  canonicalRecord({ ok: false, error: canonicalRecord({ kind: "wave-preparation-rejected", message }) });

export type WaveRefutationPlan = Readonly<{
  runId: OrchestrationRunId;
  findings: NonEmpty<BriefFinding>;
  lenses: NonEmpty<ReviewLens>;
}>;

/**
 * Derive the idempotent run/finding/lens authority before request issuance.
 * The panel's verifier requests are issued from this plan by the one
 * verifier-issuance seam every Refutation Panel shares
 * (`handlers/helpers/programs/refutation-verifiers.ts`), which mints them
 * over their Context Packets or reads them back from the panel's record.
 */
export function deriveWaveRefutationPlan(
  snapshot: WaveReadinessSnapshot,
): DomainResult<WaveRefutationPlan, WavePreparationError> {
  if (!isCanonicalWaveReadiness(snapshot)) return preparationFailure("refutation preparation requires canonical readiness");
  const collecting = snapshot.waveTasks.flatMap(({ id, review_run }) => review_run === undefined ? [] : [`${id}/${review_run.packet_id}`]);
  if (collecting.length > 0) {
    return preparationFailure(`current Review Packet evidence must complete before refutation: ${collecting.join(", ")}`);
  }
  const unreviewed = waveReviewView(snapshot.waveTasks).outstanding;
  if (unreviewed.length > 0) {
    return preparationFailure(
      `current-generation review evidence must complete before refutation: ${unreviewed.map(({ id }) => id).join(", ")}`,
    );
  }
  const brief = buildFindingBrief(snapshot.wave, snapshot.graph.tasks);
  const findings = nonEmpty(brief.findings);
  if (findings === null) return preparationFailure("an empty critical Finding set cannot start a Refutation Panel");
  const lenses = selectReviewLenses(reviewSignals(brief.findings), REVIEW_LENSES_DEFAULT);
  if (!lenses.ok) return preparationFailure(lenses.errors.join("; "));
  const panelLenses = nonEmpty(lenses.value);
  if (panelLenses === null) return preparationFailure("no review lenses were derived");
  const digest = sha256Hex(
    `${snapshot.registration.runId}|${snapshot.readinessDigest}|${brief.findings.map(({ id }) => id).join("|")}|${lenses.value.join("|")}`,
  );
  const panelRun = parseOrchestrationRunId(`wave-refutation:${digest.slice(0, 32)}`);
  if (!panelRun.ok) return preparationFailure(panelRun.error.message);
  return canonicalRecord({ ok: true, value: canonicalRecord({
    runId: panelRun.value,
    findings,
    lenses: panelLenses,
  }) });
}

export type WaveAdvisoryArtifactMaterial = Readonly<{
  reference: ArtifactRef;
  bytes: readonly number[];
}>;

export type WaveAdvisoryDecisionRequest = Readonly<{
  requestId: RequestId;
  decisionDigest: ContextDigest;
  context: Readonly<{
    digest: ContextDigest;
    slot: Readonly<{ kind: "fixed-artifact-slot"; path: string }>;
    bytes: readonly number[];
  }>;
  advisories: NonEmpty<WaveAdvisoryArtifactMaterial>;
}>;

const waveAdvisoryDecisionMaterialProofs = new WeakSet<object>();

/** Strip publication bytes only from the exact material set derived by core. */
export function waveAdvisoryDecisionActionRequest(
  material: WaveAdvisoryDecisionRequest,
): DomainResult<Readonly<{
  kind: "advisory-triage";
  requestId: RequestId;
  runId: OrchestrationRunId;
  context: Readonly<{
    digest: ContextDigest;
    slot: Readonly<{ kind: "fixed-artifact-slot"; path: string }>;
  }>;
  advisories: NonEmpty<ArtifactRef>;
}>, WavePreparationError> {
  if (!waveAdvisoryDecisionMaterialProofs.has(material) || material.decisionDigest !== material.context.digest) {
    return preparationFailure("advisory action requires one exact core-derived decision material set");
  }
  return canonicalRecord({ ok: true, value: canonicalRecord({
    kind: "advisory-triage" as const,
    requestId: material.requestId,
    runId: material.advisories[0].reference.runId,
    context: canonicalRecord({ digest: material.context.digest, slot: material.context.slot }),
    advisories: mapNonEmpty(material.advisories, ({ reference }) => reference),
  }) });
}

/**
 * The bytes one advisory's artifact carries. A Task's own advisory keeps the
 * exact bytes ADR-0090 published (`{taskId, finding}` or `{taskId, claim}`),
 * so a request over a Wave with no routed deferral or spec-check HIGH keeps
 * its identity; a routed deferral names where it came from and why, and a
 * spec-check HIGH its claim (ADR-0131).
 */
function advisoryArtifactBody(advisory: WaveAdvisory): unknown {
  return match(advisory)
    .with({ subject: { kind: "finding" } }, ({ ref, subject: { finding } }): unknown => ({ taskId: ref.taskId, finding }))
    .with({ subject: { kind: "legacy-claim" } }, ({ ref, subject: { claim } }) => ({ taskId: ref.taskId, claim }))
    .with({ subject: { kind: "inbound" } }, ({ subject: { inbound } }) => ({
      deferredTo: inbound.targetTaskId,
      deferredInWave: inbound.deferral.wave,
      reason: inbound.deferral.reason,
      ...(inbound.kind === "finding"
        ? { taskId: inbound.deferral.advisory.taskId, finding: inbound.finding }
        : { specCheckHigh: inbound.deferral.advisory.claim }),
    }))
    .with({ subject: { kind: "spec-check-high" } }, ({ ref }) => ({ specCheckHigh: ref.claim }))
    .exhaustive();
}

/** What a Wave's advisory decision request is derived from (ADR-0131). */
export type AdvisoryDecisionGraph = Pick<TaskGraph, "tasks" | "spec_check"> & DecisionRecords;

/** One pure source for advisory bytes, references, and request identity. */
export function deriveWaveAdvisoryDecisionRequest(
  rawRunId: string,
  graph: AdvisoryDecisionGraph,
  wave: number,
): DomainResult<WaveAdvisoryDecisionRequest, WavePreparationError> {
  const runId = parseOrchestrationRunId(rawRunId);
  if (!runId.ok) return preparationFailure(runId.error.message);
  // The one advisory derivation (ADR-0090, ADR-0131): the approval gate and
  // the disposition operation read the same advisories this request issues.
  const canonicalAdvisories = waveAdvisories(graph, wave).map((advisory) => ({
    identity: advisory.identity,
    bytes: Object.freeze([...new TextEncoder().encode(JSON.stringify(advisoryArtifactBody(advisory)))]),
  }));
  const triaged = nonEmpty(canonicalAdvisories);
  if (triaged === null) return preparationFailure("no canonical advisories require user triage");

  // One artifact per canonical advisory, so the non-empty triage list proves
  // the material list non-empty; the first advisory that cannot be referenced
  // refuses the request.
  const built = allOk(mapNonEmpty(triaged, ({ identity, bytes }): DomainResult<WaveAdvisoryArtifactMaterial, WavePreparationError> => {
    const byteLength = parseArtifactByteLength(bytes.length);
    const digest = parseArtifactDigest(sha256Bytes(Uint8Array.from(bytes)));
    if (!byteLength.ok) return preparationFailure(byteLength.error.message);
    if (!digest.ok) return preparationFailure(digest.error.message);
    const reference = parseArtifactRef({
      runId: runId.value,
      slot: canonicalRecord({
        kind: "fixed-artifact-slot",
        path: `artifacts/advisories/${identity.replace(/[^A-Za-z0-9_.-]+/g, "-")}.json`,
      }),
      digest: digest.value,
      byteLength: byteLength.value,
    });
    if (!reference.ok) return preparationFailure(reference.error.message);
    return canonicalRecord({ ok: true, value: canonicalRecord({ reference: reference.value, bytes }) });
  }));
  if (!built.ok) return canonicalRecord({ ok: false, error: built.error[0] });
  const advisories = built.value;

  const contextBytes = Object.freeze([...new TextEncoder().encode(JSON.stringify(canonicalRecord({
    schemaVersion: 1,
    kind: "wave-advisory-decision-context",
    runId: runId.value,
    advisories: advisories.map(({ reference }) => reference),
  })))]);
  const contextDigest = parseContextDigest(sha256Bytes(Uint8Array.from(contextBytes)));
  if (!contextDigest.ok) return preparationFailure(contextDigest.error.message);
  const requestId = parseRequestId(`advisory-decision:${contextDigest.value.slice(0, 32)}`);
  if (!requestId.ok) return preparationFailure(requestId.error.message);
  const material = canonicalRecord({
    requestId: requestId.value,
    decisionDigest: contextDigest.value,
    context: canonicalRecord({
      digest: contextDigest.value,
      slot: canonicalRecord({ kind: "fixed-artifact-slot" as const, path: `contexts/${contextDigest.value}.json` }),
      bytes: contextBytes,
    }),
    advisories,
  });
  waveAdvisoryDecisionMaterialProofs.add(material);
  return canonicalRecord({ ok: true, value: material });
}

export type WaveGateDriveStep =
  | Readonly<{
      kind: "await-advisory-decision";
      material: WaveAdvisoryDecisionRequest;
      state: Extract<WaveGateState, { kind: "awaiting-advisory-decision" }>;
    }>
  | Readonly<{
      kind: "ready-to-complete";
      state: Extract<WaveGateState, { kind: "ready-to-complete" }>;
    }>
  | Readonly<{ kind: "blocked"; message: string; state: WaveGateState }>;

/**
 * Pure driver intent for the post-review Wave Gate seam.
 *
 * The shell supplies only the durable user-decision observation. Canonical
 * Finding counts, stage transitions, advisory material, and completion
 * eligibility all stay behind LC-1, so status and resume cannot grow separate
 * advisory-stage predicates.
 */
export function deriveWaveGateDriveStep(
  snapshot: WaveReadinessSnapshot,
  advisoryApproved: boolean,
): DomainResult<WaveGateDriveStep, WavePreparationError> {
  if (!isCanonicalWaveReadiness(snapshot)) {
    return preparationFailure("Wave Gate drive requires canonical readiness");
  }
  const counts = snapshot.facts.findingCounts;
  if (counts.kind !== "known") return preparationFailure("Wave Gate drive lacks canonical Finding counts");
  const projected = projectWaveGateLifecycle(snapshot, canonicalRecord({
    batchPublished: true,
    acceptedResults: 0,
    rejectedAttempt: null,
    rosterComplete: true,
    activeCritical: counts.value.activeCritical,
    advisoryCount: counts.value.advisory,
    advisoryApproved,
    committed: null,
  }));
  if (!projected.ok) return preparationFailure(projected.error.message);
  const state = projected.value;
  if (state.kind === "awaiting-advisory-decision") {
    const material = deriveWaveAdvisoryDecisionRequest(snapshot.registration.runId, snapshot.graph, snapshot.wave);
    return material.ok
      ? canonicalRecord({ ok: true, value: canonicalRecord({ kind: "await-advisory-decision", material: material.value, state }) })
      : material;
  }
  if (state.kind === "ready-to-complete" && snapshot.gateDecision.verdict.kind === "pass") {
    return canonicalRecord({ ok: true, value: canonicalRecord({ kind: "ready-to-complete", state }) });
  }
  const message = snapshot.gateDecision.verdict.kind === "fail"
    ? snapshot.gateDecision.verdict.reason
    : `Wave Gate lifecycle reached ${state.kind}, not a post-review drive state`;
  return canonicalRecord({ ok: true, value: canonicalRecord({ kind: "blocked", message, state }) });
}

/** Advisory policy remains user-owned. The engine derives whether the action
 * exists from canonical advisory counts and only accepts the exact Wave/run-
 * scoped advisory request. */
export function deriveWaveAdvisoryNextAction(
  snapshot: WaveReadinessSnapshot,
  state: Extract<WaveGateState, { kind: "awaiting-advisory-decision" }>,
): DomainResult<WaveGateNextAction, WavePreparationError> {
  if (!isCanonicalWaveReadiness(snapshot) || state.runId !== snapshot.registration.runId) {
    return preparationFailure("advisory action requires canonical readiness for this lifecycle run");
  }
  const request = deriveWaveAdvisoryDecisionRequest(snapshot.registration.runId, snapshot.graph, snapshot.wave);
  if (!request.ok) return request;
  const actionRequest = waveAdvisoryDecisionActionRequest(request.value);
  if (!actionRequest.ok) return actionRequest;
  const built = awaitUserAction(actionRequest.value);
  if (!built.ok) return preparationFailure(built.error.message);
  const proven = proveWaveGateNextAction(snapshot, state, built.value);
  return proven.ok ? canonicalRecord({ ok: true, value: proven.value }) : preparationFailure(proven.error.message);
}
