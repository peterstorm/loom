/**
 * Where a retry appendix's words come from: the durable records of the refused
 * attempts before the request (its attempt 1, and after a slot restart every
 * earlier attempt), re-observed on every drive.
 *
 * The pass that DISCOVERS a rejection can always name the defect; a later
 * resume that only re-issues an already-recorded retry could not, so it
 * substituted something weaker — a fixed unattributed notice for a Wave
 * reviewer, a checkpoint field the codec itself says authenticates nothing for
 * a standalone reviewer. Both are the same defect: the appendix was remembered
 * rather than observed. A generic notice on a final attempt is a blind repeat
 * with extra words.
 *
 * Each function here reads the record that proves the rejection and returns the
 * appendix fact, or a refusal naming what is missing. None returns a generic
 * diagnostic, and none accepts one from a caller. The module owns only "which
 * durable record, and what does its absence mean": the derivations themselves
 * live in core (`parseWaveRetryDiagnosticSection`, `reconcileSpecCheck`,
 * `refutationRejectionDiagnostic`) so the render stays a pure function of facts.
 *
 * Pure-read volume: it reads the Run Directory and returns values. It never
 * writes, never spawns, and never throws for a missing record — absence is a
 * refusal, which is the only way a drive can report it without guessing.
 */
import { bySlotAttempt, isLaterAttempt, type AgentRequestAuthority, type DomainResult } from "../../../core/orchestration-contract";
import {
  licensedAppendixKind,
  type FrameOnlyRetryAppendixKind,
  type RetryAppendix,
  type RunObservedRetryAppendixKind,
} from "../../../core/issued-request-task";
import type { ContextPacket } from "../../../core/context-packets";
import { parseWaveRetryDiagnosticSection, type StandaloneRetryProtocolVersion } from "../../../core/reviewer-retry";
import { parseSpecCheckOutput, reconcileSpecCheck } from "../../../core/spec-check";
import type { SpecCheckFloorAuthority } from "../../../core/requirement-coverage";
import type { SpecCheck } from "../../../types";
import type { RunDirHandle } from "../../../orchestration/run-directory-handle";
import { durableCaptureRejection } from "./durable-requests";
import { parseRegisteredFacadeProgram, type RegisteredStandaloneProgram } from "./registration";

/** The packet section `deriveWaveAttemptTwo` appends to a retry packet: the
 *  attempt-1 parser rejection, in the exact bytes `waveRetryDiagnostic`
 *  persists. Its label alone is not authority — `parseWaveRetryDiagnosticSection`
 *  requires the bytes to be one canonical diagnostic. */
const WAVE_RETRY_SECTION_LABEL = "wave-review-attempt-1-rejection" as const;

const SPEC_CHECK_ROLE = "spec-check-invoker" as const;

/** The Wave reviewer's protocol version, as the retry packet was built: the
 *  same projection `deriveWaveAttemptTwo` uses when it writes the diagnostic. */
const waveProtocolVersion = (packet: ContextPacket): 1 | 2 => packet.schemaVersion === 2 ? 2 : 1;

/**
 * The Wave reviewer retry appendix, from the durable retry packet.
 *
 * The discovering pass writes the attempt-1 parser reason into the retry
 * packet's `wave-review-attempt-1-rejection` section; that packet is a frozen
 * artifact of the run, so re-reading it is the same observation the discovering
 * pass made — not a copy of a sentence, the section bytes themselves, parsed by
 * the same canonical parser. A packet that predates the section carries no
 * rejection record at all, and this refuses instead of falling back to the
 * notice that used to stand in for it.
 */
