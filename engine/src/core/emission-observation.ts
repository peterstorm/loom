/**
 * The emission observation vocabulary (AD-8, FR-002/FR-006/FR-007/FR-014):
 * how a harness adapter reports assistant emission-tool calls (frames —
 * complete, failed, or incomplete with a reason), the ONE fold from frames to
 * the closed emission observation (absent / the child's one call, complete or
 * failed, over the failed ones it corrected / multiple calls of which none is
 * the child's / unusable with a reason), and the observation-refusal codes.
 *
 * Adapters observe ASSISTANT TOOL CALLS, never JSON pasted into user or
 * tool-result text: a final-message payload is `harness-capture`'s
 * `FinalPayloadCandidate`, never an emission observation, and the two
 * vocabularies cannot be confused at the type level because they never share a
 * constructor. The only constructor the two sides share is `finalPayloadOf`,
 * which `emission-ingestion` calls to build the accepted payload. The selection
 * OVER the observation is `emission-ingestion`'s contract; this module mints
 * only what the fold needs.
 *
 * Pure module: no I/O, and only type-level knowledge of the emission registry,
 * so the capture vocabulary's dependency closure stays small.
 */

import { boundDiagnosticMessage, canonicalRecord, canonicalStructuralEquals } from "./orchestration-contract/identity";
import type { EmissionSchemaVersion } from "./emission-tool";
import type { PayloadProducerKind } from "./agent-catalog-projections";

/**
 * One complete, request-bound emission-tool call as the harness adapters
 * observe it: the issued request attempt the frame was observed under (the
 * adapter's attribution — verified, never trusted, by the selection's binding
 * check in `emission-ingestion`), the transport's tool-call identity, the
 * producer kind and schema version the call's tool carries, and the arguments
 * as observed. Untrusted transport data: the selection compares `requestId`
 * against the issued binding rather than re-parsing it, so a malformed id can
 * only fail the match (wrong-request refusal), never impersonate the issued
 * request.
 */
export type EmissionToolCall = Readonly<{
  requestId: string;
  toolCallId: string;
  kind: PayloadProducerKind;
  version: EmissionSchemaVersion;
  arguments: unknown;
}>;

/**
 * One observed emission-tool transport frame.
 *
 * - `complete`: the call ran, and its one result says it succeeded.
 * - `failed`: the call's one result says it failed, so the child was told no:
 *   the tool refused the arguments, the harness did before running it, or it
 *   was blocked. What happened is known, and the child may still answer in its
 *   final message. The arguments never become the payload, valid or not.
 * - `incomplete`: what became of the call is not known, so the fold refuses it
 *   with the reason and never reclassifies it as absence (AD-8). `toolCallId`
 *   is null when the adapter could not recover which call it was.
 *
 * `calledAt` and `toldAt` are places in the one transcript the frames were
 * read from: of the call, and of the result that told the child it failed. A
 * call made after `toldAt` was made knowing of the failure.
 */
export type EmissionCallFrame =
  | Readonly<{ kind: "complete"; call: EmissionToolCall; calledAt: number }>
  | Readonly<{ kind: "failed"; call: EmissionToolCall; calledAt: number; toldAt: number; reason: string }>
  | Readonly<{ kind: "incomplete"; toolCallId: string | null; reason: string }>;

/** The frame of a call whose one result says it failed, keeping what that result
 *  `said`: the harness's or the tool's own reason, which nothing else records. */
export const failedCallFrame = ({ call, calledAt, toldAt, origin, said }: Readonly<{
  call: EmissionToolCall; calledAt: number; toldAt: number; origin: string; said: string;
}>): EmissionCallFrame => Object.freeze({
  kind: "failed" as const,
  call,
  calledAt,
  toldAt,
  reason: boundDiagnosticMessage(`emission tool call ${call.toolCallId} failed (${origin}): ${said.trim() || "its result gives no reason"}`),
});

/** A call that failed, and why. */
export type FailedEmissionCall = Readonly<{ call: EmissionToolCall; reason: string }>;

