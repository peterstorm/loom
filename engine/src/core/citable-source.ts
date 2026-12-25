/**
 * What one request issued that its reviewer's citations are checked against
 * (ADR-0180), read back from that request's own Context Packet: the frozen
 * source every reviewer packet carries, and the specification IDs a Wave
 * packet lists when the run has a Spec Index.
 *
 * The packet parse has already proved every section's bytes against its
 * digest, so this read proves only the shape it relies on, and refuses a
 * packet it cannot read rather than check a citation against less than was
 * issued.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import type { ReviewerContextPacketV2 } from "./context-packets";
import { boundedThrownCause, type DomainResult } from "./orchestration-contract";
import type { ParsedSpec } from "./parse-spec";
import { isExactRecord, isRecord } from "./plain-record";
import type { CitableFile, CitableRequirements, CitableSource } from "./review-citation";
import { WAVE_FROZEN_SOURCE_SECTION } from "./wave-frozen-source";

/** The section of a standalone packet that holds its frozen scope. */
export const STANDALONE_FROZEN_SOURCE_SECTION = "standalone-frozen-source";
/** The v6 Wave packet section that lists the IDs a `requirement` citation may name. */
export const CITABLE_REQUIREMENTS_SECTION = "citable-requirements";

/** The section's text for a run whose specification is `index`. */
export const renderCitableRequirements = ({ frs, scenarios, oos }: Pick<ParsedSpec, "frs" | "scenarios" | "oos">): string =>
  JSON.stringify({ schemaVersion: 1, ids: [...frs, ...scenarios, ...oos].map(({ id }) => id) });

/** The decoded JSON of each section of `packet` under one of `labels`. */
const sectionValues = (packet: ReviewerContextPacketV2, labels: readonly string[]): readonly unknown[] =>
  packet.fixedContext.filter(({ label }) => labels.includes(label))
    .map(({ bytes }): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes))));

/** One frozen file entry, in the shape both frozen-source sections share, or null when it is not one. */
function citableFile(entry: unknown): readonly [path: string, file: CitableFile] | null {
  if (!isRecord(entry) || typeof entry.path !== "string") return null;
  if (entry.kind === "absent") return [entry.path, { kind: "absent" }];
  if (entry.kind === "text" && typeof entry.content === "string") return [entry.path, { kind: "text", content: entry.content }];
  return entry.kind === "binary" && typeof entry.contentBase64 === "string"
    ? [entry.path, { kind: "binary", bytes: Uint8Array.from(Buffer.from(entry.contentBase64, "base64")) }] : null;
}

function frozenFiles(packet: ReviewerContextPacketV2): ReadonlyMap<string, CitableFile> | null {
  const [source] = sectionValues(packet, [WAVE_FROZEN_SOURCE_SECTION, STANDALONE_FROZEN_SOURCE_SECTION]);
  if (!isRecord(source) || !Array.isArray(source.files)) return null;
  const entries: readonly unknown[] = source.files;
  const files = entries.flatMap((entry) => {
    const file = citableFile(entry);
    return file === null ? [] : [file];
  });
  return files.length === entries.length ? new Map(files) : null;
}

function citableRequirements(packet: ReviewerContextPacketV2): CitableRequirements | null {
  const listed = sectionValues(packet, [CITABLE_REQUIREMENTS_SECTION]);
  if (listed.length === 0) return { kind: "not-issued" };
  const [section] = listed;
  if (!isExactRecord(section, ["schemaVersion", "ids"]) || section.schemaVersion !== 1 || !Array.isArray(section.ids)) return null;
  const entries: readonly unknown[] = section.ids;
  const ids = entries.flatMap((id) => typeof id === "string" ? [id] : []);
  return ids.length === entries.length ? { kind: "issued", ids: new Set(ids) } : null;
}

/** The citable source `packet` issued over `scope`, or which part of it cannot be read. */
export function issuedCitableSource(packet: ReviewerContextPacketV2, scope: readonly string[]): DomainResult<CitableSource, string> {
  try {
    const files = frozenFiles(packet);
    if (files === null) return { ok: false, error: "the reviewer packet carries no readable frozen source to check citations against" };
    const requirements = citableRequirements(packet);
    return requirements === null
      ? { ok: false, error: `the reviewer packet's ${CITABLE_REQUIREMENTS_SECTION} section cannot be read` }
      : { ok: true, value: Object.freeze({ scope, files, requirements }) };
  } catch (thrown) {
    return { ok: false, error: `the reviewer packet's citable sections cannot be read (${boundedThrownCause(thrown, "citable source").name})` };
  }
}
