/**
 * The standalone frozen-source codec, beside the Wave one
 * (`wave-frozen-source`): the section of a standalone reviewer's Context
 * Packet that holds the scope as frozen at the review's start. The review's
 * start writes it, the reviewed-source attestation and the citation check
 * (ADR-0182) read it, and test fixtures build it, all here.
 *
 * Version 1 is an independent review's. Version 2 is a successor review's
 * (ADR-0010): every present file is base64 with its Git mode, whatever its bytes.
 *
 * Pure module: the caller hands it the bytes.
 */
import { parseFrozenFiles, parseFrozenSourceFile, type FrozenFileEntry, type FrozenSourceFile } from "./frozen-source-file";
import type { DomainResult } from "./orchestration-contract";
import { hasExactPlainKeys } from "./plain-record";

/** The label of the section in a packet, and its name in a refusal. */
export const STANDALONE_FROZEN_SOURCE_SECTION = "standalone-frozen-source";

export type StandaloneFrozenSource = Readonly<{ schemaVersion: 1; headRevision: string; files: readonly FrozenSourceFile[] }>;

/** One file of a successor review's frozen source. */
export type SuccessorFrozenFile =
  | Extract<FrozenSourceFile, { kind: "absent" }>
  | (Extract<FrozenSourceFile, { kind: "binary" }> & Readonly<{ mode: "100644" | "100755" }>);
export type SuccessorFrozenSource = Readonly<{ schemaVersion: 2; headRevision: string; files: readonly SuccessorFrozenFile[] }>;

/** The section's text for an independent review of `files`. */
export const renderStandaloneFrozenSource = (headRevision: string, files: readonly FrozenSourceFile[]): string =>
  JSON.stringify({ schemaVersion: 1, headRevision, files } satisfies StandaloneFrozenSource);

/** The section's text for a successor review of `files`. */
export const renderSuccessorFrozenSource = (headRevision: string, files: readonly SuccessorFrozenFile[]): string =>
  JSON.stringify({ schemaVersion: 2, headRevision, files } satisfies SuccessorFrozenSource);

const failed = (error: string): DomainResult<never, string> => ({ ok: false, error: `${STANDALONE_FROZEN_SOURCE_SECTION} ${error}` });

function independentFile(entry: FrozenFileEntry, index: number): DomainResult<FrozenSourceFile, string> {
  const proved = parseFrozenSourceFile(entry, index, STANDALONE_FROZEN_SOURCE_SECTION);
  return proved.ok ? { ok: true, value: proved.value.file } : proved;
}

function successorFile({ mode, ...entry }: FrozenFileEntry, index: number): DomainResult<SuccessorFrozenFile, string> {
  const file = independentFile(entry, index);
  if (!file.ok) return file;
  if (file.value.kind === "absent" && mode === undefined) return { ok: true, value: file.value };
  return file.value.kind === "binary" && (mode === "100644" || mode === "100755")
    ? { ok: true, value: Object.freeze({ ...file.value, mode }) }
    : failed(`file ${index} is malformed`);
}

/** Read a section's decoded JSON back, re-proving every file's bytes. */
export function parseStandaloneFrozenSource(raw: unknown): DomainResult<StandaloneFrozenSource | SuccessorFrozenSource, string> {
  if (!hasExactPlainKeys(raw, ["schemaVersion", "headRevision", "files"]) ||
      typeof raw.headRevision !== "string" || raw.headRevision.trim() === "" || !Array.isArray(raw.files)) {
    return failed("has an invalid schema");
  }
  const { headRevision, schemaVersion } = raw;
  const entries: readonly unknown[] = raw.files;
  if (schemaVersion === 1) {
    const files = parseFrozenFiles(entries, STANDALONE_FROZEN_SOURCE_SECTION, independentFile);
    return files.ok ? { ok: true, value: Object.freeze({ schemaVersion, headRevision, files: files.value }) } : files;
  }
  if (schemaVersion === 2) {
    const files = parseFrozenFiles(entries, STANDALONE_FROZEN_SOURCE_SECTION, successorFile);
    return files.ok ? { ok: true, value: Object.freeze({ schemaVersion, headRevision, files: files.value }) } : files;
  }
  return failed("has an unsupported schema version");
}
