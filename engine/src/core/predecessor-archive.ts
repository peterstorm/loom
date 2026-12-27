/**
 * The retained predecessor-archive record: the one owner of its shape.
 *
 * A standalone successor packet retains each issued predecessor Context Packet
 * as a `predecessor-context:<role>[:restart-<n>][:attempt-2]` section whose bytes are one
 * JSON record in exactly one of two encodings:
 *
 * - `published-packet-reference` — current issuance: the exact predecessor
 *   packet FILE is named by absolute path, length, SHA-256 and decode purpose;
 *   the original file stays mandatory.
 * - `gzip-base64` — earlier issuance: the exact packet bytes travel inline,
 *   gzip-compressed and canonically base64-encoded. Never written anew; an
 *   originally issued gzip record stays bounded-readable.
 *
 * The writer (successor source authentication) and the reader
 * (`scripts/read-context-packet.ts --archive`) both cross this seam: the record
 * is parsed into the ADT below, expanded under an explicit bound and checked
 * against its own length and digest here — never re-decoded inline elsewhere.
 * The reader's whole archive path is `projectArchivedPredecessor`, so the
 * predecessor trust rules (what the packet retains is data, decode purpose is
 * explicit) live here too; the published-packet file read is its one injected
 * port — bytes and a blob lookup only, so the record is derived here from the
 * verified bytes — and the script only reads the outer
 * packet and prints.
 * Pure: no filesystem access. Bounds are the caller's policy and are passed in.
 */
import { gunzipSync } from "node:zlib";
import { match } from "ts-pattern";
import { decodeContextPacket, isContextPacketPurpose, type ContextPacketPurpose, type DecodedContextPacket } from "./context-packet-decoder";
import { contextPacketPage, namedContextPacket, type ContextProjectionInput } from "./context-packet-projection";
import { withStoredSectionBytes, type SectionBlobLookup } from "./context-packets";
import { refuseRead, type ContextRead } from "./context-read-refusal";
import { sha256Bytes } from "./digest";
import { parseArtifactDigest, type ArtifactDigest, type DomainResult } from "./orchestration-contract";
import { hasExactPlainKeys, isRecord } from "./plain-record";
import { safeIoCause } from "./safe-io-cause";

export type PublishedPacketReference = Readonly<{
  encoding: "published-packet-reference";
  byteLength: number;
  digest: ArtifactDigest;
  /** Absolute path of the predecessor's exact packet file. */
  path: string;
  purpose: ContextPacketPurpose;
}>;

export type GzipPredecessorArchive = Readonly<{
  encoding: "gzip-base64";
  byteLength: number;
  digest: ArtifactDigest;
  /** The canonically base64-decoded gzip stream. */
  compressed: Uint8Array;
}>;

export type PredecessorArchiveRecord = PublishedPacketReference | GzipPredecessorArchive;

/** Caller-owned ceilings: `expandedBytes` bounds `byteLength`, `encodedBytes` bounds `contentBase64`. */
export type PredecessorArchiveBounds = Readonly<{ expandedBytes: number; encodedBytes: number }>;

/**
 * Why a retained record is refused. `cause` carries a decoder's own thrown
 * error when one exists, so a shell that surfaces only the error class keeps
 * reporting the decoder's class rather than a generic one.
 */
export type PredecessorArchiveRefusal = Readonly<
  | { kind: "malformed-record"; message: string }
  | { kind: "unsupported-encoding"; message: string }
  | { kind: "invalid-reference"; message: string }
  | { kind: "invalid-gzip-record"; message: string }
  | { kind: "noncanonical-base64"; message: string }
  | { kind: "expansion-failed"; message: string; cause: unknown }
  | { kind: "bytes-differ"; message: string }
>;

type Refused<T> = DomainResult<T, PredecessorArchiveRefusal>;
const refuse = <T>(kind: Exclude<PredecessorArchiveRefusal["kind"], "expansion-failed">, message: string): Refused<T> =>
  ({ ok: false, error: { kind, message } });

// Record admission is the shared kernel's: `isRecord` asks only the shape
// question, and each encoding's exact key set is the STRICT predicate
// `hasExactPlainKeys` (own string keys only, symbol keys refused, a null or
// Object.prototype prototype required) — never the lax `hasExactKeys`. The
// refusal kinds here are fixed, so no kernel diagnostics are surfaced.
const boundedLength = (raw: unknown, maximum: number): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= maximum;