export function observeWaveReviewerRetry(
  handle: RunDirHandle,
  authority: AgentRequestAuthority,
): DomainResult<Extract<RetryAppendix, { kind: "wave-reviewer-retry" }>, string> {
  if (authority.program !== "wave-gate" || authority.attempt !== 2 || authority.role === SPEC_CHECK_ROLE) {
    return { ok: false, error: `request ${authority.requestId} is not a Wave reviewer retry` };
  }
  const packet = handle.readContext(authority.contextDigest);
  if (!packet.ok) {
    return { ok: false, error: `Wave reviewer retry packet ${authority.contextDigest} is unreadable: ${packet.error.message}` };
  }
  const protocolVersion = waveProtocolVersion(packet.value);
  const section = packet.value.variableContext.find(({ label }) => label === WAVE_RETRY_SECTION_LABEL);
  if (section === undefined) {
    return { ok: false, error:
      `Wave reviewer retry packet ${packet.value.digest} carries no ${WAVE_RETRY_SECTION_LABEL} section, ` +
      "so its rejection reason is not a durable fact of this run (a retry packet that predates the section); " +
      "attempt 2 cannot name the defect, so it must not be re-issued" };
  }
  const parsed = parseWaveRetryDiagnosticSection(section.bytes, protocolVersion);
  return parsed.ok
    ? { ok: true, value: { kind: "wave-reviewer-retry", reason: parsed.reason, protocolVersion } }
    : { ok: false, error: `Wave reviewer retry packet ${packet.value.digest} carries a non-canonical rejection diagnostic: ${parsed.message}` };
}

/**
 * The Wave spec-check retry appendix, from the protected rejection record.
 *
 * The spec-check slot's rejection is not a sentence about bytes alone: only the
 * `transcript` cause is re-derivable from the captured attempt-1 output, and
 * the protected record says which cause it is (`specCheckNeedsReapplication`
 * draws the same line). So this PROVES the record instead of replacing it:
 *
 *  - `transcript` — re-parse the durable attempt-1 transcript under the same
 *    epoch floor and require the re-derivation to refuse with the recorded
 *    error. The issued text therefore stays the bytes the discovering pass
 *    wrote, and the record cannot drift from the evidence it claims.
 *  - `settled-floor` / `projection-unavailable` — the error is a decision under
 *    the epoch's authority, not a parse of these bytes; the protected record is
 *    the fact, so it is used as recorded.
 *
 * A transcript that is now ACCEPTED evidence beside a record that names a
 * rejection is a contradiction, and it refuses: the appendix must not tell a
 * child to fix a defect its own bytes do not have.
 */
export function observeSpecCheckRetry(input: {
  handle: RunDirHandle;
  record: SpecCheck | undefined;
  floor: SpecCheckFloorAuthority;
  authority: AgentRequestAuthority;
  attemptOne: AgentRequestAuthority;
  wave: number;
}): DomainResult<Extract<RetryAppendix, { kind: "spec-check-retry" }>, string> {
  const { handle, record, floor, authority, attemptOne, wave } = input;
  if (authority.program !== "wave-gate" || authority.role !== SPEC_CHECK_ROLE || authority.attempt !== 2) {
    return { ok: false, error: `request ${authority.requestId} is not a Wave spec-check retry` };
  }
  if (record === undefined || record.wave !== wave || record.verdict !== "EVIDENCE_CAPTURE_FAILED") {
    return { ok: false, error: `Wave ${wave} has no recorded spec-check rejection to name` };
  }
  if (record.cause !== "transcript") {
    return { ok: true, value: { kind: "spec-check-retry", reason: record.error } };
  }
  const bytes = handle.readTranscriptBytes(attemptOne);
  if (!bytes.ok) {
    return { ok: false, error:
      `Wave spec-check attempt-1 transcript, which the protected record names as the rejection's source, is unreadable: ${bytes.error.message}` };
  }
  const parsed = parseSpecCheckOutput(Buffer.from(bytes.value).toString("utf8"));
  const resolution = reconcileSpecCheck(parsed, wave, record.run_at, floor);
  if (resolution.kind !== "evidence-failed") {
    return { ok: false, error:
      `Wave spec-check attempt-1 transcript is accepted evidence, not the rejection the protected record (${record.run_at}) names, so attempt 2 must not be re-issued` };
  }
  if (resolution.specCheck.error !== record.error) {
    return { ok: false, error:
      `Wave spec-check attempt-1 transcript refuses for "${resolution.specCheck.error}" but the protected record says "${record.error}"; the retry cannot name both` };
  }
  return { ok: true, value: { kind: "spec-check-retry", reason: record.error } };
}

