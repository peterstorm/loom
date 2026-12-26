/**
 * The command lines of the two Context Packet readers: the paged reader
 * (`scripts/read-context-packet.ts`) and the whole-section reader
 * (`scripts/read-context-section.ts`). An agent types them, so a refusal says
 * whose fault it is (ADR-0187). Both apply the value-is-a-flag rule of
 * `core/cli-flag-token`. Pure: text in, one parsed request out.
 */
import { isFlagToken } from "./cli-flag-token";
import { isContextPacketPurpose } from "./context-packet-decoder";
import type { ContextPageSelection, ContextProjectionInput, ContextSectionReadInput } from "./context-packet-projection";
import { namedPacket, refuseRead, type CommandPart, type ContextRead } from "./context-read-refusal";
import type { PredecessorArchiveRead } from "./predecessor-archive";
import { FROZEN_DIFF_PAGE_UNITS } from "./standalone-read-coverage";

/** One parsed command of the paged reader; `archive` names the retained predecessor to read in place of the packet itself. */
export type ContextReaderRequest = ContextProjectionInput & Readonly<{ path: string; archive: PredecessorArchiveRead | null }>;

/** Every flag of the paged reader, by the part of the command it belongs to: what the task issued, or what the agent appends. */
const READER_FLAGS: ReadonlyMap<string, CommandPart> = new Map<string, CommandPart>([
  ...["--packet", "--request", "--digest", "--role", "--skill", "--purpose"].map((flag) => [flag, "command"] as const),
  ...["--section", "--file", "--diff", "--offset", "--limit", "--archive", "--archive-purpose"].map((flag) => [flag, "selection"] as const),
]);

type Fields = ReadonlyMap<string, string>;
const packetOf = (fields: Fields) => namedPacket(fields.get("--packet"), fields.get("--digest"));

/** Pair each flag with its value; the refusal names the first token that does not fit. */
function readerFields(args: readonly string[]): ContextRead<Fields> {
  const fields = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    const part = READER_FLAGS.get(key);
    if (part === undefined) {
      // The packet's path ends the issued command: what does not fit after a whole one was appended to it.
      // A command issued before loom#511 has flags after its path, and a word split off those is taken for an addition.
      return refuseRead(packetOf(fields).ok ? "selection" : "command", isFlagToken(key)
        ? `the reader has no flag ${key}, only ${[...READER_FLAGS.keys()].join(", ")}`
        : `"${key}" stands where a flag belongs; a space or line break may have split the argument before it`);
    }
    if (fields.has(key)) return refuseRead(part, `reader argument ${key} is given twice`);
    if (value === undefined || value.length === 0) return refuseRead(part, `reader argument ${key} has no value`);
    // A mis-sequenced invocation is refused here with its actual cause instead
    // of silently consuming the intended value and failing later with an
    // unrelated refusal.
    if (isFlagToken(value)) return refuseRead(part, `reader argument ${key} requires a value; ${value} looks like another flag`);
    fields.set(key, value);
  }
  return { ok: true, value: fields };
}

/** Closed CLI grammar; offsets are UTF-16 text units, index offsets are section entries. */
export function parseContextReaderArguments(args: readonly string[]): ContextRead<ContextReaderRequest> {
  const parsed = readerFields(args);
  if (!parsed.ok) return parsed;
  const fields = parsed.value;
  const packet = packetOf(fields);
  if (!packet.ok) return packet;
  const purpose = fields.get("--purpose");
  if (purpose !== undefined && purpose !== "standalone-successor") return refuseRead("command", `--purpose ${purpose} is not a reader purpose`);
  const selection = parseSelection(fields);
  if (!selection.ok) return selection;
  const archive = parseArchive(fields);
  if (!archive.ok) return archive;
  return { ok: true, value: Object.freeze({ ...packet.value, requestId: fields.get("--request"), role: fields.get("--role"),
    requiredSkill: fields.get("--skill"), purpose: purpose ?? "v1-v2", selection: selection.value, archive: archive.value }) };
}

function parseSelection(fields: Fields): ContextRead<ContextPageSelection> {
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

/** `--archive` and `--archive-purpose` come together or not at all: a decoder is named, never guessed. */
function parseArchive(fields: Fields): ContextRead<PredecessorArchiveRead | null> {
  const label = fields.get("--archive"), purpose = fields.get("--archive-purpose");
  if (label === undefined && purpose === undefined) return { ok: true, value: null };
  return label === undefined || !isContextPacketPurpose(purpose)
    ? refuseRead("selection", "archive requires exact label and explicit --archive-purpose v1-v2 or standalone-successor")
    : { ok: true, value: Object.freeze({ label, purpose }) };
}

/**
 * The whole-section reader's grammar. `--packet` and `--section` are required
 * and `--digest` is optional; each is read at its first occurrence, and one
 * that is given without a usable value is refused. Duplicate handling
 * deliberately differs from the paged reader's (first occurrence wins here; a
 * duplicate is refused there), and so does what it does not know: a flag or
 * word it does not look for is ignored here, a misspelled `--digest` included.
 */
export function parseContextSectionArguments(args: readonly string[]): ContextRead<ContextSectionReadInput & Readonly<{ path: string }>> {
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    const value = index < 0 ? undefined : args[index + 1];
    return value === undefined || value.length === 0 || isFlagToken(value) ? undefined : value;
  };
  const digest = flag("--digest");
  // Ignored, it would hand the check over to the file name, which is not the digest the command names.
  if (digest === undefined && args.includes("--digest")) return refuseRead("command", "--digest has no value");
  const packet = namedPacket(flag("--packet"), digest);
  if (!packet.ok) return packet;
  const label = flag("--section");
  return label === undefined ? refuseRead("selection", "--section has no value")
    : { ok: true, value: Object.freeze({ ...packet.value, label }) };
}