/** Parse one decoded retained record into the ADT; exact keys per encoding, every field typed. */
export function parsePredecessorArchiveRecord(raw: unknown, bounds: PredecessorArchiveBounds): Refused<PredecessorArchiveRecord> {
  if (!isRecord(raw)) return refuse("malformed-record", "retained predecessor archive is not a JSON object");
  const digest = parseArtifactDigest(raw["digest"]);
  if (raw["encoding"] === "published-packet-reference") {
    const path = raw["path"], purpose = raw["purpose"];
    if (!hasExactPlainKeys(raw, ["encoding", "byteLength", "digest", "path", "purpose"]) ||
        !boundedLength(raw["byteLength"], bounds.expandedBytes) || !digest.ok ||
        typeof path !== "string" || !path.startsWith("/") ||
        !isContextPacketPurpose(purpose)) {
      return refuse("invalid-reference", "invalid explicit predecessor reference");
    }
    return { ok: true, value: Object.freeze({ encoding: "published-packet-reference", byteLength: raw["byteLength"],
      digest: digest.value, path, purpose }) };
  }
  if (raw["encoding"] === "gzip-base64") {
    const content = raw["contentBase64"];
    if (!hasExactPlainKeys(raw, ["encoding", "contentBase64", "byteLength", "digest"]) ||
        !boundedLength(raw["byteLength"], bounds.expandedBytes) || !digest.ok ||
        typeof content !== "string" || content.length > bounds.encodedBytes) {
      return refuse("invalid-gzip-record", "archive exceeds bounded expansion or compressed bound");
    }
    const compressed = Buffer.from(content, "base64");
    if (compressed.toString("base64") !== content) return refuse("noncanonical-base64", "invalid archive encoding");
    return { ok: true, value: Object.freeze({ encoding: "gzip-base64", byteLength: raw["byteLength"],
      digest: digest.value, compressed: new Uint8Array(compressed) }) };
  }
  return refuse("unsupported-encoding", "unsupported predecessor encoding");
}

/** Inflate an inline archive, refusing any output beyond its declared length. */
export function expandGzipPredecessorArchive(record: GzipPredecessorArchive): Refused<Buffer> {
  try {
    return { ok: true, value: gunzipSync(record.compressed, { maxOutputLength: record.byteLength }) };
  } catch (cause) {
    return { ok: false, error: { kind: "expansion-failed", message: "archive does not expand within its declared length", cause } };
  }
}

/** Exact retained bytes: the record's length and SHA-256 must both match. */
export function verifyPredecessorArchiveBytes(record: PredecessorArchiveRecord, bytes: Uint8Array): Refused<Uint8Array> {
  return bytes.byteLength === record.byteLength && sha256Bytes(bytes) === record.digest
    ? { ok: true, value: bytes }
    : refuse("bytes-differ", "archive bytes differ");
}

/** The reference a fresh successor issues for one exact published predecessor packet file. */
export function publishedPacketReference(packetBytes: Uint8Array, path: string,
  purpose: ContextPacketPurpose): PublishedPacketReference {
  // The one mint: SHA-256 hex over exact bytes is an artifact digest by construction.
  return Object.freeze({ encoding: "published-packet-reference", byteLength: packetBytes.byteLength,
    digest: sha256Bytes(packetBytes) as ArtifactDigest, path, purpose });
}

/** Wire bytes of a reference record. Key order is part of the issued packet bytes. */
export function serializePublishedPacketReference(reference: PublishedPacketReference): string {
  const { encoding, byteLength, digest, path, purpose } = reference;
  return JSON.stringify({ encoding, byteLength, digest, path, purpose });
}

/**
 * Writer-side resume check: a frozen retained record must still describe the
 * independently authenticated packet bytes. A reference must name exactly the
 * same file identity and purpose; an inline gzip record must expand to exactly
 * those bytes. Each refusal message is the one successor authentication reports.
 */