/**
 * The standalone reviewer retry appendix, from the record the discovering pass
 * itself wrote: the run journal's `standalone-result-rejected` event for the
 * rejected attempt 1.
 *
 * That event is appended before the drive commits the attempt-2 transition, so
 * it is present for every retry any engine version issued, and it carries the
 * exact diagnostic the discovering pass used — including the `problems.join`
 * the reviewer was told. Reading it back is therefore byte-exact across engine
 * revisions, which re-running the admission against the transcript is not.
 *
 * The checkpoint used to carry this text in a rejectionDiagnostic field, and
 * the codec's own header says no checkpoint field authenticates itself: the
 * copy is what could drift from the journal. That field is gone; this is the
 * one record the retry's words come from.
 *
 * A run whose journal predates the event may still carry the capture runtime's
 * tombstone for the attempt (`durableCaptureRejection`), which is the same
 * evidence Phase A judges a tombstoned slot by. With neither record there is no
 * fact to name, and the drive refuses instead of inventing a reason to retry.
 */
export async function observeStandaloneRetry(input: {
  handle: RunDirHandle;
  authority: AgentRequestAuthority;
  attemptOne: AgentRequestAuthority;
  protocolVersion: StandaloneRetryProtocolVersion;
}): Promise<DomainResult<Extract<RetryAppendix, { kind: "standalone-retry" }>, string>> {
  const { handle, authority, attemptOne, protocolVersion } = input;
  if (authority.program !== "standalone-review" || authority.attempt !== 2) {
    return { ok: false, error: `request ${authority.requestId} is not a standalone reviewer retry` };
  }
  const refusal = await standaloneRefusal(handle, attemptOne);
  if (!refusal.ok) return refusal;
  const earlier = await refusalsBeforeRestart(handle, authority);
  if (!earlier.ok) return earlier;
  return { ok: true, value: { kind: "standalone-retry", diagnostic: [refusal.value, ...earlier.value].join("\n\n"), protocolVersion } };
}

/** Why one standalone attempt was refused: its journal event, else the capture runtime's tombstone, else a refusal to name it. */
async function standaloneRefusal(handle: RunDirHandle, refused: AgentRequestAuthority): Promise<DomainResult<string, string>> {
  const journal = await durableJournalRejection(handle, STANDALONE_REJECTION_KIND, refused);
  if (journal.kind === "malformed") return { ok: false, error: journal.message };
  if (journal.kind === "recorded") return { ok: true, value: journal.diagnostic };
  const tombstone = await durableCaptureRejection(handle, refused);
  return tombstone !== null ? { ok: true, value: tombstone } : { ok: false, error:
    `standalone attempt-${refused.attempt} request ${refused.requestId} has no durable rejection record ` +
    "(no standalone-result-rejected journal event and no capture-rejection tombstone), " +
    "so the request after it cannot name the defect" };
}

/** Why each attempt before the restart of `request`'s slot was refused, first to last (ADR-0204); none for a slot never restarted. */
async function refusalsBeforeRestart(handle: RunDirHandle, request: AgentRequestAuthority): Promise<DomainResult<readonly string[], string>> {
  const issued = handle.readIssuedRequests();
  if (!issued.ok) return { ok: false, error: `the run's issued requests are unreadable: ${issued.error.message}` };
  const refused = issued.value
    .filter((earlier) => earlier.slotId !== request.slotId && isLaterAttempt(request, earlier))
    .sort(bySlotAttempt);
  const reasons: string[] = [];
  for (const [index, attempt] of refused.entries()) {
    const refusal = await standaloneRefusal(handle, attempt);
    if (!refusal.ok) return refusal;
    reasons.push(`Before the restart, attempt ${index + 1}: ${refusal.value}`);
  }
  return { ok: true, value: reasons };
}

/** The appendix of a restarted slot's first request: why every attempt before the restart was refused, with the findings each reported. */
export async function observeStandaloneRestart(handle: RunDirHandle, request: AgentRequestAuthority): Promise<DomainResult<RetryAppendix, string>> {
  const protocolVersion = registeredStandaloneProtocolVersion(handle);
  if (!protocolVersion.ok) return protocolVersion;
  const refusals = await refusalsBeforeRestart(handle, request);
  if (!refusals.ok) return refusals;
  return refusals.value.length === 0
    ? { ok: false, error: `the run issued no attempt before the restart of ${request.slotId}, so its first request cannot name what was refused` }
    : { ok: true, value: { kind: "standalone-restart", diagnostic: refusals.value.join("\n\n"), protocolVersion: protocolVersion.value } };
}

