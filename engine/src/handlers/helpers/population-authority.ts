/**
 * Population authority: the frozen verification manifest (its test-file
 * classification among it) that decompose admission and population take from
 * the graph's project before they read a payload. The project is given, so
 * the manifest is of the repository the plan was read in.
 *
 * Shell module, shared by populate-task-graph and the decompose capture at
 * SubagentStop, so both admit a decomposition under the same observation.
 */

import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CANONICAL_TASK_GRAPH_LOCATIONS_TEXT, projectRootOfCanonicalStatePath } from "../../core/engine-owned-paths";
import {
  VERIFICATION_MANIFEST_SOURCE_PATH,
  defaultVerificationManifest,
  freezeVerificationManifest,
  type I6EraVerificationManifest,
} from "../../core/verification-manifest";
import { frozenReportPaths } from "../../core/verification-manifest-install";
import { reportPathsRefusal } from "../../orchestration/manifest-report-paths";
import type { GraphProject } from "../../orchestration/graph-project";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";

type PreparedManifest =
  | Readonly<{ ok: true; value: I6EraVerificationManifest }>
  | Readonly<{ ok: false; error: string }>;

type ManifestFile =
  | Readonly<{ kind: "bytes"; value: Uint8Array }>
  | Readonly<{ kind: "default"; value: I6EraVerificationManifest }>
  | Readonly<{ kind: "error"; error: string }>;

function defaultManifestIfMissing(path: string, error: unknown): ManifestFile {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return { kind: "default", value: defaultVerificationManifest() };
  }
  return {
    kind: "error",
    error: `cannot inspect ${path}: ${error instanceof Error ? error.message : String(error)}`,
  };
}

function inspectManifestDirectory(manifestDirectory: string): ManifestFile | null {
  try {
    const directoryStat = lstatSync(manifestDirectory);
    return directoryStat.isDirectory() && !directoryStat.isSymbolicLink()
      ? null
      : { kind: "error", error: `${manifestDirectory} must be a regular non-symlink directory` };
  } catch (error) {
    return defaultManifestIfMissing(manifestDirectory, error);
  }
}

function readManifestFile(manifestPath: string): ManifestFile {
  try {
    const fileStat = lstatSync(manifestPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      return { kind: "error", error: `${manifestPath} must be a regular non-symlink file` };
    }
  } catch (error) {
    return defaultManifestIfMissing(manifestPath, error);
  }
  try {
    return { kind: "bytes", value: Uint8Array.from(readRunBytesNoFollow(manifestPath)) };
  } catch (error) {
    return {
      kind: "error",
      error: `cannot read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Why the project may not supply the manifest, or null. The manifest names
 * commands Loom will run. Outside a repository only the State File's place
 * says whose they are, so only a canonical place is taken.
 */
function manifestPlacementRefusal({ kind, statePath }: GraphProject): string | null {
  return kind === "git-repository" || projectRootOfCanonicalStatePath(resolve(statePath)) !== null
    ? null
    : `cannot derive verification manifest authority from non-canonical State File path ${statePath}; ` +
      `expected ${CANONICAL_TASK_GRAPH_LOCATIONS_TEXT}`;
}

/** The frozen verification manifest under the resolved project root, or the engine default when none is installed. */
function prepareVerificationManifest(projectRoot: string): PreparedManifest {
  const manifestDirectory = join(projectRoot, dirname(VERIFICATION_MANIFEST_SOURCE_PATH));
  const manifestPath = join(projectRoot, VERIFICATION_MANIFEST_SOURCE_PATH);
  const directoryProblem = inspectManifestDirectory(manifestDirectory);
  if (directoryProblem?.kind === "default") return { ok: true, value: directoryProblem.value };
  if (directoryProblem?.kind === "error") return { ok: false, error: directoryProblem.error };
  const file = readManifestFile(manifestPath);
  if (file.kind === "default") return { ok: true, value: file.value };
  if (file.kind === "error") return { ok: false, error: file.error };
  const parsed = freezeVerificationManifest(file.value);
  return parsed.ok
    ? { ok: true, value: parsed.value }
    : { ok: false, error: `${manifestPath} is invalid: ${parsed.error.errors.join("; ")}` };
}

/** The verification manifest admission and population of the graph in `project` run under, frozen from that project. */
export function observePopulationManifest(project: GraphProject): PreparedManifest {
  const unavailable = (cause: string): PreparedManifest => ({ ok: false, error: `Verification manifest authority unavailable: ${cause}` });
  const misplaced = manifestPlacementRefusal(project);
  if (misplaced !== null) return unavailable(misplaced);
  const manifest = prepareVerificationManifest(project.root);
  if (!manifest.ok) return unavailable(manifest.error);
  // Outside a repository no Git change is observed, so a report cannot be read as one.
  const refusal = project.kind === "git-repository"
    ? reportPathsRefusal(project.root, frozenReportPaths(manifest.value))
    : null;
  return refusal === null ? manifest : unavailable(refusal);
}
