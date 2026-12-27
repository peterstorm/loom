/**
 * The operator's raise of one Wave check's time limit for the rest of the run
 * (`helper orchestration raise-time-limit`, ADR-0200, loom#257). Pure: the
 * shell loads the graph, asks this module and stores what it answers.
 */

import type { TaskGraph } from "../types";
import { limitedCheck, raiseOf, type CompletionTimeLimitRaise, type LimitedCheck, type TimeLimitRequest } from "./completion-time-limits";
import { parseManifestedTaskGraph } from "./manifested-task-graph";
import { parseErr, parseOk, type LineParseResult } from "./parse-result";

/** What the operator's request did: added a raise, or found the check under that very limit already. */
export type TimeLimitRaising =
  | Readonly<{ kind: "raised"; graph: TaskGraph; raise: CompletionTimeLimitRaise }>
  | Readonly<{ kind: "already-in-force"; check: LimitedCheck }>;

/**
 * Raise the limit `request` names. Idempotent: asking for the limit in force
 * changes nothing. Refused outside execute, and while the active Wave holds an
 * accepted suite: that suite was accepted under the present limits, and a raise
 * would leave its receipt without the authority it was judged by.
 */
export function raiseTimeLimit(graph: TaskGraph, request: TimeLimitRequest): LineParseResult<TimeLimitRaising> {
  if (graph.current_phase !== "execute") {
    return parseErr(`a time limit is raised during execute, and the TaskGraph is in ${graph.current_phase}`);
  }
  const manifested = parseManifestedTaskGraph(graph);
  if (!manifested.ok) return manifested;
  const raises = graph.completion_time_limits ?? [];
  const check = limitedCheck(manifested.value.verification_manifest.projectChecks, raises, request.checkId);
  if (!check.ok) return check;
  if (request.to === check.value.timeoutMs) return parseOk(Object.freeze({ kind: "already-in-force", check: check.value }));
  if (graph.active_wave_completion_suite !== undefined) {
    return parseErr("the active Wave's completion suite is accepted under the present limits; raise a limit once a later run of the suite is stopped at it");
  }
  const raise = raiseOf(check.value, request);
  if (!raise.ok) return raise;
  return parseOk(Object.freeze({
    kind: "raised",
    graph: Object.freeze({ ...graph, completion_time_limits: Object.freeze([...raises, raise.value]) }),
    raise: raise.value,
  }));
}
