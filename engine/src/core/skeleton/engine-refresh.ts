/**
 * The decisions of `helper orchestration refresh-skeletons` (ADR-0138): when
 * an engine refresh may run, which of its writes the locked update records,
 * and what the operator is told. The shell step that observes and writes is
 * `orchestration/skeleton-engine-refresh.ts`; the per-record step is
 * `planEngineRefresh` (`refresh-plan.ts`). Pure.
 */

import { match } from "ts-pattern";
import { canonicalStructuralEquals } from "../orchestration-contract";
import { samePlanPath } from "../plan-path-match";
import type { TaskGraph } from "../../types";
import { renderLeftPreparedName, renderSkeletonProblem, type LeftPreparedName, type SkeletonProblem } from "./problems";
import { installSkeletonRecords } from "./records";
import type { EngineRefreshHold } from "./refresh-plan";
import type { SkeletonRecord } from "./types";

/** What the refresh did at one recorded skeleton. `before` is the record it acted on. */
export type EngineRefreshOutcome =
  | Readonly<{ kind: "refreshed"; before: SkeletonRecord; after: SkeletonRecord }>
  | Readonly<{ kind: "re-recorded"; before: SkeletonRecord; after: SkeletonRecord }>
  | Readonly<{ kind: "current"; record: SkeletonRecord }>
  | Readonly<{ kind: "held"; record: SkeletonRecord; reason: EngineRefreshHold }>;

/** Every record's outcome in record order, every problem that kept a skeleton from being refreshed, and every prepared name a write left. */
export type EngineRefresh = Readonly<{
  outcomes: readonly EngineRefreshOutcome[];
  problems: readonly SkeletonProblem[];
  leftovers: readonly LeftPreparedName[];
}>;

/**
 * Why a refresh may not run now, or null. A live Wave Gate run reviews the
 * workspace as it was when the run started; rewriting a skeleton under it
 * would change what its checks ran against.
 */
export function engineRefreshRefusal(graph: TaskGraph): string | null {
  const active = graph.active_wave_gate;
  if (active === undefined || active.terminalOutcome !== null) return null;
  return `Wave Gate run ${active.runId} is live and its checks ran against the skeletons as they are; ` +
    "abandon it with helper orchestration abandon, run refresh-skeletons, then start a fresh Wave Gate";
}

/** The records the locked update installs, and the paths whose record changed after they were observed. */
export type EngineRefreshInstall = Readonly<{
  records: readonly SkeletonRecord[];
  installed: readonly SkeletonRecord[];
  superseded: readonly string[];
}>;

/**
 * The skeleton records after the refresh: each written or adopted record
 * replaces the one it was planned from, but only while the locked record at
 * its path is still that one. A record that changed meanwhile is kept and its
 * path named; the bytes written there are canonical, so content-addressed
 * recognition still adopts them.
 */
export function installEngineRefresh(current: readonly SkeletonRecord[], outcomes: readonly EngineRefreshOutcome[]): EngineRefreshInstall {
  const writes = outcomes.flatMap((outcome) => (outcome.kind === "refreshed" || outcome.kind === "re-recorded" ? [outcome] : []));
  const unchanged = (before: SkeletonRecord): boolean =>
    current.some((record) => samePlanPath(record.path, before.path) && canonicalStructuralEquals(record, before));
  const installed = writes.filter(({ before }) => unchanged(before)).map(({ after }) => after);
  return Object.freeze({
    records: installed.length === 0 ? current : installSkeletonRecords(current, installed),
    installed: Object.freeze(installed),
    superseded: Object.freeze(writes.filter(({ before }) => !unchanged(before)).map(({ before }) => before.path)),
  });
}

const HOLD_TEXT: Readonly<Record<EngineRefreshHold, string>> = Object.freeze({
  absent: "the file is gone; the next registration of its Task writes it",
  modified: "it holds edited bytes, which the engine never writes over",
  unresolved: "its binding has no canonical skeleton under the types file as it is now",
  "types-changed": "its types file changed since it was written; the contract stop, a Contract Revision or its Task's registration follows that change",
});

/** The line an outcome prints; a current skeleton prints none. */
const outcomeLines = (outcome: EngineRefreshOutcome): readonly string[] =>
  match(outcome)
    .with({ kind: "refreshed" }, ({ after }) => [`refreshed ${after.path} (${after.contract}): rewritten in the running engine's canonical bytes`])
    .with({ kind: "re-recorded" }, ({ after }) => [`re-recorded ${after.path} (${after.contract}): it already held the running engine's canonical bytes`])
    .with({ kind: "held" }, ({ record, reason }) => [`held ${record.path} (${record.contract}): ${HOLD_TEXT[reason]}`])
    .with({ kind: "current" }, () => [])
    .exhaustive();

/** What the operation prints: one line per skeleton it wrote, adopted or held, every problem and note, then the tally. */
export function renderEngineRefresh(refresh: EngineRefresh, install: EngineRefreshInstall): string {
  const count = (kind: EngineRefreshOutcome["kind"]): number => refresh.outcomes.filter((outcome) => outcome.kind === kind).length;
  const lines = [
    ...refresh.outcomes.flatMap(outcomeLines),
    ...install.superseded.map((path) => `not recorded ${path}: its record changed while the refresh ran; its canonical bytes are recognized by content`),
    ...refresh.problems.map((problem) => `problem: ${renderSkeletonProblem(problem)}`),
    ...refresh.leftovers.map((leftover) => `note: ${renderLeftPreparedName(leftover)}`),
    `${count("refreshed")} refreshed, ${count("re-recorded")} re-recorded, ${count("current")} already current, ${count("held")} held` +
      (refresh.problems.length === 0 ? "." : `, ${refresh.problems.length} not refreshed (see the problems above).`),
  ];
  return `${lines.join("\n")}\n`;
}
