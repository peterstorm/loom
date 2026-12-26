/** Read-model only. Expected identity is supplied by delivery, not independent publication proof. */
import { match } from "ts-pattern";
import { parseContextPacket, parseStandaloneReviewerContextPacketV3, type ContextPacket, type ContextPacketError, type StandaloneReviewerContextPacketV3 } from "./context-packets";
import { boundDiagnosticMessage, boundedThrownCause } from "./orchestration-contract";
import { STANDALONE_FROZEN_SOURCE_SECTION } from "./standalone-frozen-source";
import { parseWaveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "./wave-frozen-source";
import { FROZEN_DIFF_PAGE_UNITS, STANDALONE_FROZEN_DIFF_SECTION, frozenDiffPage, parseFrozenDiff } from "./standalone-read-coverage";
import { isFlagToken } from "./cli-flag-token";
import { digestMismatch, namedPacket, refuseRead, type ContextRead, type ContextReadFault, type NamedPacket } from "./context-read-refusal";

type ProjectedPacket = ContextPacket | StandaloneReviewerContextPacketV3;

type Selection = Readonly<{ offset: number; limit: number }> & (
  | Readonly<{ kind: "index" }>
  | Readonly<{ kind: "section"; label: string }>
  | Readonly<{ kind: "file"; path: string }>
  | Readonly<{ kind: "diff"; path: string }>
);
/**
 * One projection request. The packet's digest covers its request, role and
 * Skill, so the digest is the expected identity; a command issued before
 * ADR-0186 names the other three as well, and each one named must agree.
 */
export type ContextProjectionInput = NamedPacket & Readonly<{
  requestId?: string; role?: string; requiredSkill?: string; selection: Selection;
  purpose?: "standalone-successor";
}>;

/**
 * Every flag of the projection grammar, by the part of the command it belongs
 * to: the issued command, or what the agent appends. The archive flags are
 * split off before (`parsePredecessorArchiveArguments`).
 */
const READER_FLAGS: ReadonlyMap<string, ContextReadFault> = new Map<string, ContextReadFault>([
  ...["--packet", "--request", "--digest", "--role", "--skill", "--purpose"].map((flag) => [flag, "command"] as const),
  ...["--section", "--file", "--diff", "--offset", "--limit"].map((flag) => [flag, "selection"] as const),
]);

/** Pair each flag with its value; the refusal names the first token that does not fit. */
function readerFields(args: readonly string[]): ContextRead<ReadonlyMap<string, string>> {
  const fields = new Map<string, string>();
  let last: ContextReadFault = "command";
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    const part = READER_FLAGS.get(key);
    if (part === undefined && isFlagToken(key)) {
      // The issued command is whole once it has named its packet: an unknown flag after that was appended to it.
      return refuseRead(fields.has("--packet") ? "selection" : "command",
        `the reader has no flag ${key}, only ${[...READER_FLAGS.keys()].join(", ")}`);
    }
    if (part === undefined) {
      // A stray word was split off the argument before it, and shares its fault.
      return refuseRead(last, `"${key}" stands where a flag belongs; a space or line break may have split the argument before it`);
    }
    if (fields.has(key)) return refuseRead(part, `reader argument ${key} is given twice`);
    if (value === undefined || value.length === 0) return refuseRead(part, `reader argument ${key} has no value`);
    // A mis-sequenced invocation is refused here with its actual cause instead
    // of silently consuming the intended value and failing later with an
    // unrelated refusal.
    if (isFlagToken(value)) return refuseRead(part, `reader argument ${key} requires a value; ${value} looks like another flag`);
    fields.set(key, value);
    last = part;
  }
  return { ok: true, value: fields };
}

/** Closed CLI grammar; offsets are UTF-16 text units, index offsets are section entries. */
export function parseContextProjectionArguments(args: readonly string[]): ContextRead<ContextProjectionInput> {
  const parsed = readerFields(args);
  if (!parsed.ok) return parsed;
  const fields = parsed.value;
  const packet = namedPacket(fields.get("--packet"), fields.get("--digest"));
  if (!packet.ok) return packet;
  const selection = parseSelection(fields);
  if (!selection.ok) return selection;
  const purpose = fields.get("--purpose");
  if (purpose !== undefined && purpose !== "standalone-successor") return refuseRead("command", `--purpose ${purpose} is not a reader purpose`);
  return { ok: true, value: { ...packet.value, requestId: fields.get("--request"), role: fields.get("--role"),
    requiredSkill: fields.get("--skill"), selection: selection.value, purpose } };
}

function parseSelection(fields: ReadonlyMap<string, string>): ContextRead<Selection> {
  const optionalInteger = (key: string, fallback: number) => {
    const raw = fields.get(key);
    if (raw === undefined) return fallback;
    return /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : NaN;
  };
  const label = fields.get("--section"), file = fields.get("--file"), diff = fields.get("--diff");
  if ([label, file, diff].filter((selected) => selected !== undefined).length > 1) return refuseRead("selection", "select a section OR a source file OR a frozen diff");
  // Frozen diff pages are larger so a full read stays practical (ADR-0022);
  // every other selection keeps its unchanged 4096-unit page.
  const maximum = diff === undefined ? 4096 : FROZEN_DIFF_PAGE_UNITS;
  const offset = optionalInteger("--offset", 0), limit = optionalInteger("--limit", maximum);
  if (!Number.isSafeInteger(offset) || !(limit >= 1 && limit <= maximum)) return refuseRead("selection", `offset must be nonnegative; limit must be 1..${maximum}`);
  if (diff !== undefined) return { ok: true, value: { kind: "diff", path: diff, offset, limit } };
  if (file !== undefined) return { ok: true, value: { kind: "file", path: file, offset, limit } };
  if (label !== undefined) return { ok: true, value: { kind: "section", label, offset, limit } };
  return { ok: true, value: { kind: "index", offset, limit } };
}

