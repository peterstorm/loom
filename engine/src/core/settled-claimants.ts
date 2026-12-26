/**
 * What a completed Wave settled that a contract judges again (ADR-0196).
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
import { testcaseAnchors } from "./acceptance-contract/anchor-rule";
import { claims } from "./acceptance-contract/tasks";
import { repairByAddedTask, repairInWave } from "./file-repair";
import type { NonEmpty } from "./orchestration-contract/identity";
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
export type SettledScope = Readonly<{ task: Task; contract: string; scope: Extract<ConformanceScope, { kind: "owed" }> }>;

/** Every settled Task that owes a `revised` contract conformance, narrowed to that contract. */
export function settledScopes(graph: TaskGraph): readonly SettledScope[] {
  const revised = (graph.acceptance_contracts ?? []).filter(({ freeze }) => freeze.state === "revised");
  return revised.flatMap((contract) => settledTasks(graph).flatMap((task): readonly SettledScope[] => {
    const scope = conformanceScope(graph, task);
    if (scope.kind === "not-owed" || !scope.contracts.some(({ id }) => id === contract.id)) return [];
    const bindings = scope.bindings.filter((binding) => binding.contract === contract.id);
    return [Object.freeze({ task, contract: contract.id, scope: Object.freeze({ ...scope, contracts: Object.freeze([contract] as const), bindings }) })];
  }));
}

/** One settled file that breaks a revised contract's types. */
export type SettledBreach = Readonly<{ contract: string; taskId: string; wave: number; path: string; violations: NonEmpty<ConformanceViolation> }>;

/** The breaches `conformance`, the verdict over `settled`'s files, holds. */
export const settledBreaches = ({ task, contract }: SettledScope, conformance: ContractConformance): readonly SettledBreach[] =>
  match(conformance)
    .with({ kind: "not-owed" }, () => [])
    .with({ kind: "judged" }, ({ violations }) =>
      [...violations].map(([path, found]) => Object.freeze({ contract, taskId: task.id, wave: task.wave, path, violations: found })))
    .exhaustive();

/** How the current Wave changes `file`, which an earlier Wave settled. */
const settledRepair = (graph: TaskGraph, settledIn: number, file: string): string => {
  const wave = graph.current_wave ?? settledIn;
  return repairInWave(graph, wave, file) ?? repairByAddedTask(graph, wave, file);
};

/** One line per breached file, with its repair. Of the Tasks that settled one file, the last is named. */
export function settledBreachLines(graph: TaskGraph, breaches: readonly SettledBreach[]): readonly string[] {
  const last = new Map(breaches.map((breach) => [`${breach.contract} ${breach.path}`, breach]));
  return [...last.values()].map(({ contract, taskId, wave, path, violations }) =>
    `${contract}: ${renderConformanceViolations(path, violations)} (settled by ${taskId} in Wave ${wave}): ${settledRepair(graph, wave, path)}`);
}

/** The anchors the failing testcases of `failure` decide. */
const failingAnchors = (contract: AcceptanceContract, failure: Extract<AcceptanceFailure, { kind: "acceptance-not-green" }>): readonly string[] =>
  failure.testcases.flatMap(({ file, name }) =>
    testcaseAnchors(name, contract.acceptance.find(({ path }) => path === file)?.anchors ?? []));

/**
 * Who settled what the failing acceptance testcases of `failures` ask for: one
 * line per Task of a completed Wave that claimed one of their anchors, with the
 * repair of each of its files. Which file must change is the operator's to say.
 */
export function settledClaimantLines(graph: TaskGraph, failures: readonly AcceptanceFailure[]): readonly string[] {
  return failures.flatMap((failure) => {
    const contract = (graph.acceptance_contracts ?? []).find(({ id }) => id === failure.contract);
    if (failure.kind !== "acceptance-not-green" || contract === undefined) return [];
    const anchors = failingAnchors(contract, failure);
    return settledTasks(graph).filter((task) => claims(contract, task, anchors)).map((task) =>
      `${contract.id}: ${task.id} claimed it in completed Wave ${task.wave}. Abandon this Wave Gate run, then change the file that is wrong: ` +
      productionFiles(graph, task).map((file) => `${file}: ${settledRepair(graph, task.wave, file)}`).join("; "));
  });
}