/**
 * The refutation verifier retry appendix, from the record the panel itself
 * wrote when it refused the attempt: the `refutation-result-rejected` journal
 * event, keyed by the retry it licenses.
 *
 * The panel's own rejection event is in memory only until the whole panel
 * completes, so a run that published a retry and then stopped had no durable
 * record of why — the re-issue path substituted a fixed notice ("its verdict
 * payload could not be parsed") for the panel's actual sentence. Each drive
 * appends this record BEFORE it publishes the retry (`appendRefutationRejection`),
 * so a retry that exists always has the rejection that licensed it, and reading
 * it back is byte-exact across engine revisions.
 */
export async function observeRefutationRetry(input: {
  handle: RunDirHandle;
  authority: AgentRequestAuthority;
}): Promise<DomainResult<Extract<RetryAppendix, { kind: "refutation-retry" }>, string>> {
  const { handle, authority } = input;
  if (authority.program !== "refutation-panel" || authority.attempt !== 2) {
    return { ok: false, error: `request ${authority.requestId} is not a refutation verifier retry` };
  }
  const record = await durableJournalRejection(handle, REFUTATION_REJECTION_KIND, authority);
  if (record.kind === "malformed") return { ok: false, error: record.message };
  if (record.kind === "recorded") {
    return { ok: true, value: { kind: "refutation-retry", diagnostic: record.diagnostic } };
  }
  return { ok: false, error:
    `refutation verifier retry ${authority.requestId} has no durable rejection record ` +
    `(no ${REFUTATION_REJECTION_KIND} journal event), so attempt 2 cannot name the defect` };
}

/**
 * One durable rejection record in the run journal, keyed by the request whose
 * attempt the pass refused. Absence is distinct from corruption: a legacy run
 * with no journal record may still carry a capture tombstone, while a record
 * that exists and cannot be read is a refusal — a readable-looking fallback
 * around a corrupt record would name a different defect than the pass recorded.
 */
type JournalRejection =
  | Readonly<{ kind: "recorded"; diagnostic: string }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "malformed"; message: string }>;

/** Whether one journal event is `kind`'s rejection record of `authority`'s
 *  attempt. The dedup key is that attempt's own request, so one attempt has at
 *  most one record. */
function isRejectionOf(event: unknown, kind: string, authority: AgentRequestAuthority): boolean {
  if (typeof event !== "object" || event === null || Array.isArray(event)) return false;
  const record = event as Record<string, unknown>;
  return record.kind === kind && record.requestId === authority.requestId &&
    record.slotId === authority.slotId && record.attempt === authority.attempt;
}

/** The one reading of a journal rejection record, shared by every program that
 *  records one (a second copy of this rule is how two arms start to disagree
 *  about what "exactly one record" means). */
async function durableJournalRejection(
  handle: RunDirHandle,
  kind: string,
  authority: AgentRequestAuthority,
): Promise<JournalRejection> {
  const [record, ...surplus] = (await handle.readEvents())
    .filter(({ event }) => isRejectionOf(event, kind, authority));
  if (record === undefined) return { kind: "absent" };
  if (surplus.length > 0) {
    return { kind: "malformed", message:
      `run journal holds ${surplus.length + 1} rejection records for request ${authority.requestId}; exactly one rejection is expected` };
  }
  // The record's shape was parsed by the journal; its domain payload is not
  // authenticated by it, so the diagnostic is read as untrusted data.
  const diagnostic = (record.event as Record<string, unknown>).diagnostic;
  return typeof diagnostic === "string" && diagnostic.trim() !== ""
    ? { kind: "recorded", diagnostic }
    : { kind: "malformed", message:
      `the run journal's rejection record for request ${authority.requestId} carries no diagnostic` };
}

const STANDALONE_REJECTION_KIND = "standalone-result-rejected" as const;

/** The journal event `appendRefutationRejection` writes for the retry a panel
 *  rejection licenses. */
const REFUTATION_REJECTION_KIND = "refutation-result-rejected" as const;

/**
 * What one issued request's retry appendix is, observed from the run alone —
 * the answer Pi's dispatch proof asks of every request it
 * dispatches:
 *
 *  - `observed`: the appendix the request carries — `none` for a request that
 *    licenses none (every attempt 1 except a restarted standalone reviewer's),
 *    otherwise the words its durable rejection record produces
 *    (`observeRunRetryAppendix`);
 *  - `frame-only`: the request's license is a `FrameOnlyRetryAppendixKind`,
 *    whose diagnostic is a decision under state a spawn boundary may not
 *    re-read, so only the licensed frame is knowable here, never the words.
 *
 * Absence of a durable record is a refusal, never a weaker answer.
 */
