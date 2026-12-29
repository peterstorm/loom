/**
 * Which types files have replaced the plan's description of them (loom#250,
 * ADR-0169).
 *
 * The plan sketches a contract's types before anyone has written them. The
 * contract Task's types file then changes through review, and its Wave Gate
 * freezes the bytes that survived. Nothing rewrites the plan, so from that
 * freeze on the sketch and every `plan_context` copied from it may describe
 * types that no longer exist. This notice says which file to read instead.
 * An implementation brief prints it under the plan context, and every packet
 * of a schema-2 Wave review carries it as a section, as do the packets of that
 * Wave's Refutation Panel, so the writer, the reviewers and the verifiers of a
 * Task judge one text. Pure.
 */

import { match } from "ts-pattern";
import { settledTypesPath, type AcceptanceContract, type ContractRevision } from "./acceptance-contract";
import { encodeByteSection, type ByteSection } from "./context-packets";

/** The byte-section label of the notice in a Wave review or refutation packet. */
export const SETTLED_TYPES_SECTION = "settled-types";

/** Whether `revision` changed the bytes at `path`, and not only the contract's other frozen files. */
function revisedPath({ previous, paths }: ContractRevision, path: string): boolean {
  const digestIn = (side: ContractRevision["paths"]): string | undefined => side.find((frozen) => frozen.path === path)?.sha256;
  return digestIn(previous) !== digestIn(paths);
}

/** The last Contract Revision that changed the bytes at `path`, if one did. */
export const lastRevisionOf = ({ revisions }: Pick<AcceptanceContract, "revisions">, path: string): ContractRevision | undefined =>
  revisions.findLast((revision) => revisedPath(revision, path));

/** The contract's settled types file and the last Contract Revision that changed it, or no line while it has none. */
function settledTypesLine(contract: AcceptanceContract): readonly string[] {
  const path = settledTypesPath(contract);
  if (path === null) return [];
  const last = lastRevisionOf(contract, path);
  const changed = last === undefined ? "" : `, last changed by Contract Revision ${last.revision}`;
  return [`- \`${path}\` (${contract.id}: ${contract.title}; frozen${changed})`];
}

/** The notice over `contracts`, or null while no types file has replaced the plan's sketch of it. */
export function renderSettledTypesNotice(contracts: readonly AcceptanceContract[]): string | null {
  const lines = contracts.flatMap(settledTypesLine);
  if (lines.length === 0) return null;
  return [
    "**Settled types.** The plan was written before these types files, and nothing updates it when they change:",
    ...lines,
    "For every type, field, variant and signature one of these files declares, the file is right. Where the plan document, or plan text " +
      "copied from it into the Task, describes one differently, that text is outdated: read the file, and follow it. The rest of the plan " +
      "still holds. Code that follows a file instead of the outdated text does what the Task asks.",
  ].join("\n");
}

/**
 * The notice as the sections a packet of a Wave Gate registered under
 * `schemaVersion` adds: one, or none while nothing is settled. A schema-1
 * registration predates the notice, so its packets keep their bytes. Text under
 * a fixed label always encodes, so a refusal here is an engine defect: it throws.
 */
export function settledTypesSections(schemaVersion: 1 | 2, contracts: readonly AcceptanceContract[]): readonly ByteSection[] {
  const text = schemaVersion === 2 ? renderSettledTypesNotice(contracts) : null;
  if (text === null) return [];
  return match(encodeByteSection(SETTLED_TYPES_SECTION, text))
    .with({ ok: true }, ({ value }) => Object.freeze([value]))
    .otherwise((refused) => { throw new Error(`the ${SETTLED_TYPES_SECTION} section did not encode: ${JSON.stringify(refused)}`); });
}
