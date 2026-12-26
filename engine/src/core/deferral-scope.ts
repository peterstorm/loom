/**
 * The files deferred advisories name that the Task they were deferred to does
 * not list (ADR-0193). A deferral names a Task but does not bring its file, so
 * the Task's agent would be told to fix what it may not touch. Status shows
 * each gap with the one `rescope-task` command that closes it.
 *
 * It is derived for the current Wave only: before that the files are not
 * sealed yet, and a live gate refuses a re-scope.
 *
 * Pure.
 */

import type { TaskGraph } from "../types";
import { inboundDeferrals } from "./advisory-disposition";
import { listsFile } from "./problem-report-holds";
import { rescopeOffer, type RescopeOffer } from "./rescope-offer";

export type DeferralScopeGap = Readonly<{ taskId: string; files: readonly string[] }> & RescopeOffer;

/** The gaps of the current Wave's Tasks that are still pending, in Task order; none while a Wave Gate is live. */
export function deferralScopeGaps(graph: TaskGraph): readonly DeferralScopeGap[] {
  const wave = graph.current_wave;
  if (wave === undefined || graph.active_wave_gate !== undefined) return Object.freeze([]);
  const inbound = inboundDeferrals(graph, wave);
  return Object.freeze(graph.tasks.filter((task) => task.wave === wave && task.status === "pending").flatMap((task) => {
    const named = inbound.flatMap((deferral) =>
      deferral.kind === "finding" && deferral.targetTaskId === task.id && deferral.finding.file !== null ? [deferral.finding.file] : []);
    const files = [...new Set(named)].filter((file) => !listsFile(task.file_list, file));
    return files.length === 0 ? [] : [Object.freeze({ taskId: task.id, files: Object.freeze(files), ...rescopeOffer(graph, task.id, files) })];
  }));
}

/** The human status lines: none when every deferred advisory's file is its Task's to change. */
export const renderDeferralScopeGaps = (gaps: readonly DeferralScopeGap[]): readonly string[] => gaps.length === 0 ? [] : [
  "- deferralScope (advisories deferred to a Task name files it does not list; add them before it is dispatched, or decide the advisory again):",
  ...gaps.flatMap(({ taskId, files, command, barred }) => [
    `  - ${taskId}: ${files.join(", ")}`,
    ...(command === null ? [] : [`    add: ${command}`]),
    ...barred.map((why) => `    cannot be added: ${why}`),
  ]),
];
