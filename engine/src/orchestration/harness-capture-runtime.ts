/**
 * The run-directory half of harness capture, shared by both adapters.
 *
 * `core/harness-capture` owns the RULES — one unambiguous final payload, exact
 * bytes, bind to issued authority. This module owns everything those rules need
 * from a run directory: which requests the run issued, which slots already
 * accepted a capture, which request a native correlator claims, and the write
 * itself.
 *
 * It lives here, and not inside either adapter, because FR-033 requires Pi and
 * Claude Code to capture into the SAME engine-declared slot under the same
 * refusals. A per-adapter copy of this half is exactly how the two harnesses
 * drift into disagreeing about which results are admissible — the drift the
 * shared rules module was written to prevent, reintroduced one layer down.
 * Each adapter therefore contributes only what is genuinely harness-native: how
 * to observe an Agent's final payload, what its own correlator is, and the
 * preliminary responsibilities each capture performs before that observation —
 * resolving the issued request against its registration, parsing the claimed
 * registration, and resource-bounding final-payload selection before any
 * transcript work.
 *
 * The emission seam (T7, AD-8/AD-9) lives here for the same reason: an adapter
 * that observed its transcript through the emission vocabulary hands over the
 * closed emission frames BESIDE the unchanged final-payload candidates, and
 * the canonical selection runs ONCE in this runtime against the ISSUED
 * authority the run directory itself certifies — the same pure eligibility
 * join the render path projects with (`reviewerCaptureEmissionAuthority`).
 * The accepted source is published here too (bounded write-ahead artifact,
 * replay-idempotent), from the provenance the selection decision RETURNED —
 * never reconstructed by a later logger from the transcript.
 */

import { match } from "ts-pattern";
import {
  bindCapture,
  captureKey,
  nativeCaptureObservation,
  recoverNativeCaptureArtifact,
  captureRejectionAuditRecord,
  captureRejectionDedupKey,
  parseFinalPayload,
  type CaptureKey,
  type CaptureReceipt,
  type FinalPayload,
  type FinalPayloadCandidate,
  type HarnessResultIdentity,
} from "../core/harness-capture";
import { observeEmissionCalls, type EmissionCallFrame } from "../core/emission-observation";
import { selectCanonicalPayload } from "../core/emission-ingestion";
import type { IssuedEmissionBindingOf } from "../core/emission-tool";
import {
  admittedReviewerEmissionRoute,
  issuedReviewerEmissionRoute,
  projectRegisteredReviewerProtocol,
  reviewerEmissionEligible,
  type IssuedReviewerProtocol,
} from "../core/reviewer-emission-route";
import { canonicalRecord, parseEffectId, type AgentRequestAuthority, type ArtifactRef, type ContextDigest, type DomainResult } from "../core/orchestration-contract";
import { sha256Hex } from "../core/digest";
import { describeSupersededChild, judgeAttemptChild, parseAttemptSpawn, type AttemptSpawn } from "../core/request-attempt";
import { canonicalJson, type JsonValue } from "../core/review-packet";
import type { AttemptBackend } from "../core/attempt-backend";
import { parseStandaloneReviewerProtocolV3 } from "../core/standalone-lineage-contract";
import { verifyStandalonePanelView } from "./standalone-panel-context";
import { openRegisteredRunDirectory, type AdmittedEmission, type RunDirHandle } from "./run-directory-handle";
import { captureAttestationOf, renderCaptureAttestation, type CaptureAttestation } from "../core/capture-attestation";
import { SECURITY_VERIFICATION_PROGRAM } from "../core/orchestration-contract/programs";
import { canonicalAttestedRunDirectory, captureAttestationLookup, recordCaptureAttestation } from "./capture-attestation-store";
import { CONTEXT_PACKET_MAX_BYTES } from "./stored-context-packets";
import { recordReadCoverageObservation, registeredReadCoverage } from "./standalone-read-coverage-evidence";
import { recordAttemptBackend } from "./attempt-backend-store";

/**
 * Where a run directory is announced explicitly.
 *
 * Operator/supervisor-supplied only: NO production code writes either variable.
 * On both harnesses the façade publishes a durable SESSION RUN BINDING instead
 * (`registerSessionRunBinding`, keyed by `PI_SESSION_ID` on Pi and by
 * `CLAUDE_CODE_SESSION_ID` on Claude Code), and that binding — not the
 * environment — is what carries capture authority across a process boundary:
 * `pi/review-run-authority` reads it back for Pi, `claude-run-authority` for Claude's
 * PostToolUse and SubagentStop hooks. When either variable is set it takes
 * precedence over the binding and half of it is a fault; a supervisor or a test
 * may use them to pin a harness to one run. Absent, with no binding claiming the
 * agent, means "this agent is not part of an orchestration run", which is the
 * common case and NOT an error.
 */
export const RUNS_ROOT_ENV = "LOOM_ORCHESTRATION_RUNS_ROOT";
export const RUN_DIR_ENV = "LOOM_ORCHESTRATION_RUN_DIR";

export type TerminalCaptureRefusal = Readonly<{
  kind: "terminal-refusal";
  reason: string;
  message: string;
}>;

export type CaptureObservation =
  | Readonly<{ kind: "candidates"; candidates: readonly FinalPayloadCandidate[] }>
  | Readonly<{
      kind: "emission-observed";
      /** The harness adapter's complete assistant emission-tool-call frames —
       *  the closed observation vocabulary's input, folded ONCE here by
       *  `observeEmissionCalls` before the selection (AD-8). Zero frames is
       *  the ordinary no-tool observation, not a special case. */
      frames: readonly EmissionCallFrame[];
      /** The unchanged final-payload candidates the extraction arms fold. */
      candidates: readonly FinalPayloadCandidate[];
      /** Why the adapter's transcript walk cannot prove it saw every call (an
       *  unclassifiable line, an orphan tool result), or `null` for a complete
       *  walk. Kept apart from `frames` because it is evidence about the
       *  transcript, not an observed call: emission authority folds it as one
       *  more incomplete frame, extraction-only authority refuses naming it. */
      walkIncompleteness: string | null;
    }>
  | Readonly<{ kind: "unavailable"; reason: string; message: string }>
  | TerminalCaptureRefusal;

export const captureEmissionObservation = (
  frames: readonly EmissionCallFrame[],
  candidates: readonly FinalPayloadCandidate[],
  walkIncompleteness: string | null = null,
): CaptureObservation =>
  Object.freeze({
    kind: "emission-observed" as const,
    frames: Object.freeze([...frames]),
    candidates: Object.freeze([...candidates]),
    walkIncompleteness,
  });

export type CaptureOutcome =
  | Readonly<{ kind: "not-an-orchestration-run" }>
  | Readonly<{ kind: "no-reservation"; agentId: string }>
  | Readonly<{ kind: "captured"; receipt: CaptureReceipt }>
  | Readonly<{ kind: "terminal-rejection"; reason: string; message: string }>
  | Readonly<{ kind: "retriable-failure"; reason: string; message: string }>;

export const terminalCaptureRefusal = (reason: string, message: string): TerminalCaptureRefusal =>
  Object.freeze({ kind: "terminal-refusal", reason, message });

