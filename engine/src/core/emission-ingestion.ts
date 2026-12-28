/**
 * The ONE observation/selection decision for the ingestion seams (AD-8/AD-9):
 * the closed emission observation is folded once from the transport frames,
 * every observed call is checked against the issued binding, the distinct-call
 * count decides, and only the single-call state reaches schema selection.
 * Every producer kind crosses it at the capture seam, and its output is always
 * the canonical payload bytes (ADR-0212) — provenance and refusal diagnostics
 * are returned BY the decision, never reconstructed by callers from the input
 * records.
 *
 * The decision pipeline is fixed and ordered:
 *
 *   unusable observation refuses
 *   → every observed call is bound to the issued request attempt, producer
 *     kind and schema version (wrong request / unexpected kind / unexpected
 *     version refuses — FR-014; a misbound call is never filtered away, never
 *     self-decoded, and can never be absorbed into a mere ambiguity count)
 *   → the count of DISTINCT tool-call identities decides
 *     (zero → extraction verbatim; one that succeeded → schema admission; one
 *     that failed → extraction, the refusal kept; ≥2 → ambiguity, with the
 *     ambiguity arm carrying its observed calls)
 *   → the single-call state admits the arguments through
 *     `admitIssuedEmissionArguments` (schema-driven wire-form
 *     canonicalization of the observed transport form, then schema selection
 *     through the issued registry cell — the execute shell's own admission).
 *     The canonicalization matters here because the transcript records what
 *     the model emitted, not what the child executed: on routes without
 *     server-side constrained decoding a conforming payload is observed with
 *     JSON-encoded strings for declared non-string fields. The binding is
 *     nominal (mint-only), so its registry cell is certified by type (AD-8)
 *     and accepted-call provenance can only carry a minted schema digest.
 *
 * The observation side of that pipeline — the transport frames, the closed
 * emission observation and its ONE fold — lives in `emission-observation`;
 * this module imports it and owns the BINDING and the SELECTION over it, and
 * builds the accepted payload through `harness-capture`'s `finalPayloadOf`. Wrong kind/version/request and unusable
 * observations therefore reject before schema selection, and they are
 * REFUSALS, not absence: the boundary
 * classifies them (evidence/infrastructure), the kernel never invents a
 * successful fallback for them. The two semantic rejection arms —
 * `duplicate-emission-call` and `refused-call-no-fallback` — are the rows that
 * consume the existing request-slot attempt budget (one rejection, not two;
 * attempt 1 may advance to a fresh attempt-2 spawn, attempt 2 is terminal).
 * Startup/transport infrastructure unavailability produces no observation at
 * all and stays the shell's existing infrastructure recovery.
 *
 * Pure module: no I/O, no clock, no randomness; inside the project's
 * `pureModules` (all of engine/src/core/, .claude/linter/rules/config.json),
 * so machine-purity.test.ts audits its whole transitive closure. It must not import panel-program.ts,
 * accepted-source.ts or persistent-panel.ts — ADR-0018's layering, gated by the same suite because both sides of that
 * edge are pure and the closure alone cannot see it. PR
 * #52's fail-closed extraction is consumed verbatim
 * (`parseFinalPayload` — never modified, called exactly as the capture runtime
 * calls it), so wherever the selection is extraction the fallback behavior is
 * exactly today's: any behavioral divergence from the no-op baseline can only
 * originate from the validated, deterministic emission path. That containment
 * law holds for the zero-call state and for the single-refused-call state
 * where extraction is selected — and deliberately claims NOTHING for duplicate
 * or misbound calls (AD-9: property tests assert those rejection outcomes
 * rather than skip them under a misleading universal containment name).
 */