/**
 * The closed emission observation (AD-8): absent, one call that is the child's
 * (complete or failed), multiple calls of which none is, or unusable with a
 * reason. `corrected` holds the failed calls that the child's one call was made
 * after, in the order they were made. The vocabulary is closed — a consumer
 * switching on `kind` over these five arms is exhaustive.
 */
export type EmissionObservation =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "single-call"; call: EmissionToolCall; corrected: readonly FailedEmissionCall[] }>
  | Readonly<{ kind: "failed-call"; call: EmissionToolCall; reason: string; corrected: readonly FailedEmissionCall[] }>
  | Readonly<{ kind: "multiple-calls"; calls: readonly [EmissionToolCall, EmissionToolCall, ...EmissionToolCall[]] }>
  | Readonly<{ kind: "unusable"; reason: string }>;

/**
 * The contract-field projection of one observed call, shared by the fold and
 * by the selection's accepted-call provenance. Adapter provenance beyond the
 * contract fields is projected away, so the observation — and therefore the
 * selection — is a function of the contract fields only and never of how much
 * provenance an adapter attached.
 */
export function canonicalCall(call: EmissionToolCall): EmissionToolCall {
  return canonicalRecord({
    requestId: call.requestId,
    toolCallId: call.toolCallId,
    kind: Object.freeze({ kind: call.kind.kind }),
    version: call.version,
    arguments: call.arguments,
  });
}

/** A frame whose call has an outcome: it succeeded or it failed. */
type SettledFrame = Exclude<EmissionCallFrame, Readonly<{ kind: "incomplete" }>>;

/**
 * The first field on which two frames sharing one tool-call identity differ, or
 * null for an exact replay: the contract fields in FR-014 order (request id,
 * producer kind, schema version, arguments), then the outcome. The retained
 * refusal names WHAT differed — the model's correction surface and the
 * operator's journal read the reason, never just that a contradiction exists.
 * The identity itself cannot differ: the fold groups frames by it. A failure's
 * reason and the places are not compared, because they say where the call was seen.
 */
const firstDifferingField = (seen: SettledFrame, frame: SettledFrame): string | null => {
  if (seen.call.requestId !== frame.call.requestId) return "requestId";
  if (!canonicalStructuralEquals(seen.call.kind, frame.call.kind)) return "kind";
  if (seen.call.version !== frame.call.version) return "version";
  if (!canonicalStructuralEquals(seen.call.arguments, frame.call.arguments)) return "arguments";
  return seen.kind === frame.kind ? null : "outcome";
};

/**
 * The frame fold's first phase: replay-deduplicate settled frames by
 * tool-call identity (exact replays idempotent, contradictions refused with
 * the differing field), refuse incomplete frames and empty identities
 * outright. The returned union keeps the refusal as data so the observation
 * selection below stays a pure projection.
 */
const foldFramesToCalls = (
  frames: readonly EmissionCallFrame[],
): { kind: "observed"; settled: readonly SettledFrame[] } | { kind: "refused"; reason: string } => {
  // One structure carries first-observed order: a Map's insertion order IS
  // first-observed order, so the distinct-call set needs no parallel array to
  // keep in agreement with it.
  const settledByIdentity = new Map<string, SettledFrame>();
  for (const frame of frames) {
    if (frame.kind === "incomplete") {
      return { kind: "refused", reason: frame.toolCallId === null
        ? `an emission tool call was observed incomplete: ${frame.reason}`
        : `emission tool call ${frame.toolCallId} was observed incomplete: ${frame.reason}` };
    }
    const { toolCallId, kind } = frame.call;
    if (toolCallId.length === 0) {
      // The reason names the observed producer kind: the operator journal reads
      // this diagnostic to find WHICH family's calls cannot be bound, without
      // re-opening the transcript.
      return { kind: "refused", reason: `an observed ${kind.kind} emission tool call carries an empty tool-call identity` };
    }
    const seen = settledByIdentity.get(toolCallId);
    if (seen === undefined) {
      settledByIdentity.set(toolCallId, frame);
      continue;
    }
    // No differing field is an exact replay of one already-observed call — idempotent (FR-007).
    const differing = firstDifferingField(seen, frame);
    if (differing !== null) {
      return { kind: "refused", reason:
        `contradictory duplicate transport frames for emission tool call ${toolCallId} (differing: ${differing})` };
    }
  }
  return { kind: "observed", settled: [...settledByIdentity.values()] };
};