export const captureUnavailable = (reason: string, message: string): CaptureObservation =>
  Object.freeze({ kind: "unavailable", reason, message });

export const captureCandidates = (candidates: readonly FinalPayloadCandidate[]): CaptureObservation =>
  Object.freeze({ kind: "candidates", candidates });

const retriableFailure = (reason: string, message: string): CaptureOutcome =>
  Object.freeze({ kind: "retriable-failure", reason, message });

/**
 * One write-ahead step's verdict: proceed (`ok`), or stop the capture with the
 * outcome to report (`error`). Explicit rather than `CaptureOutcome | null`, so
 * "proceed" is a value of its own and a future non-failure outcome can never be
 * mistaken for a stop.
 */
type WriteAheadResult = DomainResult<void, CaptureOutcome>;

const PROCEED: WriteAheadResult = Object.freeze({ ok: true as const, value: undefined });

const stopWith = (outcome: CaptureOutcome): WriteAheadResult => Object.freeze({ ok: false as const, error: outcome });

// ---------------------------------------------------------------------------
// Issued reviewer emission authority at the capture seam (AD-7/AD-8, T7)
// ---------------------------------------------------------------------------

/**
 * What the capture seam's issued-authority resolution concluded for ONE
 * correlated reviewer request. The eligibility predicate, the registration's
 * protocol projection and the route decision are the render path's own
 * (`core/reviewer-emission-route`), so the two sides cannot disagree about
 * which requests are emission-enabled:
 *
 * - `ineligible` — the request names no issued reviewer-payload contract
 *   (non-producer roles/programs): the no-tool baseline. Observed emission
 *   calls are still refused, never absorbed as absence.
 * - `extraction-only` — the issued contract is explicit extraction-only
 *   (archived v1, unsupported registry cell, or a route the qualified-route
 *   gate does not trust): extraction-only authority cannot be upgraded by an
 *   observed emission call (AD-7).
 * - `emission` — the issued contract selects a frozen registry cell on the
 *   qualified route: the binding the selection admits against.
 * - `unavailable` — the issued authority itself could not be read or parsed:
 *   unavailable evidence, never an invented extraction result.
 *
 * The claim is minted from the DURABLE program registration and the issued
 * request authority — never from prompt markers, harness claims, or model
 * arguments (FR-001) — so a Claude harness (no Pi parent) is extraction-only
 * by construction and a non-qualified provider route cannot be upgraded by
 * any capture-side input.
 */
export type ReviewerCaptureEmissionAuthority =
  | Readonly<{ kind: "ineligible" }>
  | Readonly<{ kind: "extraction-only"; reason: string }>
  | Readonly<{ kind: "emission"; binding: IssuedEmissionBindingOf<"reviewer-payload">; contextDigest: ContextDigest }>
  | Readonly<{ kind: "unavailable"; message: string }>;

/**
 * The issued reviewer emission authority for one correlated request, from the
 * reviewer protocol the Run's capture plan projected out of its durable
 * registration (read once per capture) and the emission decision spawn
 * admission recorded with the child's correlator. Pure: the decision is
 * `core/reviewer-emission-route`'s, and the child's route is the one it was
 * DISPATCHED on, never recomputed — a recomputation would read the parent
 * model, the routing config and a served provider as they are at capture
 * time, so a model switch, an edited config, a catalog that moved to another local
 * model or a provider that is down would
 * turn an emission-enabled child into extraction-only authority and refuse
 * its call. A Pi child admission dispatched without the emission tool
 * captures as extraction-only; a Pi correlator that recorded no decision
 * qualifies against the frozen route alone (a child without the tool makes no
 * call, and the zero-call arm extracts either way).
 */
export function reviewerCaptureEmissionAuthority(
  projected: DomainResult<IssuedReviewerProtocol | null, string>,
  request: AgentRequestAuthority,
  harness: HarnessResultIdentity["harness"],
  admitted: AdmittedEmission,
): ReviewerCaptureEmissionAuthority {
  if (!reviewerEmissionEligible(request)) return Object.freeze({ kind: "ineligible" as const });
  if (!projected.ok) {
    return Object.freeze({ kind: "unavailable" as const, message: projected.error });
  }
  if (projected.value === null) return Object.freeze({ kind: "ineligible" as const });
  if (harness === "pi" && admitted.kind === "not-enabled") {
    return Object.freeze({
      kind: "extraction-only" as const,
      reason: `spawn admission dispatched request ${request.requestId} without the emission tool`,
    });
  }
  const route = harness === "pi" && admitted.kind === "enabled"
    ? admittedReviewerEmissionRoute(projected.value, request, admitted.route)
    : issuedReviewerEmissionRoute(projected.value, request, harness === "pi", null);
  switch (route.kind) {
    case "emission":
      return Object.freeze({ kind: "emission" as const, binding: route.binding, contextDigest: route.contextDigest });
    case "extraction-only":
      return Object.freeze({ kind: "extraction-only" as const, reason: route.reason });
    case "refused":
      return Object.freeze({ kind: "unavailable" as const, message: route.reason });
  }
}

// ---------------------------------------------------------------------------
// Accepted-source provenance (FR-009): bounded, write-ahead, replay-idempotent
// ---------------------------------------------------------------------------

/**
 * The accepted source of one capture, returned BY the selection decision and
 * persisted beside the accepted bytes — never reconstructed by a later logger
 * from the transcript (the plan's provenance posture). The emission arm
 * carries the accepted call's identity and the issued schema digest; the
 * extraction-over-refused-call arm carries the single-call refusal that led
 * to the fallback (FR-006). The zero-call baseline arm carries no refusal —
 * there was none.
 */
export type CaptureSourceProvenance = Readonly<{
  source: "emission-tool" | "extraction";
  toolCallId?: string;
  producerKind?: string;
  /** The issued emission schema version — named `emissionSchemaVersion` in the
   *  record because the record itself carries its own `schemaVersion`. */
  emissionSchemaVersion?: string;
  schemaDigest?: string;
  emissionRefusal?: Readonly<{ code: string; message: string }>;
}>;

/** The bounded publication budget of one source record (the native-capture
 *  observation's bound — these records are small by construction). */
const CAPTURE_SOURCE_BOUND_BYTES = 16_384;

const captureSourceArtifactPath = (requestId: string): string => `capture-sources/${requestId}.json`;

/** The canonical source record for one accepted capture. Deterministic in its
 *  inputs, so an exact replay derives byte-identical record bytes. */