import {
  admitIssuedEmissionArguments,
  type EmissionArgumentAdmission,
  type EmissionParseFailure,
  type IssuedEmissionBinding,
} from "./emission-tool";
import {
  finalPayloadOf,
  parseFinalPayload,
  type CaptureRejection,
  type FinalPayload,
  type FinalPayloadCandidate,
} from "./harness-capture";
import {
  canonicalCall,
  type EmissionObservation,
  type EmissionObservationRefusal,
  type EmissionToolCall,
} from "./emission-observation";
import {
  canonicalRecord,
  parseRequestId,
  type DomainResult,
} from "./orchestration-contract/identity";

// ---------------------------------------------------------------------------
// Binding check and count decision
// ---------------------------------------------------------------------------

/**
 * The binding-checked, count-decided observation decision: refusal before counting, counting before schema selection.
 * The duplicate arm carries the ambiguity's content — the observed DISTINCT
 * calls in first-observed order — so the selection's rejection names what was
 * observed instead of a bare count (FR-007), never reconstructed by callers
 * from the input frames.
 */
type ObservationDecision =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "single-call"; call: EmissionToolCall }>
  | Readonly<{ kind: "failed-call"; call: EmissionToolCall; reason: string }>
  | Readonly<{ kind: "duplicate-emission-call"; calls: readonly EmissionToolCall[] }>
  | Readonly<{ kind: "observation-refused"; refusal: EmissionObservationRefusal }>;

/** The first misbinding of one observed call against the issued binding, or
 *  null when the call is correctly bound. Field order is the FR-014 check
 *  order: request attempt, then producer kind, then schema version.
 *
 *  The observed request id is untrusted transport data (the adapter's
 *  attribution), so it is PARSED here — where it first meets issued
 *  authority — and compared brand to brand: a malformed id and a foreign id
 *  are the same `wrong-request` refusal, never a raw string compared against
 *  a branded identity. */
const misbindingOf = (
  expected: IssuedEmissionBinding,
  call: EmissionToolCall,
): EmissionObservationRefusal | null => {
  const observedRequest = parseRequestId(call.requestId);
  if (!observedRequest.ok || observedRequest.value !== expected.requestId) {
    return canonicalRecord({
      code: "wrong-request" as const,
      message: `emission tool call ${call.toolCallId} was observed under request ${call.requestId} rather than the issued request ${expected.requestId}`,
    });
  }
  if (call.kind.kind !== expected.kind.kind) {
    return canonicalRecord({
      code: "unexpected-kind" as const,
      message: `emission tool call ${call.toolCallId} carries producer kind ${call.kind.kind} rather than the issued ${expected.kind.kind}`,
    });
  }
  if (call.version !== expected.version) {
    return canonicalRecord({
      code: "unexpected-version" as const,
      message: `emission tool call ${call.toolCallId} carries schema version ${call.version} rather than the issued ${expected.version}`,
    });
  }
  return null;
};

/** Every call the observation carries, in observation order — the
 *  binding check's scan list. Exhaustive over the closed observation, so a
 *  new arm fails to compile here instead of silently skipping its calls. */
function observationCalls(observation: EmissionObservation): readonly EmissionToolCall[] {
  switch (observation.kind) {
    case "single-call":
    case "failed-call": return [observation.call];
    case "multiple-calls": return observation.calls;
    case "absent":
    case "unusable": return [];
  }
}

/**
 * Why the attempt's one emission call supplies no payload (FR-006): the
 * admission refuses its arguments, or the call failed although they are
 * admissible (the harness blocked it, or holds a stricter schema).
 */
export type EmissionCallRefusal = EmissionParseFailure | Readonly<{ code: "failed-call"; message: string }>;

/** The retained single-call refusal (FR-006): the admission's code and
 *  message verbatim, canonical-recorded so the diagnostic is bounded. */
const retainedRefusalOf = (
  admitted: Extract<EmissionArgumentAdmission, { kind: "refused" }>,
): EmissionParseFailure => canonicalRecord({ code: admitted.code, message: admitted.message });