export type IssuedRetryAppendix =
  | Readonly<{ kind: "observed"; appendix: RetryAppendix }>
  | Readonly<{ kind: "frame-only"; license: FrameOnlyRetryAppendixKind }>;

const NO_APPENDIX: DomainResult<IssuedRetryAppendix, string> = { ok: true, value: { kind: "observed", appendix: { kind: "none" } } };

/** Observe `request`'s retry appendix (see `IssuedRetryAppendix`). `issued` is
 *  the run's issued requests, where a standalone retry finds its attempt 1. */
export async function observeIssuedRetryAppendix(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  issued: readonly AgentRequestAuthority[],
): Promise<DomainResult<IssuedRetryAppendix, string>> {
  const licensed = licensedAppendixKind(request);
  switch (licensed) {
    case null:
      return NO_APPENDIX;
    case "spec-check-retry":
    case "security-verifier-retry":
    case "panel-judge-retry":
      return { ok: true, value: { kind: "frame-only", license: licensed } };
    case "wave-reviewer-retry":
    case "refutation-retry":
    case "standalone-retry":
    case "standalone-restart": {
      const observed = await observeRunRetryAppendix(handle, request, licensed, issued);
      return observed.ok ? { ok: true, value: { kind: "observed", appendix: observed.value } } : observed;
    }
    default: {
      // A new appendix license is a compile error here, never a request whose
      // tail goes unobserved.
      const exhaustive: never = licensed;
      throw new Error(`unhandled retry appendix license ${String(exhaustive)}`);
    }
  }
}

/**
 * The words of one run-observed retry appendix (`RunObservedRetryAppendixKind`),
 * read from the request's durable rejection record: the one observation both
 * Pi's dispatch proof and the `LOOM_REVIEW_REQUEST` marker expansion make, so
 * the two boundaries cannot recompose a retry differently. `issued` is the
 * run's issued requests, where a standalone retry finds its attempt 1.
 */
export async function observeRunRetryAppendix(
  handle: RunDirHandle,
  request: AgentRequestAuthority,
  kind: RunObservedRetryAppendixKind,
  issued: readonly AgentRequestAuthority[],
): Promise<DomainResult<RetryAppendix, string>> {
  switch (kind) {
    case "wave-reviewer-retry":
      return observeWaveReviewerRetry(handle, request);
    case "refutation-retry":
      return observeRefutationRetry({ handle, authority: request });
    case "standalone-restart":
      return observeStandaloneRestart(handle, request);
    case "standalone-retry": {
      const attemptOne = issued.find((candidate) => candidate.slotId === request.slotId && candidate.attempt === 1);
      if (attemptOne === undefined) {
        return { ok: false, error: `standalone attempt-1 request ${request.slotId} is not among the run's issued requests` };
      }
      const protocolVersion = registeredStandaloneProtocolVersion(handle);
      if (!protocolVersion.ok) return protocolVersion;
      return observeStandaloneRetry({ handle, authority: request, attemptOne, protocolVersion: protocolVersion.value });
    }
    default: {
      const exhaustive: never = kind;
      throw new Error(`unhandled run-observed retry appendix ${String(exhaustive)}`);
    }
  }
}

/** The Reviewer Protocol version a standalone review was registered under: 1 when it carries no descriptor. */
export const standaloneProtocolVersion = ({ reviewerProtocol }: RegisteredStandaloneProgram): StandaloneRetryProtocolVersion =>
  reviewerProtocol?.version ?? 1;

/** The registered standalone program's protocol version, which selects the retry
 *  appendix a v1 lineage restates and a current one states fresh. */
function registeredStandaloneProtocolVersion(handle: RunDirHandle): DomainResult<StandaloneRetryProtocolVersion, string> {
  const stored = handle.readProgramRegistration(16_777_216);
  if (!stored.ok) return { ok: false, error: `the run's program registration is unreadable: ${stored.error.message}` };
  const parsed = parseRegisteredFacadeProgram(stored.value);
  if (parsed.kind === "invalid") return { ok: false, error: `the run's program registration is invalid: ${parsed.message}` };
  return parsed.kind === "registered" && parsed.program.kind === "standalone-review"
    ? { ok: true, value: standaloneProtocolVersion(parsed.program) }
    : { ok: false, error: "the run's registration is not a standalone-review program, so its retry appendix has no registered protocol version" };
}
