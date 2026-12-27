/**
 * What one request issued that its reviewer's citations are checked against
 * (ADR-0182): the frozen source its own Context Packet carries, the
 * specification IDs a Wave packet lists when the run has a Spec Index, and the
 * file each issued prior Finding names.
 *
 * Each section is read by the codec that wrote it, and a packet that cannot be
 * read is refused rather than checked against less than was issued.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import type { ReviewerContextPacketV2 } from "./context-packets";
import type { FrozenSourceFile } from "./frozen-source-file";
import { boundedThrownCause, type DomainResult } from "./orchestration-contract";
import type { ParsedSpec } from "./parse-spec";
import { isExactRecord } from "./plain-record";
import type { CitableRequirements, CitableSource } from "./review-citation";
import { parseStandaloneFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "./standalone-frozen-source";
import { parseWaveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "./wave-frozen-source";

/** The v6 Wave packet section that lists the IDs a `requirement` citation may name. */
export const CITABLE_REQUIREMENTS_SECTION = "citable-requirements";

/** One prior Finding a request issued: its ID, and the file it names or null. */
export type IssuedPriorFinding = Readonly<{ id: string; file: string | null }>;

/** The section's text for a run whose specification is `index`. */
export const renderCitableRequirements = ({ frs, scenarios, oos }: Pick<ParsedSpec, "frs" | "scenarios" | "oos">): string =>
  JSON.stringify({ schemaVersion: 1, ids: [...frs, ...scenarios, ...oos].map(({ id }) => id) });

const failed = (error: string): DomainResult<never, string> => ({ ok: false, error });

/** The decoded JSON of the section of `packet` labelled `label`, or undefined when it has none. */
function sectionValue(packet: ReviewerContextPacketV2, label: string): DomainResult<unknown, string> {
  const section = packet.fixedContext.find((candidate) => candidate.label === label);
  if (section === undefined) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(section.bytes.valueOf())) };
  } catch (thrown) {
    return failed(`${label} is not UTF-8 JSON (${boundedThrownCause(thrown, label).name})`);
  }
}

function frozenFiles(packet: ReviewerContextPacketV2, subject: IssuedSubject): DomainResult<readonly FrozenSourceFile[], string> {
  const [label, parse] = subject.kind === "wave-review"
    ? [WAVE_FROZEN_SOURCE_SECTION, parseWaveFrozenSource] as const : [STANDALONE_FROZEN_SOURCE_SECTION, parseStandaloneFrozenSource] as const;
  const raw = sectionValue(packet, label);
  if (!raw.ok) return raw;
  if (raw.value === undefined) return failed("it carries none");
  const source = parse(raw.value);
  if (!source.ok) return source;
  // Version 2 is a successor review's, whose files are base64 whatever they hold, so its text could not be compared.
  return source.value.schemaVersion === 1
    ? { ok: true, value: source.value.files } : failed(`${label} has schema version ${source.value.schemaVersion}, not 1`);
}

const isStringList = (raw: unknown): raw is readonly string[] => Array.isArray(raw) && raw.every((entry) => typeof entry === "string");

function citableRequirements(packet: ReviewerContextPacketV2): DomainResult<CitableRequirements, string> {
  const raw = sectionValue(packet, CITABLE_REQUIREMENTS_SECTION);
  if (!raw.ok) return raw;
  if (raw.value === undefined) return { ok: true, value: { kind: "not-issued" } };
  const listed = isExactRecord(raw.value, ["schemaVersion", "ids"]) && raw.value.schemaVersion === 1 ? raw.value.ids : null;
  return isStringList(listed)
    ? { ok: true, value: { kind: "issued", ids: new Set(listed) } } : failed(`${CITABLE_REQUIREMENTS_SECTION} is not a version 1 list of IDs`);
}

/** The parts of an issued reviewer subject that bound what its citations may name. */
type IssuedSubject =
  | Readonly<{ kind: "standalone-review"; scope: readonly string[] }>
  | Readonly<{ kind: "wave-review"; scope: readonly string[]; priorFindings: readonly IssuedPriorFinding[] }>;

/** The citable source `packet` issued for `subject`, or which part of it cannot be read. */
export function issuedCitableSource(packet: ReviewerContextPacketV2, subject: IssuedSubject): DomainResult<CitableSource, string> {
  const unreadable = (what: string, why: string): DomainResult<never, string> =>
    failed(`the reviewer packet carries no readable ${what} to check citations against: ${why}`);
  const files = frozenFiles(packet, subject);
  if (!files.ok) return unreadable("frozen source", files.error);
  const requirements = citableRequirements(packet);
  if (!requirements.ok) return unreadable("requirement IDs", requirements.error);
  const priorFindings = subject.kind === "wave-review" ? subject.priorFindings : [];
  return { ok: true, value: Object.freeze({
    scope: subject.scope, requirements: requirements.value,
    files: new Map(files.value.map((file) => [file.path, file])),
    priorFiles: new Map(priorFindings.map(({ id, file }) => [id, file])),
  }) };
}