export function admitFrozenPredecessorArchive(frozen: unknown, packetBytes: Uint8Array,
  expected: PublishedPacketReference, encodedBytes: number): DomainResult<PredecessorArchiveRecord, string> {
  const referenceDiffers = "predecessor reference differs from independently authenticated exact packet";
  const identityDiffers = "predecessor archive identity differs from authenticated bytes";
  const notRetained = "predecessor archive does not retain exact authenticated Context Packet bytes";
  const parsed = parsePredecessorArchiveRecord(frozen, { expandedBytes: packetBytes.byteLength, encodedBytes });
  if (!parsed.ok) {
    return { ok: false, error: match(parsed.error.kind)
      .with("malformed-record", () => "invalid frozen predecessor archive")
      .with("invalid-reference", () => referenceDiffers)
      .with("noncanonical-base64", "expansion-failed", "bytes-differ", () => notRetained)
      .with("unsupported-encoding", "invalid-gzip-record", () => identityDiffers)
      .exhaustive() };
  }
  const record = parsed.value;
  if (record.encoding === "published-packet-reference") {
    return record.byteLength === expected.byteLength && record.digest === expected.digest &&
      record.path === expected.path && record.purpose === expected.purpose
      ? { ok: true, value: record } : { ok: false, error: referenceDiffers };
  }
  if (record.byteLength !== expected.byteLength || record.digest !== expected.digest) return { ok: false, error: identityDiffers };
  const expanded = expandGzipPredecessorArchive(record);
  return expanded.ok && Buffer.compare(expanded.value, packetBytes) === 0
    ? { ok: true, value: record } : { ok: false, error: notRetained };
}

/** One explicit archive read: an exact retained label plus its decode purpose. */
export type PredecessorArchiveRead = Readonly<{ label: string; purpose: ContextPacketPurpose }>;

/**
 * One published predecessor packet as the port reads it: the exact packet FILE
 * bytes and the predecessor run's section-blob lookup — BYTES only, never a
 * decoded record. The record the predecessor projection reads is derived here
 * from the very bytes verified against the reference, so the port cannot hand
 * over a record that disagrees with them; a blob it serves under the wrong
 * digest is refused by the packet parser's per-section re-hash. A lookup
 * answers `null` for an absent blob and refuses an unreadable one.
 */
export type PublishedPacketFile = Readonly<{
  fileBytes: Uint8Array;
  readSectionBlob: SectionBlobLookup;
}>;

/**
 * The archive projection's single port: the exact predecessor packet FILE a
 * reference names, its file bound at the reference's own `byteLength`. The
 * production adapter is `openStoredContextPacketFile`; tests pass a plain
 * in-memory lookup.
 */
export type ResolvePublishedPacket = (reference: PublishedPacketReference) => DomainResult<PublishedPacketFile, string>;

/** A retained archive that cannot be used: the packet's fault, never the command's. */
const archiveRefused = (message: string) => refuseRead("packet", message);
/** The same for a decoder's own throw (fatal UTF-8, JSON, gunzip), of which only the error class is named. */
const decoderFailed = (message: string, cause: unknown) => archiveRefused(`${message} (${safeIoCause(cause)})`);
const fromRecordRefusal = (refusal: PredecessorArchiveRefusal) => refusal.kind === "expansion-failed"
  ? decoderFailed(refusal.message, refusal.cause) : archiveRefused(refusal.message);

/** An agent that named the other decoder corrects its own `--archive-purpose`. */
const otherArchivePurpose = (needed: ContextPacketPurpose) =>
  refuseRead("selection", `this predecessor is read with --archive-purpose ${needed}`);

/** Exact bytes as fatal UTF-8 JSON. */
function decodeJsonBytes(bytes: Uint8Array, subject: string): ContextRead<unknown> {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown };
  } catch (cause) {
    return decoderFailed(`${subject} is not UTF-8 JSON`, cause);
  }
}

/**
 * One retained encoding's expanded bytes, still unverified: a reference's
 * exact packet file with its run's blob lookup, or an inline archive's
 * inflated bytes. Neither carries a decoded record — that is derived only
 * from bytes `verifyPredecessorArchiveBytes` accepted.
 */
type ExpandedPredecessor =
  | Readonly<{ encoding: "published-packet-reference"; bytes: Uint8Array; readSectionBlob: PublishedPacketFile["readSectionBlob"] }>
  | Readonly<{ encoding: "gzip-base64"; bytes: Uint8Array }>;

function expandRetainedEncoding(retained: PredecessorArchiveRecord, purpose: ContextPacketPurpose,
  resolveReference: ResolvePublishedPacket): ContextRead<ExpandedPredecessor> {
  if (retained.encoding === "published-packet-reference") {
    // Decode purpose is explicit on both sides and must agree, never guessed.
    if (retained.purpose !== purpose) return otherArchivePurpose(retained.purpose);
    // The reference pins the predecessor's packet FILE bytes; its sections
    // resolve from the predecessor run's own blob store.
    const predecessor = resolveReference(retained);
    if (!predecessor.ok) return archiveRefused(predecessor.error);
    return { ok: true, value: Object.freeze({ encoding: "published-packet-reference",
      bytes: predecessor.value.fileBytes, readSectionBlob: predecessor.value.readSectionBlob }) };
  }
  const expanded = expandGzipPredecessorArchive(retained);
  return expanded.ok ? { ok: true, value: Object.freeze({ encoding: "gzip-base64", bytes: expanded.value }) } : fromRecordRefusal(expanded.error);
}

