/**
 * What one request issued that its reviewer's citations are checked against
 * (ADR-0180): the frozen source its own Context Packet carries, the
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

/** The decoded JSON of the section of `packet` labelled `label`, or undefined when it has none. */
function sectionValue(packet: ReviewerContextPacketV2, label: string): unknown {
  const section = packet.fixedContext.find((candidate) => candidate.label === label);
  return section === undefined
    ? undefined : JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(section.bytes.valueOf()));
}

type FrozenSection = DomainResult<Readonly<{ files: readonly FrozenSourceFile[] }>, string>;

function frozenSource(packet: ReviewerContextPacketV2, subject: IssuedSubject): FrozenSection {
  const wave = subject.kind === "wave-review";
  const raw = sectionValue(packet, wave ? WAVE_FROZEN_SOURCE_SECTION : STANDALONE_FROZEN_SOURCE_SECTION);
  if (raw === undefined) return { ok: false, error: "it carries none" };
  return wave ? parseWaveFrozenSource(raw) : parseStandaloneFrozenSource(raw);
}

function citableRequirements(packet: ReviewerContextPacketV2): CitableRequirements | null {
  const section = sectionValue(packet, CITABLE_REQUIREMENTS_SECTION);
  if (section === undefined) return { kind: "not-issued" };
  if (!isExactRecord(section, ["schemaVersion", "ids"]) || section.schemaVersion !== 1 || !Array.isArray(section.ids)) return null;
  const entries: readonly unknown[] = section.ids;
  const ids = entries.flatMap((id) => typeof id === "string" ? [id] : []);
  return ids.length === entries.length ? { kind: "issued", ids: new Set(ids) } : null;
}

/** The parts of an issued reviewer subject that bound what its citations may name. */
type IssuedSubject =
  | Readonly<{ kind: "standalone-review"; scope: readonly string[] }>
  | Readonly<{ kind: "wave-review"; scope: readonly string[]; priorFindings: readonly IssuedPriorFinding[] }>;

/** The citable source `packet` issued for `subject`, or which part of it cannot be read. */
export function issuedCitableSource(packet: ReviewerContextPacketV2, subject: IssuedSubject): DomainResult<CitableSource, string> {
  try {
    const frozen = frozenSource(packet, subject);
    if (!frozen.ok) {
      return { ok: false, error: `the reviewer packet carries no readable frozen source to check citations against: ${frozen.error}` };
    }
    const requirements = citableRequirements(packet);
    if (requirements === null) return { ok: false, error: `the reviewer packet's ${CITABLE_REQUIREMENTS_SECTION} section cannot be read` };
    const priorFindings = subject.kind === "wave-review" ? subject.priorFindings : [];
    return { ok: true, value: Object.freeze({
      scope: subject.scope, requirements,
      files: new Map(frozen.value.files.map((file) => [file.path, file])),
      priorFiles: new Map(priorFindings.map(({ id, file }) => [id, file])),
    }) };
  } catch (thrown) {
    return { ok: false, error: `the reviewer packet's citable sections cannot be read (${boundedThrownCause(thrown, "citable source").name})` };
  }
}
