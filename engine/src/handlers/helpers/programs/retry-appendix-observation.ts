/**
 * Where a retry appendix's words come from: the durable record of the rejected
 * attempt 1, re-observed on every drive.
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
 * `admitStandaloneReviewerResult`, `refutationRejectionDiagnostic`) so the
 * render stays a pure function of facts.
 *
 * Pure-read volume: it reads the Run Directory and returns values. It never
 * writes, never spawns, and never throws for a missing record — absence is a
 * refusal, which is the only way a drive can report it without guessing.
 */
import type { AgentRequestAuthority, DomainResult } from "../../../core/orchestration-contract";
import type { RetryAppendix } from "../../../core/issued-request-task";
import type { ContextPacket } from "../../../core/context-packets";
import { parseWaveRetryDiagnosticSection } from "../../../core/reviewer-retry";
import { parseSpecCheckOutput, reconcileSpecCheck } from "../../../core/spec-check";
import type { SpecCheckFloorAuthority } from "../../../core/requirement-coverage";
import type { SpecCheck } from "../../../types";
import type { RunDirHandle } from "../../../orchestration/run-directory-handle";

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
