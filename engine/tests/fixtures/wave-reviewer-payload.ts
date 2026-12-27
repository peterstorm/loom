/**
 * Wave reviewer payload fixtures: the exact envelope the issued reviewer
 * descriptor admits (ADR-0084, ADR-0128, ADR-0182). A Wave Gate from v4
 * refuses `packetId` and `generation` (the engine binds both from the issued
 * subject); a v2 Wave Gate registered before v4 still requires them. From v5 a
 * payload keys `prior_findings` by Finding ID, so the body's array entries are
 * re-expressed as keys in the order given; from v6 every reference is a
 * citation, so the body's free-text ones are converted. The version is always read from
 * issued authority, never assumed, so a fixture cannot silently emit the
 * envelope of the other protocol.
 */
import type { ContextPacket } from "../../src/core/context-packets";
import type { EvidenceCitation, ReviewerProtocolDescriptor } from "../../src/core/reviewer-contract";
import { readWaveReviewContext } from "../../src/core/wave-review-authority";
import { assertNever } from "./assert-never";
import { citedFindings, citedVerdict, issuedVerdictPlace } from "./cited-review";

/** The reviewer-judged body every Wave envelope shares. */
export type WaveReviewerPayloadBody = Readonly<{
  prior_findings: readonly unknown[];
  findings: readonly unknown[];
}>;

/** The issued Review Packet identity a v2 payload must echo. */
export type WavePacketIdentity = Readonly<{ packetId: string; generation: number }>;

/**
 * What one Wave envelope is built from, per descriptor version: a v4 payload
 * carries no packet identity, so its input has none to pass; a v2 payload
 * echoes it, so its input cannot omit it. A v6 verdict cites a place
 * (ADR-0182), so its input names the one that holds for the issued request.
 */
export type WaveReviewerPayloadInput =
  | Readonly<{ version: 6; place: EvidenceCitation; body: WaveReviewerPayloadBody }>
  | Readonly<{ version: 5; body: WaveReviewerPayloadBody }>
  | Readonly<{ version: 4; body: WaveReviewerPayloadBody }>
  | Readonly<{ version: 2; identity: WavePacketIdentity; body: WaveReviewerPayloadBody }>;

/**
 * A body's array roster as the v5 keyed roster: each entry's `finding_id` keys
 * its verdict and reason. An entry with no string `finding_id` has no v5
 * spelling, and a repeated one would collapse to its last entry, so the
 * fixture refuses both rather than emit a payload other than the one asked
 * for. A repeated key is spelled as raw bytes by the test that needs it.
 */
export function keyedPriorFindings(entries: readonly unknown[]): Record<string, unknown> {
  const keyed = new Map<string, unknown>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || typeof (entry as { finding_id?: unknown }).finding_id !== "string") {
      throw new Error(`a v5 prior_findings entry needs a string finding_id: ${JSON.stringify(entry)}`);
    }
    const { finding_id, ...verdict } = entry as { finding_id: string };
    if (keyed.has(finding_id)) throw new Error(`a v5 prior_findings roster cannot key ${JSON.stringify(finding_id)} twice`);
    keyed.set(finding_id, verdict);
  }
  return Object.fromEntries(keyed);
}

type WaveEnvelopeVersion = WaveReviewerPayloadInput["version"];

/** How each Wave envelope spells the body's prior roster: an array before v5, keyed by Finding ID from it. */
const PRIOR_ROSTER_ENCODERS: Readonly<Record<WaveEnvelopeVersion, (entries: readonly unknown[]) => unknown>> = {
  2: (entries) => entries,
  4: (entries) => entries,
  5: keyedPriorFindings,
  6: keyedPriorFindings,
};

/**
 * The one Wave envelope builder: `schemaVersion`, the packet identity when one
 * is given, and the body with its roster spelled by the version's encoder.
 */
function waveEnvelope(version: WaveEnvelopeVersion, identity: WavePacketIdentity | null, body: WaveReviewerPayloadBody): string {
  return JSON.stringify({ schemaVersion: version, kind: "wave-review",
    ...(identity === null ? {} : { packetId: identity.packetId, generation: identity.generation }),
    prior_findings: PRIOR_ROSTER_ENCODERS[version](body.prior_findings), findings: body.findings });
}

/** `body` as a v6 reviewer writes it: citations for its free-text references, and `place` asked for only by a verdict. */
const citedBody = (body: WaveReviewerPayloadBody, place: () => EvidenceCitation): WaveReviewerPayloadBody => ({
  prior_findings: body.prior_findings.map((entry) => citedVerdict(entry, place())), findings: citedFindings(body.findings),
});

/** `input`'s body as its version writes it: a new version says here whether its references are citations. */
function writtenBody(input: WaveReviewerPayloadInput): WaveReviewerPayloadBody {
  switch (input.version) {
    case 6:
      return citedBody(input.body, () => input.place);
    case 5:
    case 4:
    case 2:
      return input.body;
    default:
      return assertNever(input);
  }
}

/** The exact Wave payload `input.version` admits. */
export const waveReviewerPayload = (input: WaveReviewerPayloadInput): string =>
  waveEnvelope(input.version, input.version === 2 ? input.identity : null, writtenBody(input));

/**
 * The exact Wave payload an issued descriptor admits, for a caller that holds
 * the issued packet's facts: its `identity` is read only when the descriptor is
 * v2, the one envelope that echoes it, and its `place` only when it is v6 and
 * `body` holds a verdict to cite it.
 */
export function issuedDescriptorWavePayload(
  descriptor: ReviewerProtocolDescriptor,
  issued: Readonly<{ identity: () => WavePacketIdentity; place: () => EvidenceCitation }>,
  body: WaveReviewerPayloadBody,
): string {
  switch (descriptor.version) {
    case 6:
      // A getter, so the place is still asked for only by a verdict.
      return waveReviewerPayload({ version: 6, get place() { return issued.place(); }, body });
    case 5:
      return waveReviewerPayload({ version: 5, body });
    case 4:
      return waveReviewerPayload({ version: 4, body });
    case 2:
      return waveReviewerPayload({ version: 2, identity: issued.identity(), body });
    default:
      return assertNever(descriptor);
  }
}

/**
 * A later envelope that still copies the issued packet identity: the shape
 * those Wave Gates refuse (ADR-0084, ADR-0128), and the one a v2 reviewer
 * would emit with the later `schemaVersion`. The copied identity is its only defect.
 */
export const waveReviewerPayloadWithIdentity = (
  input: Exclude<WaveReviewerPayloadInput, { version: 2 }>, identity: WavePacketIdentity,
): string => waveEnvelope(input.version, identity, writtenBody(input));

/** The issued Review Packet identity of a Task review packet. */
export function issuedWavePacketIdentity(packet: ContextPacket): WavePacketIdentity {
  const context = readWaveReviewContext([packet], packet.digest);
  if (context.kind !== "loaded" || context.value.taskRun === null) throw new Error("expected an issued Wave Task review context");
  return { packetId: context.value.taskRun.packetId, generation: context.value.taskRun.generation };
}

/** The exact payload the issued packet's own descriptor admits, for `body`; an archived v1 packet issues none. */
export function issuedWaveReviewerPayload(packet: ContextPacket, body: WaveReviewerPayloadBody): string {
  if (packet.schemaVersion !== 2) throw new Error("an archived v1 Wave packet issues no JSON reviewer payload");
  return issuedDescriptorWavePayload(packet.reviewerProtocol,
    { identity: () => issuedWavePacketIdentity(packet), place: () => issuedVerdictPlace(packet) }, body);
}