function captureSourceRecord(
  request: AgentRequestAuthority,
  harness: HarnessResultIdentity["harness"],
  provenance: CaptureSourceProvenance,
  payload: FinalPayload,
): Readonly<Record<string, JsonValue>> {
  return canonicalRecord({
    schemaVersion: 1,
    kind: "capture-source" as const,
    requestId: request.requestId,
    slotId: request.slotId,
    attempt: request.attempt,
    harness,
    source: provenance.source,
    ...(provenance.toolCallId === undefined ? {} : { toolCallId: provenance.toolCallId }),
    ...(provenance.producerKind === undefined ? {} : { producerKind: provenance.producerKind }),
    ...(provenance.emissionSchemaVersion === undefined ? {} : { emissionSchemaVersion: provenance.emissionSchemaVersion }),
    ...(provenance.schemaDigest === undefined ? {} : { schemaDigest: provenance.schemaDigest }),
    ...(provenance.emissionRefusal === undefined ? {} : { emissionRefusal: provenance.emissionRefusal }),
    payloadDigest: payload.digest,
    payloadByteLength: payload.byteLength,
  });
}

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * Publish the bounded accepted-source record BEFORE the transcript write —
 * write-ahead evidence bound to the request, through the run directory's
 * existing no-follow artifact publication (the same mechanism and recovery
 * posture as the native capture observation).
 *
 * Exact-replay idempotent: a record already published with IDENTICAL bytes
 * (a crash between publication and the transcript write, replayed) proceeds;
 * a published record describing a DIFFERENT accepted source is a refusal —
 * the recorded selection is authoritative and is never rewritten or silently
 * reconciled (missing/corrupt provenance is unavailable evidence, never an
 * invented historical source).
 */
async function publishCaptureSourceRecord(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  harness: HarnessResultIdentity["harness"],
  provenance: CaptureSourceProvenance,
  payload: FinalPayload,
): Promise<DomainResult<true, string>> {
  const serialized = canonicalJson(captureSourceRecord(request, harness, provenance, payload));
  const bytes = new TextEncoder().encode(serialized);
  if (bytes.length > CAPTURE_SOURCE_BOUND_BYTES) {
    return { ok: false, error: "capture-source record exceeds the 16384-byte publication bound" };
  }
  const path = captureSourceArtifactPath(request.requestId);
  const prior = handle.readArtifactBytes(path, CAPTURE_SOURCE_BOUND_BYTES);
  if (!prior.ok) return { ok: false, error: prior.error.message };
  if (prior.value !== null) {
    return bytesEqual(prior.value, bytes)
      ? { ok: true, value: true }
      : {
          ok: false,
          error: `capture-source provenance for request ${request.requestId} is already published with a different accepted source; the recorded selection is authoritative and is never rewritten`,
        };
  }
  const published = await handle.publishArtifactSet([{ relativePath: path, bytes: [...bytes] }]);
  return published.ok ? { ok: true, value: true } : { ok: false, error: published.error.message };
}

/**
 * Where an accepted payload came from, as the capture pipeline carries it to
 * persistence: chosen BY a selection decision (its provenance is published),
 * or the candidates-only arm no selection ran over (today's byte-identical
 * layout, no record). A closed union rather than a nullable provenance, so the
 * shared persistence pipeline below — not each purpose — decides publication.
 */
type CaptureSource =
  | Readonly<{ kind: "selected"; provenance: CaptureSourceProvenance }>
  | Readonly<{ kind: "unselected" }>;

const selectedSource = (provenance: CaptureSourceProvenance): CaptureSource =>
  Object.freeze({ kind: "selected" as const, provenance: Object.freeze(provenance) });

const UNSELECTED_SOURCE: CaptureSource = Object.freeze({ kind: "unselected" as const });

/**
 * Why a capture did not happen, in operator-facing words.
 *
 * Written beside the union rather than at the call site: `pi/extension` derived
 * it twice, byte-for-byte, in the two branches that report a failed capture, so
 * the two diagnostics could drift apart while describing the same value. A
 * `captured` outcome has no failure to describe and says so rather than
 * pretending to.
 */
export function describeCaptureFailure(outcome: CaptureOutcome): string {
  return match(outcome)
    .with({ kind: "terminal-rejection" }, ({ reason, message }) => `${reason}: ${message}`)
    .with({ kind: "retriable-failure" }, ({ reason, message }) => `${reason}: ${message}`)
    .with({ kind: "no-reservation" }, ({ agentId }) => `no reservation for ${agentId}`)
    .with({ kind: "not-an-orchestration-run" }, () => "orchestration run authority was unavailable")
    .with({ kind: "captured" }, () => "capture succeeded")
    .exhaustive();
}

/**
 * Terminalise one refused capture and return what the operator must be told.
 *
 * ONE home for the whole protocol — tombstone, audit record, and the journal
 * identity that record dedups by — because both adapters need it and two copies
 * had already drifted: the engine copy let a journal-append failure throw out of
 * a function whose stated contract is "refusals are returned, never thrown",
 * while the Pi copy turned the identical fault into a string. One journal fault,
 * two classifications, plus a shared dedup key only one side could change.
 *
 * The refusal is a parsed `TerminalCaptureRefusal`; infrastructure failures
 * cannot inhabit that type and therefore cannot call this protocol accidentally.
 * The durable diagnostic is derived once from its reason and message.
 *
 * It never throws, and it never loses the cause. When the tombstone cannot be
 * written the returned message carries the ORIGINAL refusal as well as the
 * persistence error, because at that point no on-disk trace of the reason exists
 * at all and "rejection-persistence" alone would name the wrong component.
 */
