/**
 * Pi's answer-format stage (ADR-0211): the prompt a parent wrote for a role
 * whose answer the engine parses gets that role's format appended, before any
 * gate reads the batch. A `MarkerExpander` of the marker-expansion stage
 * (`pi/spawn-marker-expansion.ts`) that needs no marker: the role decides.
 *
 * It never meets a task another expander rewrites. A marker stands for a run's
 * issued request or an implementation brief, and a role spawned with either
 * has no format of this kind.
 *
 * Pure: it reads the selected mode and returns the rewrites as data.
 */
import { withAnswerFormat } from "../engine/src/core/answer-formats";
import type { PiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { isRecord } from "../engine/src/core/plain-record";
import type { MarkerExpansion, MarkerRewrite } from "./spawn-marker-expansion";

export function expandAnswerFormats(mode: PiSpawnMode): MarkerExpansion {
  const rewrites = mode.entries.flatMap(({ address, value: entry }): readonly MarkerRewrite[] => {
    if (!isRecord(entry) || typeof entry.task !== "string") return [];
    const task = withAnswerFormat(entry.agent, entry.task);
    return task === entry.task ? [] : [Object.freeze({ address, task })];
  });
  return Object.freeze({ ok: true, rewrites: Object.freeze(rewrites) });
}