function decideBoundObservation(
  expected: IssuedEmissionBinding,
  observation: EmissionObservation,
): ObservationDecision {
  if (observation.kind === "unusable") {
    return canonicalRecord({
      kind: "observation-refused" as const,
      refusal: canonicalRecord({ code: "unusable-observation" as const, message: observation.reason }),
    });
  }
  for (const call of observationCalls(observation)) {
    const misbinding = misbindingOf(expected, call);
    if (misbinding !== null) {
      return canonicalRecord({ kind: "observation-refused" as const, refusal: misbinding });
    }
  }
  // Exhaustive over the guard-narrowed observation: every arm — the zero-call
  // arm included — is an explicit case, never an implicit fall-through return,
  // so a new observation arm fails to compile here instead of silently
  // selecting the extraction baseline.
  switch (observation.kind) {
    case "single-call":
      return canonicalRecord({ kind: "single-call" as const, call: observation.call });
    case "failed-call":
      return canonicalRecord({ kind: "failed-call" as const, call: observation.call, reason: observation.reason });
    case "multiple-calls":
      return canonicalRecord({
        kind: "duplicate-emission-call" as const,
        calls: Object.freeze([...observation.calls]),
      });
    case "absent":
      return canonicalRecord({ kind: "absent" as const });
  }
}

// ---------------------------------------------------------------------------
// Canonical-payload selection
// ---------------------------------------------------------------------------

/**
 * The deterministic canonical-payload selection —
 * every AD-9 row in one pure decision, with the extraction arm carrying its
 * existing `parseFinalPayload` result verbatim.
 *
 * - Zero emission calls: PR #52's extraction engages exactly as today, with
 *   no retained refusal — the no-op baseline (FR-004/FR-005/FR-010/AS-006).
 * - One complete, correctly bound call with valid arguments: emission wins
 *   deterministically, regardless of any final text (FR-003/AS-003) — the
 *   existing issuance joins still decide admission downstream.
 * - One correctly bound call that failed, or whose arguments the engine
 *   refuses: the arguments are never ingested (FR-006), and a failed call's are
 *   not even when they are valid. The refusal says what is wrong with them, or
 *   that the call failed. Usable final extraction is accepted with the
 *   refusal RETAINED and no retry consumed; unusable extraction is the
 *   `refused-call-no-fallback` rejection carrying BOTH causes — one rejection,
 *   not two (AD-9).
 * - Two or more DISTINCT calls: ambiguity, even when one call is valid or a
 *   final message is present (FR-007/AS-019) — the record-count semantics are
 *   validity-blind and identity-based: identical arguments under different
 *   call identities are still two calls, and an exact replay of one call is
 *   still one call (the fold). The rejection carries the ambiguity's content:
 *   the observed distinct calls in first-observed order.
 * - Misbound (wrong request/kind/version) or unusable observations: the
 *   `observation-refused` typed refusal — never absence, never a fallback
 *   (FR-014/AD-9); the boundary classifies it.
 *
 * The expected binding is the issued one, whatever its producer kind, so the
 * selection admits only through that binding's own registry cell and an
 * unexpected kind can never select its own decoder.
 */