/** Whether `frame` failed and the child was told so before it made the call `last`. */
const isCorrectedBy = (last: SettledFrame) => (frame: SettledFrame): frame is Extract<SettledFrame, Readonly<{ kind: "failed" }>> =>
  frame.kind === "failed" && frame.toldAt < last.calledAt;

/**
 * The ONE fold from observed transport frames to the closed emission
 * observation — the observation decision `selectCanonicalPayload` in
 * `emission-ingestion` reads, not a caller-maintained policy. The fold is
 * binding-blind: it classifies by tool-call identity alone, so the same fold
 * serves every issued binding and every path (misbinding is the selection's
 * check against the issued binding).
 *
 * - Any incomplete frame refuses the attempt with its reason: the
 *   observation is unusable, never reclassified as absence (AD-8), and the
 *   first incomplete frame in observation order names the refusal.
 * - Frames sharing one tool-call identity are the same call replayed:
 *   idempotent when every frame carries the identical record (request id,
 *   kind, version, structurally-equal arguments and outcome — FR-007's "same
 *   observed call"), and contradictory — unusable — when any frame differs (FR-007's
 *   "contradictory records sharing call identity MUST refuse rather than
 *   deduplicate silently"), with the refusal naming the first differing
 *   field in FR-014 order (request id, producer kind, schema version,
 *   arguments), then the outcome. Replayed frames with the same identity and bytes
 *   therefore add no consumption and no publication.
 * - The DISTINCT identities decide, in first-observed order. None → absent.
 *   Otherwise the last call is the child's, single-call or failed-call by its
 *   outcome, when every call before it failed and the child was told so first
 *   (ADR-0019). Else → multiple-calls, which the selection refuses as an
 *   ambiguity: a call that succeeded is never replaced, and calls of one
 *   message do not correct each other.
 * - An empty tool-call identity cannot be bound or replay-deduplicated, so a
 *   settled frame carrying one makes the observation unusable.
 */
export function observeEmissionCalls(frames: readonly EmissionCallFrame[]): EmissionObservation {
  const folded = foldFramesToCalls(frames);
  if (folded.kind === "refused") {
    return canonicalRecord({ kind: "unusable" as const, reason: folded.reason });
  }
  const [first, second, ...rest] = folded.settled;
  if (first === undefined) return canonicalRecord({ kind: "absent" as const });
  const last = rest.at(-1) ?? second ?? first;
  const earlier = folded.settled.slice(0, -1);
  const failedBefore = earlier.filter(isCorrectedBy(last));
  if (second !== undefined && failedBefore.length < earlier.length) {
    return canonicalRecord({
      kind: "multiple-calls" as const,
      calls: Object.freeze([canonicalCall(first.call), canonicalCall(second.call), ...rest.map(({ call }) => canonicalCall(call))] as const),
    });
  }
  const corrected = Object.freeze(failedBefore.map(({ call, reason }) => canonicalRecord({ call: canonicalCall(call), reason })));
  return last.kind === "complete"
    ? canonicalRecord({ kind: "single-call" as const, call: canonicalCall(last.call), corrected })
    : canonicalRecord({ kind: "failed-call" as const, call: canonicalCall(last.call), reason: last.reason, corrected });
}

/**
 * The closed refusal vocabulary for observations that are not a semantic
 * payload decision (AD-9): an unusable observation (incomplete or
 * contradictory frames), or a call bound to the wrong request attempt,
 * producer kind, or schema version. Never absence, never a fallback — the
 * boundary classifies these as evidence/infrastructure, never as a consumed
 * semantic attempt.
 */
export type EmissionObservationRefusalCode =
  | "unusable-observation"
  | "wrong-request"
  | "unexpected-kind"
  | "unexpected-version";

export type EmissionObservationRefusal = Readonly<{
  code: EmissionObservationRefusalCode;
  message: string;
}>;
