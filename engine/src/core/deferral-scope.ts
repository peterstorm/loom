/**
 * The files deferred advisories name that the Task they were deferred to does
 * not list (ADR-0193). A deferral names a Task but does not bring its file, so
 * the Task's agent would be told to fix what it may not touch. Status shows
 * each gap with one `rescope-task` command for the files that can be added, and
 * why each other file cannot.
 *
 * It is derived for the current Wave only: before that, the files of the Wave
 * that deferred are not sealed yet, so the command would name them wrong.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { inboundDeferrals } from "./advisory-disposition";
import { isNonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { listsFile } from "./plan-path-match";
import { offeredCommand, rescopeOffer, type RescopeOffer } from "./rescope-offer";

export type DeferralScopeGap = Readonly<{ taskId: string; files: NonEmpty<string>; offer: RescopeOffer }>;

export type DeferralScopeStatus =
  | Readonly<{ kind: "not-observed"; reason: string }>
  | Readonly<{ kind: "observed"; gaps: readonly DeferralScopeGap[] }>;

/** The gaps of the current Wave's Tasks that are still pending, in Task order. */
export function deferralScopeGaps(graph: TaskGraph): readonly DeferralScopeGap[] {
  return Object.freeze(graph.tasks.filter((task) => task.wave === graph.current_wave && task.status === "pending").flatMap((task) => {
    const named = inboundDeferrals(graph, task.wave).flatMap((deferral) =>
      deferral.kind === "finding" && deferral.targetTaskId === task.id && deferral.finding.file !== null ? [deferral.finding.file] : []);
    const files = Object.freeze([...new Set(named)].filter((file) => !listsFile(task.file_list, file)));
    return isNonEmpty(files) ? [Object.freeze({ taskId: task.id, files, offer: rescopeOffer(graph, task.id, files) })] : [];
  }));
}

/** What status says of the gaps: those of a parsed graph, or that it could not look. */
export const deferralScopeStatus = (parsed: Readonly<{ ok: true; value: TaskGraph }> | Readonly<{ ok: false }>): DeferralScopeStatus => parsed.ok
  ? Object.freeze({ kind: "observed", gaps: deferralScopeGaps(parsed.value) })
  : Object.freeze({ kind: "not-observed", reason: "the TaskGraph did not parse" });

const gapLines = ({ taskId, files, offer }: DeferralScopeGap): readonly string[] => [
  `  - ${taskId}: ${files.join(", ")}`,
  ...(offer.kind === "addable" ? [`    add: ${offeredCommand(offer)}`] : []),
  ...offer.barred.map((why) => `    cannot be added: ${why}`),
];

/** The human status lines: none when every deferred advisory's file is its Task's to change. */
export const renderDeferralScope = (status: DeferralScopeStatus): readonly string[] =>
  match(status)
    .with({ kind: "not-observed" }, ({ reason }) => [`- deferralScope: not observed (${reason})`])
    .with({ kind: "observed" }, ({ gaps }) => gaps.length === 0 ? [] : [
      "- deferralScope (advisories deferred to a Task name files it does not list; add them before it is dispatched, or decide the advisory again):",
      ...gaps.flatMap(gapLines),
    ])
    .exhaustive();
