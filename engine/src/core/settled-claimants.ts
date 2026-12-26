/**
 * What a completed Wave settled that a contract judges again (ADR-0197).
 *
 * A Contract Revision changes bytes that Tasks of completed Waves were judged
 * by. Their acceptance testcases are due, so the next Wave Gate runs them
 * against the new bytes. Conformance to the types file is judged only when a
 * Task settles, so the gate asks it again here, for each settled file, until
 * it freezes the revised contract.
 *
 * A completed Wave stays closed: each repair named here is by a Task of the
 * current Wave.
 *
 * Pure: the shell reads the files and judges each scope.
 */

import { match } from "ts-pattern";
import type { Task, TaskGraph } from "../types";
import type { AcceptanceContract, AcceptanceFailure } from "./acceptance-contract";
import { decidedAnchors } from "./acceptance-contract/gate";
import { claims } from "./acceptance-contract/tasks";
import { repairByAddedTask, repairInWave } from "./file-repair";
import type { NonEmpty } from "./orchestration-contract/identity";
import { normalizePlanPath } from "./plan-path-match";
import { renderConformanceViolations } from "./skeleton/conformance";
import { productionFiles } from "./skeleton/graph-view";
import { conformanceScope, type ConformanceScope } from "./skeleton/scope";
import type { ConformanceViolation, ContractConformance } from "./skeleton/types";

/** The Tasks of `graph`'s completed Waves, in roster order. */
export function settledTasks(graph: Pick<TaskGraph, "tasks" | "wave_gate_history">): readonly Task[] {
  const completed = new Set((graph.wave_gate_history ?? []).map(({ wave }) => wave));
  return graph.tasks.filter((task) => completed.has(task.wave));
}

/** One settled Task's files as one revised contract judges them. */
export type SettledScope = Readonly<{
  task: Task;
  /** What the Task owes that contract, the only one `scope.contracts` holds. */
  scope: Extract<ConformanceScope, { kind: "owed" }>;
}>;

/** Every settled Task that owes a `revised` contract conformance, once for each such contract. */
export function settledScopes(graph: TaskGraph): readonly SettledScope[] {
  const revised = (graph.acceptance_contracts ?? []).filter(({ freeze }) => freeze.state === "revised");
  return revised.flatMap((contract) => settledTasks(graph).flatMap((task): readonly SettledScope[] => {
    const scope = conformanceScope(graph, task, [contract]);
    return scope.kind === "not-owed" ? [] : [Object.freeze({ task, scope })];
  }));
}

/** One settled file that breaks a revised contract's types. */
export type SettledBreach = Readonly<{ contract: AcceptanceContract; task: Task; path: string; violations: NonEmpty<ConformanceViolation> }>;

/** The breaches `conformance`, the verdict over the settled scope's files, holds. */
export const settledBreaches = ({ task, scope: { contracts: [contract] } }: SettledScope, conformance: ContractConformance): readonly SettledBreach[] =>
  match(conformance)
    .with({ kind: "not-owed" }, () => [])
    .with({ kind: "judged" }, ({ violations }) => [...violations].map(([path, found]) => Object.freeze({ contract, task, path, violations: found })))
    .exhaustive();

/** How the current Wave changes `file`, which an earlier Wave settled. */
const settledRepair = (graph: TaskGraph, settledIn: number, file: string): string => {
  const wave = graph.current_wave ?? settledIn;
  return repairInWave(graph, wave, file) ?? repairByAddedTask(graph, wave, file);
};

/** One line per file and contract it breaches, with its repair. Of the Tasks that settled one file, the last is named. */
export function settledBreachLines(graph: TaskGraph, breaches: readonly SettledBreach[]): readonly string[] {
  const last = new Map(breaches.map((breach) => [`${breach.contract.id} ${normalizePlanPath(breach.path)}`, breach]));
  return [...last.values()].map(({ contract, task, path, violations }) =>
    `${contract.id}: ${renderConformanceViolations(path, violations)} (settled by ${task.id} in Wave ${task.wave}): ${settledRepair(graph, task.wave, path)}`);
}

/** Whether the files completed Waves settled conform to the contracts revised since; `unobservable` is no verdict. */
export type SettledConformance =
  | Readonly<{ kind: "clear" }>
  | Readonly<{ kind: "breached"; lines: NonEmpty<string> }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

const breachedProblem = (lines: NonEmpty<string>): string =>
  `code of completed Waves breaks a contract revised since, so the revision cannot be frozen:\n${lines.map((line) => `  - ${line}`).join("\n")}`;

const unobservableProblem = (reason: string): string =>
  `the files completed Waves settled could not be judged against the revised contracts: ${reason}`;

/** Why the revised contracts cannot be frozen yet, or null when `found` is clear. */
export const settledConformanceProblem = (found: SettledConformance): string | null =>
  match(found)
    .with({ kind: "clear" }, () => null)
    .with({ kind: "breached" }, ({ lines }) => breachedProblem(lines))
    .with({ kind: "unobservable" }, ({ reason }) => unobservableProblem(reason))
    .exhaustive();

/** How a verdict that is not clear blocks the completion suite of a live Wave Gate run. */
export type SettledSuiteBlock = Readonly<{ category: "artifact" | "infrastructure"; message: string }>;

/** What `found` blocks a suite with, and what the live run asks of the operator before the cause can be repaired. Null when clear. */
export const settledSuiteBlock = (found: SettledConformance): SettledSuiteBlock | null =>
  match(found)
    .returnType<SettledSuiteBlock | null>()
    .with({ kind: "clear" }, () => null)
    .with({ kind: "breached" }, ({ lines }) => Object.freeze({
      category: "artifact",
      message: `${breachedProblem(lines)}\nAbandon this Wave Gate run first; no command above is accepted while it is live.`,
    }))
    .with({ kind: "unobservable" }, ({ reason }) => Object.freeze({
      category: "infrastructure",
      message: `${unobservableProblem(reason)}\nResume this Wave Gate run once they can be judged. If a contract's own file is the cause, ` +
        "abandon the run first: `helper revise-contract` is refused while it is live.",
    }))
    .exhaustive();

/** How the current Wave changes what `task` settled. */
function claimantRepair(graph: TaskGraph, task: Task): string {
  const files = productionFiles(graph, task);
  return files.length === 0
    ? "add a Task for the file that is wrong; this one lists no production file"
    : `change the file that is wrong: ${files.map((file) => `${file}: ${settledRepair(graph, task.wave, file)}`).join("; ")}`;
}

/**
 * Who settled what the failing acceptance testcases of `failures` ask for: one
 * line per Task of a completed Wave that claimed one of their anchors, with the
 * repair of each of its production files; a test file is not offered. Which file
 * must change is the operator's to say.
 */
export function settledClaimantLines(graph: TaskGraph, failures: readonly AcceptanceFailure[]): readonly string[] {
  return failures.flatMap((failure) => {
    const contract = (graph.acceptance_contracts ?? []).find(({ id }) => id === failure.contract);
    if (failure.kind !== "acceptance-not-green" || contract === undefined) return [];
    const anchors = failure.testcases.flatMap((testcase) => decidedAnchors(contract.acceptance, testcase));
    return settledTasks(graph).filter((task) => claims(contract, task, anchors)).map((task) =>
      `${contract.id}: ${task.id} claimed it in completed Wave ${task.wave}. Abandon this Wave Gate run, then ${claimantRepair(graph, task)}`);
  });
}
