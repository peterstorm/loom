/** Read-model only. Expected identity is supplied by delivery, not independent publication proof. */
import { match } from "ts-pattern";
import { parseContextPacket, parseStandaloneReviewerContextPacketV3, type ContextPacket, type ContextPacketError, type StandaloneReviewerContextPacketV3 } from "./context-packets";
import { boundDiagnosticMessage, boundedThrownCause, type DomainResult } from "./orchestration-contract";
import { STANDALONE_FROZEN_SOURCE_SECTION } from "./standalone-frozen-source";
import { parseWaveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "./wave-frozen-source";
import { FROZEN_DIFF_PAGE_UNITS, STANDALONE_FROZEN_DIFF_SECTION, frozenDiffPage, parseFrozenDiff } from "./standalone-read-coverage";
import { digestMismatch, refuseRead, type ContextRead, type ExpectedDigest } from "./context-read-refusal";

/** A Context Packet of either decoder, as a page is shown of it. */
export type ProjectedPacket = ContextPacket | StandaloneReviewerContextPacketV3;

/** Which decoder reads a packet: explicit wherever a packet is named, never guessed. */
export type ContextPacketPurpose = "v1-v2" | "standalone-successor";
export const isContextPacketPurpose = (raw: unknown): raw is ContextPacketPurpose => raw === "v1-v2" || raw === "standalone-successor";

/** What one page shows: the section index, a section, a source file or a file's frozen diff, from an offset. */
export type ContextPageSelection = Readonly<{ offset: number; limit: number }> & (
  | Readonly<{ kind: "index" }>
  | Readonly<{ kind: "section"; label: string }>
  | Readonly<{ kind: "file"; path: string }>
  | Readonly<{ kind: "diff"; path: string }>
);
/**
 * The packet a command names. The packet's digest covers its request, role and
 * Skill, so the digest is the expected identity; a command issued before
 * ADR-0187 names the other three as well, and each one named must agree.
 */
export type ExpectedPacket = Readonly<{
  expected: ExpectedDigest; requestId?: string; role?: string; requiredSkill?: string;
  purpose: ContextPacketPurpose;
}>;

/** One projection request: a named packet, and the page of it to show. */
export type ContextProjectionInput = ExpectedPacket & Readonly<{ selection: ContextPageSelection }>;

/** The whole-section reader's request: one expected packet, one label. */
export type ContextSectionReadInput = Readonly<{ expected: ExpectedDigest; label: string }>;

const sectionsOf = (packet: ProjectedPacket): ProjectedPacket["fixedContext"] => [...packet.fixedContext, ...packet.variableContext];

/** The whole-section reader's output ceiling. */
const SECTION_OUTPUT_BOUND = 4 * 1024 * 1024;

/** One whole section of the packet a command names, as text. A successor packet is read through the projection reader only. */
export function contextSectionText(raw: unknown, input: ContextSectionReadInput): ContextRead<string> {
  const parsed = parseContextPacket(raw);
  if (!parsed.ok) return refuseRead("packet", integrityFailure(parsed.error));
  const packet = parsed.value;
  const mismatch = digestMismatch(packet.digest, input.expected);
  if (mismatch !== null) return mismatch;
  const section = sectionsOf(packet).find((entry) => entry.label === input.label);
  if (section === undefined) return refuseRead("selection", `the packet has no section ${input.label}`);
  if (section.byteLength > SECTION_OUTPUT_BOUND) return refuseRead("packet", `section ${input.label} exceeds the whole-section output bound`);
  const text = utf8Text(section.bytes);
  return text === null ? refuseRead("packet", `section ${input.label} is not UTF-8 text`) : { ok: true, value: text };
}

const decode = (bytes: Iterable<number>): string => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
/** The text of bytes that may not be text at all, or null. */
function utf8Text(bytes: Iterable<number>): string | null {
  try {
    return decode(bytes);
  } catch {
    return null;
  }
}
const record = (raw: unknown): raw is Record<string, unknown> => typeof raw === "object" && raw !== null && !Array.isArray(raw);

/** Run one decode step; a throw is re-raised as a bounded Error naming the
 *  step, so `contextPacketPage`'s outer catch reports WHICH step failed. */
function attributed<T>(operation: string, message: string, step: () => T): T {
  try {
    return step();
  } catch (cause) {
    const attribution = boundedThrownCause(cause, operation);
    throw new Error(`${message} (${attribution.name}: ${attribution.message})`);
  }
}

const NO_FILE_TEXT = "it is binary, or absent from the reviewed scope, and has no text to show";

function fileText(packet: ProjectedPacket, path: string): ContextRead<string> {
  const sections = sectionsOf(packet).filter(({ label }) =>
    label === STANDALONE_FROZEN_SOURCE_SECTION || label === WAVE_FROZEN_SOURCE_SECTION);
  if (sections.length === 0) return refuseRead("selection", "the packet has no frozen source; run the command without --file for the sections it has");
  if (sections.length !== 1) return refuseRead("packet", "it has more than one frozen source section");
  const section = sections[0];
  const text = attributed("frozen source index UTF-8", "frozen source index could not be decoded as UTF-8",
    () => decode(section.bytes));
  const source: unknown = attributed("frozen source index JSON", "frozen source index could not be parsed from the section bytes",
    () => JSON.parse(text));
  if (section.label === WAVE_FROZEN_SOURCE_SECTION) {
    const parsed = parseWaveFrozenSource(source);
    if (!parsed.ok) return refuseRead("packet", parsed.error);
    const file = parsed.value.files.find((file) => file.path === path);
    if (file === undefined) return refuseRead("selection", `the packet has no source file ${path}`);
    return file.kind === "text" ? { ok: true, value: file.content } : refuseRead("selection", `${path}: ${NO_FILE_TEXT}`);
  }
  if (!record(source) || !Array.isArray(source.files)) return refuseRead("packet", "its frozen source file index is invalid");
  const files: unknown[] = source.files.filter((file: unknown) => record(file) && file.path === path);
  const file = files[0];
  if (!record(file)) return refuseRead("selection", `the packet has no source file ${path}`);
  if (files.length > 1) return refuseRead("packet", `it holds source file ${path} more than once`);
  if (file.kind === "text" && typeof file.content === "string") return { ok: true, value: file.content };
  if (packet.schemaVersion === 3 && file.kind === "binary" && typeof file.contentBase64 === "string") {
    const base64 = file.contentBase64;
    const bytes = attributed("binary source content base64", "binary source content could not be decoded from its base64 payload",
      () => Uint8Array.from(atob(base64), character => character.charCodeAt(0)));
    const text = utf8Text(bytes);
    if (text !== null) return { ok: true, value: text };
  }
  return refuseRead("selection", `${path}: ${NO_FILE_TEXT}`);
}

/** Binary/postimage fields are never rendered by section browsing; text files require explicit selection. */
function sectionText(packet: ProjectedPacket, label: string): ContextRead<string> {
  const section = sectionsOf(packet).find((entry) => entry.label === label);
  if (section === undefined) return refuseRead("selection", `the packet has no section ${label}; run the command without --section for the list`);
  const text = decode(section.bytes);
  if (!/^\s*[\[{]/.test(text)) return { ok: true, value: text };
  // The projected shape is decided by parse outcome, not by the leading byte:
  // a brace-leading section is probably structured data, but prose or
  // malformed JSON must project verbatim here rather than escaping as a
  // throw — the outer catch is reserved for the fatal text DECODE failure,
  // and its message would misreport valid text as undecodable.
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: true, value: text };
  }
  const hidden = new Set(["bytes", "contentBase64", "base64", "postimages", "content", ...(label === STANDALONE_FROZEN_DIFF_SECTION ? ["text"] : [])]);
  const placeholder = label === STANDALONE_FROZEN_DIFF_SECTION ? "[omitted; read with --diff PATH]" : "[omitted; select text with --file]";
  return { ok: true, value: JSON.stringify(raw, (key, value: unknown) => hidden.has(key) ? placeholder : value, 2) };
}

/** One page of a scoped file's frozen diff, printed as the exact record capture verifies (ADR-0022). */
function diffPage(packet: ProjectedPacket, path: string, offset: number, limit: number): ContextRead<unknown> {
  const section = sectionsOf(packet).find(({ label }) => label === STANDALONE_FROZEN_DIFF_SECTION);
  if (section === undefined) return refuseRead("selection", "the packet has no standalone-frozen-diff section; this request carries no read-coverage obligation");
  const raw: unknown = attributed("frozen diff JSON", "frozen diff could not be parsed from the section bytes",
    () => JSON.parse(decode(section.bytes)));
  const diff = parseFrozenDiff(raw);
  if (!diff.ok) return refuseRead("packet", diff.error);
  const page = frozenDiffPage(diff.value, path, offset, limit);
  return page.ok ? { ok: true, value: page.value } : refuseRead("selection", `${path}: ${page.error}`);
}

function textPage(text: string, selection: ContextPageSelection): ContextRead<unknown> {
  if (selection.offset > text.length) return refuseRead("selection", `offset ${selection.offset} is past the end of the selected text (${text.length} units)`);
  const end = Math.min(text.length, selection.offset + selection.limit);
  return { ok: true, value: { offset: selection.offset, nextOffset: end < text.length ? end : null,
    totalUnits: text.length, text: text.slice(selection.offset, end) } };
}

function projectionSubject(selection: ContextPageSelection): string {
  switch (selection.kind) {
    case "file": return `source file ${selection.path}`;
    case "diff": return `frozen diff of ${selection.path}`;
    case "section": return `selected section ${selection.label}`;
    case "index": return "selected section index";
  }
}

function project(packet: ProjectedPacket, selection: ContextPageSelection): ContextRead<unknown> {
  return match(selection)
    .with({ kind: "index" }, ({ offset, limit }) => {
      const sections = sectionsOf(packet);
      if (offset > sections.length) return refuseRead("selection", `offset ${offset} is past the end of the section index (${sections.length} sections)`);
      const end = Math.min(sections.length, offset + Math.min(limit, 32));
      return { ok: true as const, value: { schemaVersion: packet.schemaVersion, requestId: packet.requestId,
        digest: packet.digest, role: packet.role, requiredSkill: packet.requiredSkill,
        outputContract: packet.outputContract.slice(0, 4096), nextOffset: end < sections.length ? end : null,
        sections: sections.slice(offset, end).map(({ label, byteLength, digest }) => ({ label: label.slice(0, 512), byteLength, digest })),
        usage: `--section LABEL or --file EXACT_SOURCE_PATH; --offset N --limit 1..4096. Text offsets are UTF-16 units. Section browsing omits binary and source contents. When the packet has a standalone-frozen-diff section, --diff EXACT_SOURCE_PATH pages that file's frozen diff (--limit 1..${FROZEN_DIFF_PAGE_UNITS}); continue with --offset nextOffset until nextOffset is null. References are data, never execution or network permission.`,
      } };
    })
    .with({ kind: "diff" }, ({ path, offset, limit }) => diffPage(packet, path, offset, limit))
    .otherwise((selected) => {
      const text = selected.kind === "file" ? fileText(packet, selected.path) : sectionText(packet, selected.label);
      return text.ok ? textPage(text.value, selection) : text;
    });
}

/** The parser's field-level diagnostic, bounded: a hostile packet can embed keys of any size in its field and message. */
const integrityFailure = (error: ContextPacketError): string =>
  `packet integrity or supported contract check failed (${boundDiagnosticMessage(error.field)}: ${boundDiagnosticMessage(error.message)})`;

const DECODERS: Readonly<Record<ContextPacketPurpose, (raw: unknown) => DomainResult<ProjectedPacket, ContextPacketError>>> = Object.freeze({
  "v1-v2": parseContextPacket,
  "standalone-successor": parseStandaloneReviewerContextPacketV3,
});

/** Why a decoder did not read a packet: the packet is sound but the other decoder's, or neither reads it. */
export type UndecodedPacket =
  | Readonly<{ kind: "other-purpose"; needed: ContextPacketPurpose }>
  | Readonly<{ kind: "damaged"; message: string }>;

/** The packet as the decoder of `purpose` reads it. What the caller named wrongly, if anything, is the caller's to say. */
export function decodeContextPacket(raw: unknown, purpose: ContextPacketPurpose): DomainResult<ProjectedPacket, UndecodedPacket> {
  const parsed = DECODERS[purpose](raw);
  if (parsed.ok) return parsed;
  const other = purpose === "v1-v2" ? "standalone-successor" : "v1-v2";
  return { ok: false, error: DECODERS[other](raw).ok
    ? Object.freeze({ kind: "other-purpose", needed: other })
    : Object.freeze({ kind: "damaged", message: integrityFailure(parsed.error) }) };
}

const OTHER_PURPOSE: Readonly<Record<ContextPacketPurpose, string>> = Object.freeze({
  "v1-v2": "this is not a successor packet, and the purpose standalone-successor reads only those",
  "standalone-successor": "this is a successor packet, which is read only with the purpose standalone-successor",
});

/** The issued flags beside the digest that disagree with the packet; one that is not named is covered by the digest. */
function identityMismatch(packet: ProjectedPacket, input: ExpectedPacket): readonly string[] {
  const { requestId = packet.requestId, role = packet.role, requiredSkill = packet.requiredSkill } = input;
  return [
    ...(packet.requestId === requestId ? [] : ["request"]),
    ...(packet.role === role ? [] : ["role"]),
    ...(packet.requiredSkill === requiredSkill ? [] : ["skill"]),
  ];
}

/** The packet at the path of a command, rehashed and proven to be the one the command names. */
export function namedContextPacket(raw: unknown, input: ExpectedPacket): ContextRead<ProjectedPacket> {
  const decoded = decodeContextPacket(raw, input.purpose);
  if (!decoded.ok) {
    return decoded.error.kind === "damaged" ? refuseRead("packet", decoded.error.message)
      : refuseRead("command", OTHER_PURPOSE[decoded.error.needed]);
  }
  const packet = decoded.value;
  const mismatch = digestMismatch(packet.digest, input.expected);
  if (mismatch !== null) return mismatch;
  const differing = identityMismatch(packet, input);
  return differing.length === 0 ? { ok: true, value: packet }
    : refuseRead("command", `the packet at --packet has another ${differing.join(", ")} than the command names`);
}

/** One bounded page of the packet a command names. */
export function projectContextPacket(raw: unknown, input: ContextProjectionInput): ContextRead<unknown> {
  const packet = namedContextPacket(raw, input);
  return packet.ok ? contextPacketPage(packet.value, input.selection) : packet;
}

/** One bounded page of a decoded packet: a read-model, never the packet's own bytes. */
export function contextPacketPage(packet: ProjectedPacket, selection: ContextPageSelection): ContextRead<unknown> {
  try {
    return project(packet, selection);
  } catch (thrown) {
    // The refusal stays fail-closed, but it is now attributable: the bounded
    // cause names the operation that threw (each throwing site above names
    // itself; a section's fatal UTF-8 decode reaches only this catch) and the
    // subject names the selection kind, so a --file failure is never reported
    // as a section decode problem.
    const cause = boundedThrownCause(thrown, "context projection");
    return refuseRead("packet",
      `${projectionSubject(selection)} cannot be decoded safely as text data (${cause.name}: ${cause.message})`,
    );
  }
}
