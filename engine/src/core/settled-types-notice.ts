/**
 * Which types files have replaced the plan's description of them (loom#250,
 * ADR-0169).
 *
 * The plan sketches a contract's types before anyone has written them. The
 * contract Task's types file then changes through review, and its Wave Gate
 * freezes the bytes that survived. Nothing rewrites the plan, so from that
 * freeze on the sketch and every `plan_context` copied from it may describe
 * types that no longer exist. This notice says which file to read instead.
 * An implementation brief prints it under the plan context, and each Wave
 * review packet carries it as a section, so the writer and the reviewers of a
 * Task judge one text. Pure.
 */

import { match } from "ts-pattern";
import type { AcceptanceContract } from "./acceptance-contract";

/** The byte-section label of the notice in a Wave review packet. */
export const SETTLED_TYPES_SECTION = "settled-types";

/** The contract's types file and how it settled, or no line: it is still being written, or the contract shares no types file. */
const settledTypesLine = ({ id, title, types, freeze, revisions }: AcceptanceContract): readonly string[] =>
  match(freeze)
    .with({ state: "awaiting-red" }, () => [])
    .with({ state: "frozen" }, { state: "revised" }, () => types.kind === "none"
      ? []
      : [`- \`${types.path}\` (${id}: ${title}; frozen${revisions.length === 0 ? "" : `, last changed by Contract Revision ${revisions.length}`})`])
    .exhaustive();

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
