/**
 * The project that owns one TaskGraph, observed once and handed on as a value.
 *
 * A graph records its plan and spec relative to its project. The manifest,
 * the proof boundary and the files its Tasks declare are that project's too.
 * A shell that reads more than one of them observes the project here, once,
 * and derives every read from the value, so one decision never pairs two
 * repositories. The process's directory and `CLAUDE_PROJECT_DIR` name no
 * graph's project and are never consulted (loom#484).
 */

import { resolve } from "node:path";
import { observeResolvedTaskGraphProjectBoundary, type ResolvedTaskGraphProjectBoundary } from "../config";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import type { GitSpawn } from "../utils/git-execution-policy";

/**
 * One TaskGraph's project: the Git repository holding the State File, or,
 * outside any repository, the directory its State File layout names.
 */
export type GraphProject = ResolvedTaskGraphProjectBoundary & Readonly<{ statePath: string }>;

/** The project, or why it cannot be known. */
export type GraphProjectObservation = DomainResult<GraphProject, string>;

/** Observe the project of the TaskGraph at `statePath`. Never throws. `git` is the port tests script. */
export function observeGraphProject(statePath: string, git?: GitSpawn): GraphProjectObservation {
  const boundary = observeResolvedTaskGraphProjectBoundary(statePath, git);
  return boundary.ok
    ? success(Object.freeze({ ...boundary.value, statePath }))
    : failure(`the project of the TaskGraph ${statePath} cannot be determined: ${boundary.error}`);
}

/** The project of the TaskGraph at `statePath`, for a shell whose refusals are thrown. Throws the refusal when it cannot be known. */
export function requireGraphProject(statePath: string): GraphProject {
  const project = observeGraphProject(statePath);
  if (!project.ok) throw new Error(project.error);
  return project.value;
}

/** Where a path the graph records is: a relative one under the project's root, an absolute one as named. */
export const locateInProject = (project: Readonly<{ root: string }>, path: string): string => resolve(project.root, path);