export type IngestionSelection =
  | Readonly<{
      kind: "emission-tool-arguments";
      payload: FinalPayload;
      source: "emission-tool";
      /** The accepted call, projected to the contract fields — the provenance
       *  the capture runtime journals beside the accepted payload (FR-009),
       *  returned by the decision, never reconstructed from input records. */
      call: EmissionToolCall;
    }>
  | Readonly<{
      kind: "final-message-extraction";
      /** PR #52's parseFinalPayload result, verbatim: success carries the
       *  admitted payload, rejection carries the existing zero-candidate and
       *  ambiguity rejection vocabulary the caller terminalises as today.
       *  This arm IS the no-op baseline: NO emission call was observed, so
       *  there is no refusal to retain — the field this arm used to carry as a
       *  nullable is representable only on the refused-call arm below. */
      fallback: DomainResult<FinalPayload, CaptureRejection>;
      source: "extraction";
    }>
  | Readonly<{
      kind: "extraction-over-refused-call";
      /** PR #52's parseFinalPayload result, verbatim (same contract as the
       *  baseline arm). Extraction was selected OVER a single failed or
       *  engine-refused call and consumed no retry (FR-006). */
      fallback: DomainResult<FinalPayload, CaptureRejection>;
      source: "extraction";
      /** FR-006: the retained refusal of the single emission call that led
       *  here — REQUIRED, not nullable: the arm exists only because a refusal
       *  was observed and retained. */
      emissionRefusal: EmissionCallRefusal;
    }>
  | Readonly<{
      kind: "duplicate-emission-call";
      /** FR-007: the ambiguity's content — the observed DISTINCT calls in
       *  first-observed order, returned by the decision so the caller's
       *  terminal diagnostics name what was observed instead of a bare
       *  count, and never reconstructed from the input frames. */
      calls: readonly EmissionToolCall[];
    }>
  | Readonly<{
      kind: "refused-call-no-fallback";
      /** The single refused call's retained refusal (FR-006). */
      emissionRefusal: EmissionCallRefusal;
      /** The extraction's existing rejection — both causes retained by one
       *  rejection, not two (AD-9). */
      extraction: CaptureRejection;
    }>
  | Readonly<{ kind: "observation-refused"; refusal: EmissionObservationRefusal }>;

/**
 * The canonical payload bytes for validated emission arguments: the ADMITTED
 * value (the registry parser's output) serialized deterministically, then
 * built through the fallback's own encode-once constructor. The stored bytes
 * are therefore this canonical encoding of what was admitted, not the
 * observed transport bytes — Pi exposes only parsed arguments at this seam
 * (ADR-0015), so no "exact admitted bytes" exist to store instead.
 */
const finalPayloadOfArguments = (payload: unknown): FinalPayload =>
  finalPayloadOf("emission-tool-arguments", JSON.stringify(payload, null, 2));

/** The selection over one call that supplies no payload: the final message
 *  answers when it is usable, and otherwise both causes make one rejection. */
function selectOverRefusedCall(
  emissionRefusal: EmissionCallRefusal,
  finalMessageCandidates: readonly FinalPayloadCandidate[],
): IngestionSelection {
  const fallback = parseFinalPayload(finalMessageCandidates);
  return fallback.ok
    ? canonicalRecord({ kind: "extraction-over-refused-call" as const, fallback, source: "extraction" as const, emissionRefusal })
    : canonicalRecord({ kind: "refused-call-no-fallback" as const, emissionRefusal, extraction: fallback.error });
}

export function selectCanonicalPayload(
  expected: IssuedEmissionBinding,
  observation: EmissionObservation,
  finalMessageCandidates: readonly FinalPayloadCandidate[],
): IngestionSelection {
  const decision = decideBoundObservation(expected, observation);
  switch (decision.kind) {
    case "observation-refused":
    case "duplicate-emission-call":
      return decision;
    case "single-call": {
      const admitted = admitIssuedEmissionArguments(expected, decision.call.arguments);
      if (admitted.kind === "valid") {
        return canonicalRecord({
          kind: "emission-tool-arguments" as const,
          payload: finalPayloadOfArguments(admitted.payload),
          source: "emission-tool" as const,
          call: canonicalCall(decision.call),
        });
      }
      return selectOverRefusedCall(retainedRefusalOf(admitted), finalMessageCandidates);
    }
    case "failed-call": {
      const admitted = admitIssuedEmissionArguments(expected, decision.call.arguments);
      return selectOverRefusedCall(
        admitted.kind === "refused" ? retainedRefusalOf(admitted) : { code: "failed-call", message: decision.reason },
        finalMessageCandidates,
      );
    }
    case "absent":
      return canonicalRecord({
        kind: "final-message-extraction" as const,
        fallback: parseFinalPayload(finalMessageCandidates),
        source: "extraction" as const,
      });
  }
}