/** The whole-section reader's request (`scripts/read-context-section.ts`): one named packet, one label. */
export type ContextSectionReadInput = NamedPacket & Readonly<{ label: string }>;

/**
 * The whole-section reader's CLI grammar, beside the projection reader's so
 * both reader grammars have one owner and share `isFlagToken` (the CLI
 * value-is-a-flag rule of core/cli-flag-token). `--packet` and `--section`
 * are required and `--digest` is optional; each is read at its first
 * occurrence, and a missing, empty or flag-token value is absent. Which
 * packet is named is `namedPacket`'s to say, as for the projection reader. Duplicate handling deliberately differs from
 * the projection reader's (first occurrence wins here; a duplicate is refused
 * there): the two grammars share the value-is-a-flag rule, not one argument
 * policy.
 */
export function parseContextSectionArguments(args: readonly string[]): ContextRead<ContextSectionReadInput> {
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    const value = index < 0 ? undefined : args[index + 1];
    return value === undefined || value.length === 0 || isFlagToken(value) ? undefined : value;
  };
  const packet = namedPacket(flag("--packet"), flag("--digest"));
  if (!packet.ok) return packet;
  const label = flag("--section");
  return label === undefined ? refuseRead("selection", "--section has no value")
    : { ok: true, value: Object.freeze({ ...packet.value, label }) };
}

const sectionsOf = (packet: ProjectedPacket): ProjectedPacket["fixedContext"] => [...packet.fixedContext, ...packet.variableContext];

/** The whole-section reader's output ceiling. */
const SECTION_OUTPUT_BOUND = 4 * 1024 * 1024;

/** One whole section of the packet a command names, as text. A successor packet is read through the projection reader only. */
export function contextSectionText(raw: unknown, input: ContextSectionReadInput): ContextRead<string> {
  const parsed = parseContextPacket(raw);
  if (!parsed.ok) return refuseRead("packet", integrityFailure(parsed.error));
  const packet = parsed.value;
  const mismatch = digestMismatch(packet.digest, input);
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
 *  step, so `projectContextPacket`'s outer catch reports WHICH step failed. */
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

function textPage(text: string, selection: Selection): ContextRead<unknown> {
  if (selection.offset > text.length) return refuseRead("selection", `offset ${selection.offset} is past the end of the selected text (${text.length} units)`);
  const end = Math.min(text.length, selection.offset + selection.limit);
  return { ok: true, value: { offset: selection.offset, nextOffset: end < text.length ? end : null,
    totalUnits: text.length, text: text.slice(selection.offset, end) } };
}

function projectionSubject(selection: Selection): string {
  switch (selection.kind) {
    case "file": return `source file ${selection.path}`;
    case "diff": return `frozen diff of ${selection.path}`;
    case "section": return `selected section ${selection.label}`;
    case "index": return "selected section index";
  }
}

function project(packet: ProjectedPacket, selection: Selection): ContextRead<unknown> {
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

/**
 * The packet as the decoder the command's purpose selects reads it. A decoder
 * is never guessed: a sound packet of the other decoder is refused, and that is
 * the command's fault, while bytes neither reads are the packet's.
 */
function decodedPacket(raw: unknown, purpose: ContextProjectionInput["purpose"]): ContextRead<ProjectedPacket> {
  const successor = purpose === "standalone-successor";
  const parsed = successor ? parseStandaloneReviewerContextPacketV3(raw) : parseContextPacket(raw);
  if (parsed.ok) return parsed;
  if (successor && parseContextPacket(raw).ok) {
    return refuseRead("command", "this is not a successor packet, and the purpose standalone-successor reads only those");
  }
  if (!successor && parseStandaloneReviewerContextPacketV3(raw).ok) {
    return refuseRead("command", "this is a successor packet, which is read only with the purpose standalone-successor");
  }
  return refuseRead("packet", integrityFailure(parsed.error));
}

/** The issued flags beside the digest that disagree with the packet; one that is not named is covered by the digest. */
function identityMismatch(packet: ProjectedPacket, input: ContextProjectionInput): readonly string[] {
  const { requestId = packet.requestId, role = packet.role, requiredSkill = packet.requiredSkill } = input;
  return [
    ...(packet.requestId === requestId ? [] : ["request"]),
    ...(packet.role === role ? [] : ["role"]),
    ...(packet.requiredSkill === requiredSkill ? [] : ["skill"]),
  ];
}

/** Rehash exact sections and match every supplied identity field, then expose only a bounded read-model. */
export function projectContextPacket(raw: unknown, input: ContextProjectionInput): ContextRead<unknown> {
  const decoded = decodedPacket(raw, input.purpose);
  if (!decoded.ok) return decoded;
  const packet = decoded.value;
  const mismatch = digestMismatch(packet.digest, input);
  if (mismatch !== null) return mismatch;
  const differing = identityMismatch(packet, input);
  if (differing.length > 0) return refuseRead("command", `the packet at --packet has another ${differing.join(", ")} than the command names`);
  try {
    return project(packet, input.selection);
  } catch (thrown) {
    // The refusal stays fail-closed, but it is now attributable: the bounded
    // cause names the operation that threw (each throwing site above names
    // itself; a section's fatal UTF-8 decode reaches only this catch) and the
    // subject names the selection kind, so a --file failure is never reported
    // as a section decode problem.
    const cause = boundedThrownCause(thrown, "context projection");
    return refuseRead("packet",
      `${projectionSubject(input.selection)} cannot be decoded safely as text data (${cause.name}: ${cause.message})`,
    );
  }
}
