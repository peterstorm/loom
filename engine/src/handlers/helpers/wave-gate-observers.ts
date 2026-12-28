/**
 * The filesystem observers the Wave Gate checks read through (`GateDeps` in
 * `core/wave-gate-checks`): the plan's executable models, Lifecycle Machine
 * artifact presence and the reviewed bytes, all in the graph's project
 * (loom#484). The registered Wave Gate program and `loom status` both inject
 * these, so they cannot judge different files; tests inject plain data instead.
 */

import { readFileSync, statSync } from "node:fs";
import { parsePlanModels } from "../../core/parse-plan-models";
import type { FilePresence, GateDeps, PlanModelsSource } from "../../core/wave-gate-checks";
import { locateInProject, type GraphProject, type GraphProjectObservation } from "../../orchestration/graph-project";
import type { Task } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { observeReviewedWorkspace } from "./reviewed-workspace";

/** The executable models of the plan recorded as `planFile`, or why it could not be read. */
function planModelsIn(project: GraphProject, planFile: string): PlanModelsSource {
  try {
    return { kind: "loaded", models: parsePlanModels(readFileSync(locateInProject(project, planFile), "utf-8")) };
  } catch (e) {
    // Carry the cause: ENOENT (typo'd path) and EACCES (permissions) demand
    // different operator responses — a bare "unreadable" hides which.
    return { kind: "unreadable", path: planFile, error: describeCause(e) };
  }
}

function inspectFilePresence(path: string): FilePresence {
  try {
    // Follow the final path component: lstat succeeds for a dangling symlink,
    // but a link with no reachable target is not a Lifecycle Machine artifact.
    statSync(path);
    return { ok: true, exists: true };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT"
      ? { ok: true, exists: false }
      : { ok: false, error: describeCause(error) };
  }
}

/** The gate deps that read the graph's project. */
export type GateObservers = Readonly<Required<Pick<GateDeps, "loadPlanModels" | "filePresence" | "reviewedWorkspace">>>;

/**
 * The observers of the graph whose project was observed as `project`. With no
 * known project none looks anywhere: the plan is unreadable, presence is
 * unavailable and the reviewed bytes throw, each with the cause, and the
 * checks fail closed on all three.
 */
export function gateObserversIn(project: GraphProjectObservation): GateObservers {
  return Object.freeze({
    reviewedWorkspace: (tasks: readonly Task[]) => {
      if (!project.ok) throw new Error(project.error);
      return observeReviewedWorkspace(tasks, project.value.root);
    },
    loadPlanModels: (planFile: string | null | undefined): PlanModelsSource => {
      if (typeof planFile !== "string" || planFile.trim().length === 0) return { kind: "none" };
      return project.ok ? planModelsIn(project.value, planFile) : { kind: "unreadable", path: planFile, error: project.error };
    },
    filePresence: (path: string): FilePresence =>
      project.ok ? inspectFilePresence(locateInProject(project.value, path)) : project,
  });
}
