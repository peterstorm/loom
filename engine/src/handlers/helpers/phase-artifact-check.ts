/**
 * What a later phase would refuse about a phase's artifact, asked when the
 * phase ends (ADR-0202). Each check is the later phase's own parser over the
 * artifact's bytes, never a second rule: population's Spec Index for a spec,
 * the Task-free half of the plan binding check for a plan.
 *
 * Shell: every path is read against the project that owns the TaskGraph.
 */

import { isAbsolute, join } from "node:path";
import {
  parsePhaseArtifact,
  phaseArtifactUpdates,
  writtenPlans,
  type PhaseArtifactUpdates,
  type ProjectRelativePath,
  type SpecArtifactDirectory,
} from "../../core/phase-artifact-paths";
import { specIndexUnavailableMessage } from "../../core/requirement-coverage";
import { projectSpecBytes } from "../../orchestration/spec-index-observation";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { checkPlanDeclarations, modelBindingDepsAt } from "./validate-model-bindings";

/**
 * Resolve a stored artifact path against the boundary that owns the TaskGraph.
 *
 * Artifacts are stored project-relative; the probe base is the project root
 * derived from the graph's own location, never `process.cwd()` — the
 * orchestrator may be rooted in a different checkout than the run it advances.
 * Absolute paths (test fixtures, session-pointer targets) pass through untouched.
 */
export function withinBoundary(path: string, baseDir: string): string {
  return isAbsolute(path) ? path : join(baseDir, path);
}

/** ENOENT is absence and a directory is not a document; every other
 * readability failure reaches the diagnostic boundary. The anchored reader
 * rejects leaf and ancestor symlinks, so lexical containment cannot import
 * bytes from outside the project boundary. */
export function phaseArtifactExists(path: string, baseDir: string): boolean {
  try {
    readRunBytesNoFollow(withinBoundary(path, baseDir));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") return false;
    throw new Error(
      `cannot access phase artifact ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * The plans a phase end knows of. `observed`: the recorded plan and those this
 * agent wrote, as far as they are still on disk. That is not every plan of the
 * run: one an earlier agent left behind without its being recorded is unknown
 * here. `not-observed`: no agent's writes were read, so nothing can be said
 * about a second plan.
 */
export type ObservedPlans =
  | Readonly<{ kind: "observed"; plans: readonly ProjectRelativePath[] }>
  | Readonly<{ kind: "not-observed" }>;

/** What a phase agent's writes left: the artifact fields to record, and the plans seen on disk. */
export type LeftArtifacts = Readonly<{ updates: PhaseArtifactUpdates; plans: ObservedPlans }>;

/** What is known when the agent's writes cannot be read: nothing to record, and no plan looked for. */
export const NOTHING_OBSERVED: LeftArtifacts = Object.freeze({
  updates: Object.freeze({}),
  plans: Object.freeze({ kind: "not-observed" }),
});

/**
 * The artifacts on disk among the agent's writes and the recorded plan. A file
 * written and then deleted or renamed is not left behind, and a recorded plan
 * that is gone gives way to the written one. Classification precedes every
 * probe, so an out-of-scope path is never read.
 */
export function observeLeftArtifacts(
  writtenPaths: readonly string[],
  recordedPlan: string | null,
  specDir: SpecArtifactDirectory,
  baseDir: string,
): LeftArtifacts {
  const left = [...(recordedPlan === null ? [] : [recordedPlan]), ...writtenPaths].filter((path) => {
    const artifact = parsePhaseArtifact(path, specDir, baseDir);
    return artifact !== null && phaseArtifactExists(artifact.path, baseDir);
  });
  return Object.freeze({
    updates: phaseArtifactUpdates(left, specDir, baseDir),
    plans: Object.freeze({ kind: "observed", plans: writtenPlans(left, specDir, baseDir) }),
  });
}

/** Why population would refuse the spec at `path`, or null. Throws when it cannot be read. */
export function specArtifactDefect(path: string, baseDir: string): string | null {
  const index = projectSpecBytes(path, readRunBytesNoFollow(withinBoundary(path, baseDir)));
  return index.kind === "indexed" ? null : specIndexUnavailableMessage(index.reason);
}

/** Every defect decompose would refuse the plan at `path` for whatever its Tasks, or null. */
export function planArtifactDefect(path: string, baseDir: string): string | null {
  const defects = checkPlanDeclarations(path, modelBindingDepsAt(baseDir));
  return defects.length === 0 ? null : `plan ${path} is refused:\n${defects.map((defect) => `- ${defect}`).join("\n")}`;
}
