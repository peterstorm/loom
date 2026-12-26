/**
 * Which decoder reads a stored Context Packet. The purpose is explicit wherever
 * a packet is named, by the command of a reader or by a retained reference, and
 * is never guessed from the bytes.
 */
import {
  parseContextPacket, parseStandaloneReviewerContextPacketV3,
  type ContextPacket, type ContextPacketError, type StandaloneReviewerContextPacketV3,
} from "./context-packets";
import { boundDiagnosticMessage, type DomainResult } from "./orchestration-contract";

const PURPOSES = ["v1-v2", "standalone-successor"] as const;
export type ContextPacketPurpose = (typeof PURPOSES)[number];
export const isContextPacketPurpose = (raw: unknown): raw is ContextPacketPurpose => PURPOSES.some((purpose) => purpose === raw);

/** A Context Packet as one of the decoders reads it. */
export type DecodedContextPacket = ContextPacket | StandaloneReviewerContextPacketV3;

const DECODERS: Readonly<Record<ContextPacketPurpose, (raw: unknown) => DomainResult<DecodedContextPacket, ContextPacketError>>> = Object.freeze({
  "v1-v2": parseContextPacket,
  "standalone-successor": parseStandaloneReviewerContextPacketV3,
});

/** Why a decoder did not read a packet: the packet is sound but another decoder's, or none reads it. */
export type UndecodedPacket =
  | Readonly<{ kind: "other-purpose"; needed: ContextPacketPurpose }>
  | Readonly<{ kind: "damaged"; message: string }>;

/** The parser's field-level diagnostic, bounded: a hostile packet can embed keys of any size in its field and message. */
const integrityFailure = (error: ContextPacketError): string =>
  `packet integrity or supported contract check failed (${boundDiagnosticMessage(error.field)}: ${boundDiagnosticMessage(error.message)})`;

/** The packet as the decoder of `purpose` reads it. What the caller named wrongly, if anything, is the caller's to say. */
export function decodeContextPacket(raw: unknown, purpose: ContextPacketPurpose): DomainResult<DecodedContextPacket, UndecodedPacket> {
  const parsed = DECODERS[purpose](raw);
  if (parsed.ok) return parsed;
  const needed = PURPOSES.find((other) => other !== purpose && DECODERS[other](raw).ok);
  return { ok: false, error: needed === undefined
    ? Object.freeze({ kind: "damaged", message: integrityFailure(parsed.error) })
    : Object.freeze({ kind: "other-purpose", needed }) };
}