export async function terminalizeCaptureRejection(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  refusal: TerminalCaptureRefusal,
): Promise<CaptureOutcome> {
  const diagnostic = `${refusal.reason}: ${refusal.message}`;
  let terminal: Awaited<ReturnType<RunDirHandle["rejectCapture"]>>;
  try {
    terminal = await handle.rejectCapture(request, diagnostic);
  } catch (error) {
    return retriableFailure(
      "rejection-persistence",
      `capture refused (${diagnostic}) and its rejection persistence crashed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!terminal.ok) {
    return retriableFailure(
      "rejection-persistence",
      `capture refused (${diagnostic}) and its rejection could not be persisted: ${terminal.error.message}`,
    );
  }
  try {
    await handle.appendEvent({
      schemaVersion: 1,
      sequence: 0,
      dedupKey: captureRejectionDedupKey(request.requestId, request.attempt),
      recordedAtMs: Date.now(),
      event: captureRejectionAuditRecord(request, diagnostic),
    });
    return { kind: "terminal-rejection", reason: refusal.reason, message: refusal.message };
  } catch (error) {
    return {
      kind: "terminal-rejection",
      reason: "rejection-audit-unsynchronized",
      message: `capture refused (${diagnostic}); it was terminalised but its audit event could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * The issued request one native correlator resolves to, plus what a caller
 * needs to act on it.
 */
export type CorrelatedRequest = Readonly<{
  handle: RunDirHandle;
  issued: readonly AgentRequestAuthority[];
  identity: HarnessResultIdentity;
  /** The native child the correlator names: the attempt's holder, or a child
   *  of an attempt that predates claims (`judgeAttemptChild`). */
  child: AttemptSpawn;
  request: AgentRequestAuthority;
  /** The emission decision spawn admission recorded with the correlator. */
  admittedEmission: AdmittedEmission;
}>;

export type CorrelatedRequestResolution =
  | Readonly<{ ok: true; value: CorrelatedRequest }>
  | Readonly<{ ok: false; outcome: CaptureOutcome }>;

/**
 * Resolve "which request does this native correlator answer" in ONE place.
 *
 * Opening the run, reading its correlator binding, and loading the issued
 * authority is the same three-step question for every consumer: the capture path
 * below, and `subagent-stop/dispatch`, which must know the program a stop
 * belongs to BEFORE it decides whether legacy TaskGraph settlement applies. Two
 * copies of that question is how a harness ends up calling a stop "unrelated"
 * while its own capture path still fills the slot, so the question has exactly
 * one asker.
 *
 * Decisions only — nothing here terminalises, tombstones, or writes. What an
 * unresolved correlator MEANS (refusal, tombstone, or silence for an agent in
 * nobody's run) belongs to the caller, and `ok: false` carries the same typed
 * `CaptureOutcome` the capture path already reports, so the caller that refuses
 * and the caller that audits cannot disagree about the words.
 */
export function resolveCorrelatedRequest(args: Readonly<{
  harness: HarnessResultIdentity["harness"];
  runsRoot: string | undefined;
  runDirectory: string | undefined;
  nativeId: string;
}>): CorrelatedRequestResolution {
  if (args.runsRoot === undefined && args.runDirectory === undefined) {
    return { ok: false, outcome: { kind: "not-an-orchestration-run" } };
  }
  if (args.runsRoot === undefined || args.runDirectory === undefined) {
    return {
      ok: false,
      outcome: retriableFailure(
        "run-authority",
        "orchestration capture requires both runsRoot and runDirectory",
      ),
    };
  }

  const opened = openRegisteredRunDirectory(args.runsRoot, args.runDirectory);
  if (!opened.ok) {
    return { ok: false, outcome: retriableFailure("run-directory", opened.error.message) };
  }
  const handle = opened.value;

  const correlator = handle.readHarnessCorrelator(args.harness, args.nativeId);
  if (!correlator.ok) {
    return { ok: false, outcome: retriableFailure("correlator", correlator.error.message) };
  }
  if (correlator.value === null) {
    return {
      ok: false,
      outcome: {
        kind: "no-reservation",
        agentId: args.nativeId.length === 0 ? "(missing)" : args.nativeId,
      },
    };
  }
  return resolveIssuedMatch(handle, correlator.value);
}

function resolveIssuedMatch(handle: RunDirHandle,
  binding: NonNullable<Extract<ReturnType<RunDirHandle["readHarnessCorrelator"]>, { ok: true }>["value"]>,
): CorrelatedRequestResolution {
  const issued = handle.readIssuedRequests();
  if (!issued.ok) {
    return { ok: false, outcome: retriableFailure("requests", issued.error.message) };
  }
  const request = issued.value.find(({ requestId }) => requestId === binding.requestId);
  if (request === undefined) {
    return {
      ok: false,
      outcome: retriableFailure(
        "unknown-request",
        "correlated request has no issued authority",
      ),
    };
  }
  if (binding.role !== request.role || binding.attempt !== request.attempt) {
    return {
      ok: false,
      outcome: {
        kind: "terminal-rejection",
        reason: "correlator-authority",
        message: `correlator authority ${binding.role}/attempt-${binding.attempt} does not match issued request ${request.role}/attempt-${request.attempt}`,
      },
    };
  }

  const identity: HarnessResultIdentity = Object.freeze({
    harness: binding.harness,
    requestId: binding.requestId,
    attempt: binding.attempt,
    nativeId: binding.nativeId,
  });
  const child = parseAttemptSpawn(binding.harness, binding.nativeId);
  if (!child.ok) return { ok: false, outcome: retriableFailure("correlator", child.error) };
  const standing = attemptStanding(handle, request, child.value);
  if (standing !== null) return { ok: false, outcome: standing };
  return Object.freeze({
    ok: true,
    value: Object.freeze({ handle, issued: issued.value, identity, child: child.value, request, admittedEmission: binding.admittedEmission }),
  });
}

/**
 * Whether `child` answers `request`'s attempt (`judgeAttemptChild`): null when
 * it does — it holds the attempt, or the attempt predates claims — else the
 * outcome that refuses it. One child answers each attempt: a child superseded
 * by a re-spawn after it withdrew is refused here, for every consumer of the
 * correlation, without a tombstone, because the attempt belongs to the child
 * that superseded it. An unreadable attempt is retriable: whose result this is
 * cannot be known.
 */
function attemptStanding(handle: RunDirHandle, request: AgentRequestAuthority, child: AttemptSpawn): CaptureOutcome | null {
  const attempt = handle.readRequestAttempt(request);
  if (!attempt.ok) return retriableFailure("attempt", attempt.error.message);
  const standing = judgeAttemptChild(attempt.value, child);
  return standing.kind === "superseded"
    ? { kind: "terminal-rejection", reason: "superseded-child", message: describeSupersededChild(request, child, standing) }
    : null;
}

/**
 * Capture one finished Agent's result into its reserved slot.
 *
 * Pure with respect to decisions: every refusal is returned as a typed outcome
 * the caller audits rather than guessed at. Terminal refusals that reached a
 * real reservation and left it UNFILLED are durably recorded
 * (`terminalizeCaptureRejection` tombstones the attempt and journals the audit
 * record), because a rejected attempt that left no trace is indistinguishable
 * from an attempt that never happened. Retriable infrastructure failures never
 * tombstone the attempt; environment repair may safely retry it.
 *
 * Three other families write nothing, each because it has nothing to write against.
 * The refusals that never resolved a reservation — `not-an-orchestration-run`,
 * `no-reservation`, `run-authority`, `run-directory`, `correlator`,
 * `requests`, `unknown-request` and `attempt` — never reached one.
 * `superseded-child` reached a reservation another child holds (loom#258): a
 * tombstone would end that child's attempt for a result that answers nothing.
 * And `duplicate-capture` reached a reservation that is already durably FILLED:
 * `rejectCapture` refuses to tombstone a captured attempt by design. Current v3
 * alone may recover a missing receipt, after a fresh native observation proves
 * the original write-ahead request/context/correlator and exact captured bytes.
 * Existing receipts and legacy duplicates remain refusals; replay cannot recover.
 *
 * The adapter supplies the two harness-native facts — the native correlator and
 * every candidate final payload it observed — and nothing else differs between
 * them.
 *
 * Candidates are handed over in full rather than pre-selected: pre-selection is
 * exactly where "pick the last text block" hides an ambiguity the engine should
 * have refused.
 */
type CaptureHarnessInput = Readonly<{
  harness: HarnessResultIdentity["harness"];
  runsRoot: string | undefined;
  runDirectory: string | undefined;
  nativeId: string;
  /**
   * Every tool output the harness transcript records as delivered to the
   * Agent, in order — the read-coverage observation's only input (ADR-0022).
   * Lazy: it is called only when the Run carries a read obligation. Absent
   * means the adapter cannot observe tool outputs, which records an
   * unobservable attempt rather than inventing coverage.
   */
  observeToolOutputs?: () => readonly string[];
  /**
   * Which model answered (ADR-0195). Called once for a correlated result, after
   * `observe`, whatever becomes of the answer. An adapter without it records nothing.
   */
  observeBackend?: () => AttemptBackend;
}> & (
  | Readonly<{ observe: () => CaptureObservation; candidates?: never }>
  | Readonly<{ candidates: readonly FinalPayloadCandidate[]; observe?: never }>
);

// ---------------------------------------------------------------------------
// Per-purpose capture persistence: ONE interface, both purposes behind it
// ---------------------------------------------------------------------------

/**
 * Everything that differs between the legacy capture purpose and the native
 * standalone-successor purpose, behind one interface. The purpose used to be a
 * flag branched at four call sites (candidate byte limit, duplicate set,
 * context reading, persistence); the successor branch of the last one returned
 * before the accepted-source publication, so a successor capture won by an
 * emission call recorded no source (FR-009). Now the purpose only supplies
 * its own steps, and `persistBoundCapture` runs the shared pipeline —
 * admit → record read coverage → publish the accepted source → write — so no
 * purpose can skip a write-ahead step.
 */
type CapturePersistence = Readonly<{
  /** A purpose-specific refusal over the observed candidates, decided before
   *  any selection or transcript work; null admits them. */
  refuseCandidates: (candidates: readonly FinalPayloadCandidate[]) => Readonly<{ reason: string; message: string }> | null;
  /** The already-captured set `bindCapture` refuses duplicates against. */
  duplicateGuard: (captured: ReadonlySet<CaptureKey>) => ReadonlySet<CaptureKey>;
  /** Every pre-write CHECK this purpose owns (context binding, durable-receipt
   *  state). It publishes nothing. */
  admit: (handle: RunDirHandle, request: AgentRequestAuthority) => Promise<WriteAheadResult>;
  /** The purpose's durable write of the accepted bytes. */
  write: (
    handle: RunDirHandle,
    request: AgentRequestAuthority,
    receipt: CaptureReceipt,
    payload: FinalPayload,
    observation: "fresh" | "recapture",
  ) => Promise<CaptureOutcome>;
}>;

/** The context-binding refusal both purposes share: the packet the request
 *  names must describe that exact request and role. */
async function contextBinding(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  context: Readonly<{ requestId: string; role: string }>,
): Promise<WriteAheadResult> {
  if (context.requestId === request.requestId && context.role === request.role) return PROCEED;
  return stopWith(await terminalizeCaptureRejection(handle, request, terminalCaptureRefusal(
    "context-binding",
    `context ${request.contextDigest} does not describe request ${request.requestId}/${request.role}`,
  )));
}

const LEGACY_CAPTURE: CapturePersistence = Object.freeze<CapturePersistence>({
  refuseCandidates: () => null,
  duplicateGuard: (captured) => captured,
  admit: async (handle, request) => {
    const context = handle.readContext(request.contextDigest);
    if (!context.ok) return stopWith(retriableFailure("context", context.error.message));
    return contextBinding(handle, request, context.value);
  },
  write: async (handle, request, receipt, payload) => {
    const written = await handle.captureTranscript(request, payload.bytes);
    if (!written.ok) {
      const rejection = handle.readCaptureRejection(request);
      return rejection.ok && rejection.value !== null
        ? { kind: "terminal-rejection", reason: "transcript", message: written.error.message }
        : retriableFailure("transcript", written.error.message);
    }
    return { kind: "captured", receipt };
  },
});

const nativeCaptureEffect = (request: AgentRequestAuthority) =>
  parseEffectId(`effect:capture:${sha256Hex(`${request.requestId}:${request.attempt}`)}`);

const STANDALONE_SUCCESSOR_CAPTURE: CapturePersistence = Object.freeze<CapturePersistence>({
  refuseCandidates: (candidates) =>
    candidates.some(candidate => Buffer.byteLength(candidate.text, "utf8") > 1_048_576)
      ? Object.freeze({ reason: "payload-byte-limit", message: "native successor final exceeds the unchanged 1048576-byte reviewer budget" })
      : null,
  // Only current native capture can reconcile an unreceipted write. Its durable
  // observation and exact bytes are proved by `write`; legacy duplicate rules stay intact.
  duplicateGuard: () => new Set(),
  admit: async (handle, request) => {
    const context = request.program === "standalone-review"
      ? handle.readStandaloneSuccessorContext(request.contextDigest, CONTEXT_PACKET_MAX_BYTES)
      : handle.readContext(request.contextDigest);
    if (!context.ok) return stopWith(retriableFailure("context", context.error.message));
    const bound = await contextBinding(handle, request, context.value);
    if (!bound.ok) return bound;
    if (request.program === "refutation-panel") {
      if (context.value.schemaVersion === 3) return stopWith(retriableFailure("context", "refutation uses its own explicit packet contract"));
      const view = verifyStandalonePanelView(handle, context.value);
      if (!view.ok) return stopWith(retriableFailure("context", view.error));
    }
    const effect = nativeCaptureEffect(request);
    if (!effect.ok) return stopWith(retriableFailure("receipt", effect.error.message));
    const existing = handle.readReceipt(effect.value, 16_384);
    if (!existing.ok) return stopWith(retriableFailure("receipt", existing.error.message));
    // Any existing receipt (including a foreign/contradictory one) precludes repair.
    // Normal already-receipted duplicate delivery remains a refusal, not a new witness.
    if (existing.value !== null) return stopWith({ kind: "terminal-rejection", reason: "duplicate-capture", message: "native capture already has a durable receipt; duplicate delivery cannot replace it" });
    const rejected = handle.readCaptureRejection(request);
    if (!rejected.ok) return stopWith(retriableFailure("transcript", rejected.error.message));
    if (rejected.value !== null) return stopWith({ kind: "terminal-rejection", reason: "transcript", message: rejected.value });
    return PROCEED;
  },
  write: async (handle, request, receipt, payload, observation) => {
    const effect = nativeCaptureEffect(request);
    if (!effect.ok) return retriableFailure("receipt", effect.error.message);
    const artifact = await observeNativeCaptureArtifact(handle, request, receipt, payload, observation);
    if (!artifact.ok) return retriableFailure("transcript", artifact.error);
    const recorded = await handle.recordReceipt({ kind: "raw-transcript-captured", effectId: effect.value,
      runId: handle.runId, requestId: request.requestId, artifact: artifact.value });
    if (!recorded.ok) return retriableFailure("receipt", `native bytes captured but durable receipt unavailable: ${recorded.error.message}`);
    return { kind: "captured", receipt };
  },
});

/**
 * Everything one capture needs from the Run's durable registration, read and
 * parsed ONCE: the persistence purpose, whether the Run records a read-coverage
 * observation (ADR-0022), and the reviewer protocol the emission authority
 * selects against. A schema-3 standalone-review registration (with the exact
 * frozen v3 protocol) is the native successor purpose; every other
 * registration is legacy. A reviewer-protocol projection failure is carried,
 * not raised: only the emission path reads it, as unavailable authority. The
 * capture-attestation step is resolved once from the request's program, so the
 * shared pipeline runs whatever the plan supplies and names no program itself.
 */
type RunCapturePlan = Readonly<{
  purpose: CapturePersistence;
  readCoverage: ReadCoveragePlan;
  reviewerProtocol: DomainResult<IssuedReviewerProtocol | null, string>;
  attest: CaptureAttestationStep;
}>;

/**
 * The capture-attestation write-ahead step (ADR-0067, amended): what a capture
 * records in the protected attestation store before its bytes land in the
 * run. A plan field, so the program that needs one supplies it and every other
 * program supplies `NO_ATTESTATION`.
 */
type CaptureAttestationStep = (runDirectory: string, request: AgentRequestAuthority, receipt: CaptureReceipt) => WriteAheadResult;

const NO_ATTESTATION: CaptureAttestationStep = () => PROCEED;

const captureAttestationStep = (request: AgentRequestAuthority): CaptureAttestationStep =>
  request.program === SECURITY_VERIFICATION_PROGRAM ? attestSecurityVerifierCapture : NO_ATTESTATION;

/**
 * Whether, and from what, a capture records its read-coverage observation:
 * - `none` — the Run carries no read obligation;
 * - `record-observed` — the adapter observes delivered tool outputs; the
 *   thunk stays lazy so a Run with no obligation never projects them;
 * - `record-unobservable` — the Run carries an obligation but the adapter
 *   cannot observe tool outputs, which records an explicitly unobservable
 *   attempt rather than inventing coverage.
 */
type ReadCoveragePlan =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "record-observed"; toolOutputs: () => readonly string[] }>
  | Readonly<{ kind: "record-unobservable" }>;

function readCoveragePlan(obligated: boolean, observeToolOutputs: (() => readonly string[]) | undefined): ReadCoveragePlan {
  if (!obligated) return Object.freeze({ kind: "none" as const });
  return observeToolOutputs === undefined
    ? Object.freeze({ kind: "record-unobservable" as const })
    : Object.freeze({ kind: "record-observed" as const, toolOutputs: observeToolOutputs });
}

function readRunCapturePlan(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  observeToolOutputs: (() => readonly string[]) | undefined,
): DomainResult<RunCapturePlan, string> {
  const registration = handle.readProgramRegistration(16_777_216);
  if (!registration.ok) return { ok: false, error: registration.error.message };
  const raw = registration.value;
  const coverage = registeredReadCoverage(raw);
  if (!coverage.ok) return { ok: false, error: coverage.error };
  const successor = typeof raw === "object" && raw !== null && Object.getOwnPropertyDescriptor(raw, "schemaVersion")?.value === 3 &&
    Object.getOwnPropertyDescriptor(raw, "kind")?.value === "standalone-review";
  if (successor && !parseStandaloneReviewerProtocolV3(Object.getOwnPropertyDescriptor(raw, "reviewerProtocol")?.value).ok) {
    return { ok: false, error: "successor capture requires the exact registered protocol descriptor" };
  }
  return {
    ok: true,
    value: Object.freeze({
      purpose: successor ? STANDALONE_SUCCESSOR_CAPTURE : LEGACY_CAPTURE,
      readCoverage: readCoveragePlan(coverage.value !== null, observeToolOutputs),
      reviewerProtocol: projectRegisteredReviewerProtocol(raw),
      attest: captureAttestationStep(request),
    }),
  };
}

export async function captureHarnessResult(args: CaptureHarnessInput): Promise<CaptureOutcome> {
  const resolved = resolveCorrelatedRequest(args);
  if (!resolved.ok) return resolved.outcome;
  const outcome = await captureCorrelatedResult(args, resolved.value);
  return outcome.kind === "retriable-failure" ? releaseEndedAttempt(resolved.value, outcome) : outcome;
}

/**
 * A retriable failure is observed only once its child has ended (Claude's
 * SubagentStop, Pi's tool result). When it landed neither bytes nor a
 * tombstone, the reservation still awaits its capture, which the re-spawn
 * resume asks for supplies. So the ended child withdraws its Request Attempt
 * Claim (loom#258) and that re-spawn is admitted; from then on the re-spawned
 * child holds the attempt and the ended child's result is refused at
 * resolution (`judgeAttemptChild`). A failure after the bytes landed (a
 * receipt that could not be written) settled the attempt, whose claim stays as
 * the record of its child: the withdrawal decides that, and leaves the outcome
 * as it was. Only a withdrawal that fails is added to the outcome, never dropped.
 */
async function releaseEndedAttempt(
  correlated: CorrelatedRequest,
  outcome: Extract<CaptureOutcome, { kind: "retriable-failure" }>,
): Promise<CaptureOutcome> {
  const withdrawn = await correlated.handle.withdrawAttemptClaim(correlated.request, correlated.child);
  return withdrawn.ok
    ? outcome
    : retriableFailure(outcome.reason, `${outcome.message}; its ended child still claims the attempt: ${withdrawn.error.message}`);
}

/**
 * Record who answered, before anything is decided about the answer, so a refused
 * one says so too. A result that could not be read is not noted: the child may
 * deliver it again, and only the first note of a child is kept. It is a note and
 * no evidence: when it cannot be kept, that is said on stderr and the capture
 * goes on, for losing a finished review over it would cost the review.
 */
async function noteAttemptBackend({ observeBackend }: CaptureHarnessInput, { handle, request, child }: CorrelatedRequest): Promise<void> {
  if (observeBackend === undefined) return;
  const problem = await recordAttemptBackend(handle, request, child, observeBackend());
  if (problem !== null) process.stderr.write(`[loom] which model answered ${request.requestId} was not recorded: ${problem}\n`);
}

async function captureCorrelatedResult(args: CaptureHarnessInput, correlated: CorrelatedRequest): Promise<CaptureOutcome> {
  const { handle, issued, identity, request, admittedEmission } = correlated;

  const reject = (reason: string, message: string): Promise<CaptureOutcome> =>
    terminalizeCaptureRejection(handle, request, terminalCaptureRefusal(reason, message));

  const observation = args.observe === undefined
    ? captureCandidates(args.candidates)
    : args.observe();
  if (observation.kind === "unavailable") return retriableFailure(observation.reason, observation.message);
  await noteAttemptBackend(args, correlated);
  if (observation.kind === "terminal-refusal") {
    return terminalizeCaptureRejection(handle, request, observation);
  }
  const plan = readRunCapturePlan(handle, request, args.observeToolOutputs);
  if (!plan.ok) return retriableFailure("registration", plan.error);
  const refused = plan.value.purpose.refuseCandidates(observation.candidates);
  if (refused !== null) return reject(refused.reason, refused.message);
  // The canonical selection seam (T7, AD-8/AD-9): an adapter that observed the
  // transcript through the emission vocabulary hands over BOTH projections —
  // assistant emission-tool-call frames and the unchanged final-payload
  // candidates — and the selection is made ONCE here, against the issued
  // authority the run directory itself carries. The candidates-only arm
  // below is the pre-selection adapters' existing contract and stays
  // byte-identical.
  if (observation.kind === "emission-observed") {
    return captureSelectedEmission(handle, request, identity, issued, args.harness, admittedEmission, observation, plan.value, reject);
  }
  const payload = parseFinalPayload(observation.candidates);
  if (!payload.ok) return reject(payload.error.reason, payload.error.message);
  return bindAndPersistCapture(handle, request, identity, issued, payload.value, plan.value, UNSELECTED_SOURCE);
}

/**
 * The duplicate-bind rule the selection paths share with the extraction
 * baseline: `duplicate-capture` must NOT tombstone (the slot already holds
 * accepted bytes and `rejectCapture` refuses a captured attempt); every other
 * bind refusal leaves the reservation unfilled and is terminalised.
 */
async function bindAndPersistCapture(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  identity: HarnessResultIdentity,
  issued: readonly AgentRequestAuthority[],
  payload: FinalPayload,
  plan: RunCapturePlan,
  source: CaptureSource,
): Promise<CaptureOutcome> {
  const captured = handle.readCapturedAttempts();
  if (!captured.ok) return retriableFailure("transcripts", captured.error.message);
  const bound = bindCapture({
    issued,
    identity,
    payload,
    alreadyCaptured: plan.purpose.duplicateGuard(captured.value),
  });
  if (!bound.ok) {
    return bound.error.reason === "duplicate-capture"
      ? { kind: "terminal-rejection", reason: bound.error.reason, message: bound.error.message }
      : terminalizeCaptureRejection(handle, request, terminalCaptureRefusal(bound.error.reason, bound.error.message));
  }
  return persistBoundCapture(handle, request, bound.value, payload, plan, source,
    captured.value.has(captureKey(request.slotId, request.attempt)) ? "recapture" : "fresh");
}

/**
 * The BOTH-causes diagnostic the two engine-refused selection arms share
 *  (FR-006/AD-9: one rejection carrying both causes, never two).
 */
const describeRefusalPair = (
  emissionRefusal: Readonly<{ code: string; message: string }>,
  extraction: Readonly<{ reason: string; message: string }>,
): string =>
  `emission arguments were refused [${emissionRefusal.code}]: ${emissionRefusal.message}; ` +
    `final-message extraction was refused [${extraction.reason}]: ${extraction.message}`;

/**
 * The capture seam's ONE canonical selection (AD-8/AD-9, T7): the emission
 * observation is folded once, the selection runs against the ISSUED binding
 * the run directory itself certifies (`reviewerCaptureEmissionAuthority`
 * — never an adapter claim), and every closed selection arm maps onto the
 * existing capture outcome vocabulary. The refusal arms terminalise with the
 * selection's own diagnostics (FR-006/FR-007/FR-014); the accepted arms bind
 * and persist with the provenance the decision RETURNED, so the accepted
 * source is published by the decision site and never reconstructed from the
 * transcript later.
 *
 * Extraction-only and non-producer authority (the `ineligible` and
 * `extraction-only` arms — archived v1 contracts, unsupported registry cells,
 * routes the qualified-route gate does not trust, non-Pi harnesses) keep the
 * unchanged extraction semantics when NO emission call was observed, and
 * refuse an observed emission call outright: extraction-only authority cannot
 * be upgraded by a call to a tool the issued request never advertised (AD-7).
 * An incomplete transcript walk refuses there too (it cannot prove the call
 * absent), under the same reason but with a message that names the walk
 * instead of counting calls that were never observed.
 */
async function captureSelectedEmission(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  identity: HarnessResultIdentity,
  issued: readonly AgentRequestAuthority[],
  harness: HarnessResultIdentity["harness"],
  admittedEmission: AdmittedEmission,
  observation: Extract<CaptureObservation, { kind: "emission-observed" }>,
  plan: RunCapturePlan,
  reject: (reason: string, message: string) => Promise<CaptureOutcome>,
): Promise<CaptureOutcome> {
  const authority = reviewerCaptureEmissionAuthority(plan.reviewerProtocol, request, harness, admittedEmission);
  if (authority.kind === "unavailable") return retriableFailure("emission-authority", authority.message);
  const walk = observation.walkIncompleteness;
  if (authority.kind !== "emission") {
    if (observation.frames.length > 0 || walk !== null) {
      const authorityClass = authority.kind === "extraction-only" ? "extraction-only" : "non-producer";
      const detail = authority.kind === "extraction-only"
        ? authority.reason
        : `request ${request.requestId} carries no issued producer contract`;
      // A walk-only refusal names the transcript, never a call it did not see.
      const cause = observation.frames.length > 0
        ? `capture observed ${observation.frames.length} emission tool call(s) under ${authorityClass} authority (${detail}); ` +
          "extraction-only authority cannot be upgraded by an observed emission call"
        : `capture cannot rule out a hidden emission tool call under ${authorityClass} authority (${detail}); ` +
          "extraction-only authority cannot be upgraded by an emission call the transcript walk may have lost";
      return reject("unexpected-emission-call", walk === null ? cause : `${cause}; ${walk}`);
    }
    const payload = parseFinalPayload(observation.candidates);
    if (!payload.ok) return reject(payload.error.reason, payload.error.message);
    return bindAndPersistCapture(handle, request, identity, issued, payload.value, plan, UNSELECTED_SOURCE);
  }
  const frames: readonly EmissionCallFrame[] = walk === null
    ? observation.frames
    : [...observation.frames, Object.freeze({ kind: "incomplete" as const, toolCallId: null, reason: walk })];
  const selection = selectCanonicalPayload(authority.binding, observeEmissionCalls(frames), observation.candidates);
  switch (selection.kind) {
    case "emission-tool-arguments":
      return bindAndPersistCapture(handle, request, identity, issued, selection.payload, plan, selectedSource({
        source: "emission-tool" as const,
        toolCallId: selection.call.toolCallId,
        producerKind: selection.call.kind.kind,
        emissionSchemaVersion: authority.binding.version,
        schemaDigest: authority.binding.schemaDigest,
      }));
    case "final-message-extraction":
      if (!selection.fallback.ok) return reject(selection.fallback.error.reason, selection.fallback.error.message);
      return bindAndPersistCapture(handle, request, identity, issued, selection.fallback.value, plan,
        selectedSource({ source: "extraction" as const }));
    case "extraction-over-refused-call":
      if (!selection.fallback.ok) {
        return reject("emission-and-extraction-refused", describeRefusalPair(selection.emissionRefusal, selection.fallback.error));
      }
      return bindAndPersistCapture(handle, request, identity, issued, selection.fallback.value, plan, selectedSource({
        source: "extraction" as const,
        emissionRefusal: { code: selection.emissionRefusal.code, message: selection.emissionRefusal.message },
      }));
    case "duplicate-emission-call":
      return reject("ambiguous-emission-call",
        `result carried ${selection.calls.length} distinct emission tool calls ` +
          `(${selection.calls.map(({ toolCallId }) => toolCallId).join(", ")}); exactly one successfully executed call is allowed`);
    case "refused-call-no-fallback":
      return reject("emission-and-extraction-refused", describeRefusalPair(selection.emissionRefusal, selection.extraction));
    case "observation-refused":
      return reject(selection.refusal.code, selection.refusal.message);
  }
}

/**
 * The shared persistence pipeline every purpose runs, its write-ahead steps in
 * this order and nowhere else:
 *
 * 1. ADMIT — the purpose's own pre-write checks; they publish nothing.
 * 2. READ COVERAGE — a read-coverage Run (ADR-0022) records the attempt's read
 *    observation for a standalone-review request, so every captured
 *    transcript of such a Run has its observation beside it. Requests of other
 *    programs (refutation verifiers) carry no read obligation.
 * 3. ACCEPTED SOURCE — whenever a selection decision produced the payload, its
 *    provenance is published (same posture as the native capture
 *    observation); the candidates-only arm publishes nothing and keeps today's
 *    byte-identical layout.
 * 4. ATTEST — the plan's capture-attestation step (`plan.attest`, resolved
 *    from the request's program; a no-op for every program but
 *    security-verification).
 * 5. WRITE — the purpose's durable write of the accepted bytes.
 *
 * A failed write-ahead step never consumes the attempt and never leaves
 * evidence silently unrecorded. It is retriable infrastructure, except where
 * the step names a permanent refusal (an admit check's terminal rejection, an
 * attestation conflict) that no retry of these bytes can clear.
 */
async function persistBoundCapture(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  receipt: CaptureReceipt,
  payload: FinalPayload,
  plan: RunCapturePlan,
  source: CaptureSource,
  observation: "fresh" | "recapture",
): Promise<CaptureOutcome> {
  const admitted = await plan.purpose.admit(handle, request);
  if (!admitted.ok) return admitted.error;
  const covered = await match(plan.readCoverage)
    .with({ kind: "none" }, async () => PROCEED)
    .with({ kind: "record-observed" }, ({ toolOutputs }) => recordReadCoverage(handle, request, toolOutputs))
    .with({ kind: "record-unobservable" }, () => recordReadCoverage(handle, request, () => null))
    .exhaustive();
  if (!covered.ok) return covered.error;
  if (source.kind === "selected") {
    const published = await publishCaptureSourceRecord(handle, request, receipt.harness, source.provenance, payload);
    if (!published.ok) return retriableFailure("capture-source", published.error);
  }
  const attested = plan.attest(handle.runDirectory, request, receipt);
  if (!attested.ok) return attested.error;
  return plan.purpose.write(handle, request, receipt, payload, observation);
}

/**
 * The security verifier's capture attestation (ADR-0067, amended): record, in
 * the protected attestation store, that THIS harness process captured exactly
 * these bytes for exactly this request — before the bytes land in the run. A
 * ballot is authoritative only when its capture digest matches this record, so
 * a transcript written into the run by anything else (a subagent's shell, a
 * forged CLI write) is never ballotable. Write-ahead, like the native capture
 * observation: a failed transcript write after it leaves an attestation for
 * bytes the run does not hold, which proves nothing and blocks nothing a
 * matching re-capture needs.
 *
 * A refused record is classified by what the store holds
 * (`attestationRefusal`): a different attestation already recorded for this
 * request is a permanent conflict, every other refusal is retriable I/O.
 */
export function attestSecurityVerifierCapture(
  runDirectory: string,
  request: AgentRequestAuthority,
  receipt: CaptureReceipt,
): WriteAheadResult {
  const directory = canonicalAttestedRunDirectory(runDirectory);
  if (!directory.ok) return stopWith(retriableFailure("capture-attestation", directory.error));
  const attestation = captureAttestationOf(request, receipt, directory.value);
  if (attestation === null) return PROCEED;
  if (!attestation.ok) return stopWith(retriableFailure("capture-attestation", attestation.error));
  const recorded = recordCaptureAttestation(attestation.value);
  return recorded.ok ? PROCEED : stopWith(attestationRefusal(attestation.value, recorded.error));
}

/**
 * Why an attestation could not be recorded, as the outcome to report. An
 * attestation is never replaced, so when the store already holds a DIFFERENT
 * one for this (run directory, request), these bytes can never be attested:
 * the conflict is `terminal-rejection` (`capture-attestation-conflict`), naming
 * both digests — a retry of the same bytes cannot clear it, and only a capture
 * of exactly the attested bytes can complete the attempt. The reservation is
 * NOT tombstoned, because that capture may still arrive. Anything else (the
 * store unwritable or unreadable) is transient I/O and stays retriable.
 */
function attestationRefusal(attestation: CaptureAttestation, refusal: string): CaptureOutcome {
  const held = captureAttestationLookup(attestation.runDirectory)(attestation.requestId);
  if (held.kind !== "attested" || renderCaptureAttestation(held.attestation) === renderCaptureAttestation(attestation)) {
    return retriableFailure("capture-attestation", refusal);
  }
  return Object.freeze({
    kind: "terminal-rejection" as const,
    reason: "capture-attestation-conflict",
    message: `request ${attestation.requestId} of ${attestation.runDirectory} already holds a capture attestation for different bytes ` +
      `(attested ${held.attestation.digest}, ${held.attestation.byteLength} bytes; this capture ${attestation.digest}, ` +
      `${attestation.byteLength} bytes). An attestation is never replaced, so retrying these bytes cannot succeed; ` +
      "only a capture of exactly the attested bytes can complete this attempt",
  });
}

/**
 * The read-coverage write-ahead step of a Run that carries a read obligation:
 * a standalone-review request records its observation — `observe()` is called
 * only then, so tool outputs are projected only for a request that owes them
 * (`null` records an unobservable attempt). Requests of other programs
 * (refutation verifiers) carry no read obligation and record nothing. A
 * failed record is the retriable outcome that stops the capture.
 */
async function recordReadCoverage(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  observe: () => readonly string[] | null,
): Promise<WriteAheadResult> {
  if (request.program !== "standalone-review") return PROCEED;
  const recorded = await recordReadCoverageObservation(handle, request, observe());
  return recorded.ok ? PROCEED : stopWith(retriableFailure("read-coverage", recorded.error));
}

async function observeNativeCaptureArtifact(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  receipt: CaptureReceipt,
  payload: FinalPayload,
  observation: "fresh" | "recapture",
): Promise<DomainResult<ArtifactRef, string>> {
  const path = `native-capture-observations/${request.requestId}.json`;
  if (observation === "recapture") {
    const prior = handle.readArtifactBytes(path, 16_384);
    if (!prior.ok) return { ok: false, error: prior.error.message };
    const bytes = handle.readTranscriptBytes(request, 1_048_576);
    if (!bytes.ok) return { ok: false, error: bytes.error.message };
    return recoverNativeCaptureArtifact({ request, receipt, payload, observation: prior.value, capturedBytes: bytes.value });
  }
  const bytes = Buffer.from(nativeCaptureObservation(request, receipt, payload.origin));
  if (bytes.length > 16_384) return { ok: false, error: "native capture observation exceeds 16384-byte bound" };
  // Freeze request/context/native identity BEFORE the exclusive raw write. This is
  // inert write-ahead evidence, not a receipt; replay never promotes it to authority.
  const observed = await handle.publishArtifactSet([{ relativePath: path, bytes: [...bytes] }]);
  if (!observed.ok) return { ok: false, error: observed.error.message };
  const written = await handle.captureTranscript(request, payload.bytes);
  return written.ok ? written : { ok: false, error: written.error.message };
}

/**
 * Render a capture outcome for the audit log, or `null` when there was nothing
 * to capture. Both adapters emit the SAME text: a rejection must be visible,
 * because silence here looks exactly like a run that had nothing to capture.
 */
export function captureAuditLine(prefix: string, outcome: CaptureOutcome): string | null {
  if (outcome.kind === "terminal-rejection") {
    return `${prefix}: rejected (${outcome.reason}): ${outcome.message}\n`;
  }
  if (outcome.kind === "retriable-failure") {
    return `${prefix}: retriable failure (${outcome.reason}): ${outcome.message}\n`;
  }
  if (outcome.kind === "no-reservation") {
    return `${prefix}: no reservation for ${outcome.agentId}\n`;
  }
  if (outcome.kind === "captured") {
    return `${prefix}: captured ${outcome.receipt.requestId} (${outcome.receipt.byteLength} bytes)\n`;
  }
  return null;
}