/**
 * The predecessor packet record carried by VERIFIED bytes: decoded from those
 * bytes alone, a reference's stored sections then restored through its run's
 * blob lookup (each restored section is re-hashed by the packet parser). An
 * inline archive's bytes are decoded as they are, exactly as issued.
 */
function predecessorRecord(expanded: ExpandedPredecessor, verified: Uint8Array): ContextRead<unknown> {
  if (expanded.encoding === "gzip-base64") return decodeJsonBytes(verified, "expanded predecessor archive");
  const decoded = decodeJsonBytes(verified, "published predecessor packet");
  if (!decoded.ok) return decoded;
  // The restore seam carries the lookup's own refusal: an unreadable blob is
  // refused with the lookup's message, an absent one with the restore's.
  const restored = withStoredSectionBytes(decoded.value, expanded.readSectionBlob);
  return restored.ok ? { ok: true, value: restored.value } : archiveRefused(restored.error.message);
}

/** The retained predecessor packet, as the decoder of the selected purpose reads its record. */
function decodedPredecessor(record: unknown, encoding: PredecessorArchiveRecord["encoding"],
  purpose: ContextPacketPurpose): ContextRead<DecodedContextPacket> {
  const decoded = decodeContextPacket(record, purpose);
  if (decoded.ok) return decoded;
  if (decoded.error.kind === "damaged") return archiveRefused(decoded.error.message);
  // A reference names its purpose, and the agent named the same one: then the reference is wrong, not the agent.
  return encoding === "gzip-base64" ? otherArchivePurpose(decoded.error.needed)
    : archiveRefused(`the retained reference says ${purpose}, but its packet is read only with ${decoded.error.needed}`);
}

/**
 * Project one retained predecessor Context Packet out of a standalone
 * successor packet — the reader's `--archive` path, whole.
 *
 * The outer packet is first proven to be the one the command names, and must be
 * a successor packet; the selected label must be a `predecessor-context:`
 * section of it. The retained record is parsed, expanded through its one
 * encoding (a reference through `resolveReference`, an inline gzip record under
 * its declared length), and its bytes verified against the record's own length
 * and digest. The predecessor record is then DERIVED from those verified bytes
 * (a reference's stored sections restored through its blob lookup), never taken
 * from the port, and decoded as the selected purpose says. The record's digest
 * proves which packet it is; what that packet says of itself is DATA inside the
 * independently selected outer section, never authority for issuance or
 * capture. Refusal order is fixed: the outer packet's own refusal, no successor,
 * label, record decode, record shape, expansion, byte identity, predecessor
 * record decode and section restore, predecessor decode, page.
 */
export function projectArchivedPredecessor(outer: unknown, input: ContextProjectionInput,
  selected: PredecessorArchiveRead,
  archive: Readonly<{ bounds: PredecessorArchiveBounds; resolveReference: ResolvePublishedPacket }>): ContextRead<unknown> {
  const packet = namedContextPacket(outer, input);
  if (!packet.ok) return packet;
  if (packet.value.schemaVersion !== 3) return refuseRead("selection", "only a successor packet retains predecessors, and this packet is not one");
  const section = packet.value.variableContext.find((row) => row.label === selected.label && row.label.startsWith("predecessor-context:"));
  if (section === undefined) return refuseRead("selection", `the packet retains no predecessor ${selected.label}`);
  const decoded = decodeJsonBytes(Uint8Array.from(section.bytes), "retained predecessor archive");
  if (!decoded.ok) return decoded;
  const retained = parsePredecessorArchiveRecord(decoded.value, archive.bounds);
  if (!retained.ok) return fromRecordRefusal(retained.error);
  const expansion = expandRetainedEncoding(retained.value, selected.purpose, archive.resolveReference);
  if (!expansion.ok) return expansion;
  const verified = verifyPredecessorArchiveBytes(retained.value, expansion.value.bytes);
  if (!verified.ok) return fromRecordRefusal(verified.error);
  const prior = predecessorRecord(expansion.value, verified.value);
  if (!prior.ok) return prior;
  const predecessor = decodedPredecessor(prior.value, retained.value.encoding, selected.purpose);
  return predecessor.ok ? contextPacketPage(predecessor.value, input.selection) : predecessor;
}
