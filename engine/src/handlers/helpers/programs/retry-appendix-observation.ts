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
