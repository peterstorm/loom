/**
 * Population authority: what decompose admission and population observe of
 * the repository before they read a payload: the canonical Git root and the
 * frozen verification manifest (its test-file classification among it).
 *
 * Shell module, shared by populate-task-graph and the decompose capture at
 * SubagentStop, so both admit a decomposition under the same observation.
 */

import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CANONICAL_TASK_GRAPH_LOCATIONS_TEXT, projectRootOfCanonicalStatePath } from "../../core/engine-owned-paths";
import {
  VERIFICATION_MANIFEST_SOURCE_PATH,
  defaultVerificationManifest,
  freezeVerificationManifest,
  isolatingAttemptsByDefault,
  type I6EraVerificationManifest,
} from "../../core/verification-manifest";
import type { WorktreesDefault } from "../../core/attempt-worktrees-setting";
import { observeWorktreesDefault } from "../../orchestration/attempt-worktrees-default";
import { frozenReportPaths } from "../../core/verification-manifest-install";
import { reportPathsRefusal } from "../../orchestration/manifest-report-paths";
import { readRunBytesNoFollow, resolveNamedBaseDirectory, type ResolvedBaseDirectory } from "../../utils/no-follow-fs";
import { runGit } from "../../utils/git-execution-policy";

type PreparedManifest =
  | Readonly<{ ok: true; value: I6EraVerificationManifest }>
  | Readonly<{ ok: false; error: string }>;

type ResolvedProjectRoot =
  | Readonly<{ ok: true; value: string }>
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

function projectRootFromCanonicalStatePath(statePath: string): ResolvedProjectRoot {
  const projectRoot = projectRootOfCanonicalStatePath(resolve(statePath));
  return projectRoot !== null
    ? { ok: true, value: projectRoot }
    : {
        ok: false,
        error:
          `cannot derive verification manifest authority from non-canonical State File path ${statePath}; ` +
          `expected ${CANONICAL_TASK_GRAPH_LOCATIONS_TEXT}`,
      };
}

export type CanonicalGitRootObservation =
  | Readonly<{ kind: "repository"; root: ResolvedBaseDirectory }>
  | Readonly<{ kind: "not-a-repository"; cause: string }>
  | Readonly<{ kind: "unavailable"; cause: string }>;

function gitFailureCause(error: unknown): string {
  if (typeof error !== "object" || error === null) return String(error);
  const detail = error as {
    code?: unknown;
    status?: unknown;
    signal?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  const facts = [
    typeof detail.code === "string" ? detail.code : null,
    typeof detail.status === "number" ? `exit ${detail.status}` : null,
    typeof detail.signal === "string" ? `signal ${detail.signal}` : null,
    detail.stderr === undefined ? null : String(detail.stderr).trim(),
    typeof detail.message === "string" ? detail.message : null,
  ].filter((fact): fact is string => fact !== null && fact !== "");
  return facts.join(": ") || "unknown git failure";
}

function canonicalGitRoot(): CanonicalGitRootObservation {
  const candidate = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  try {
    const output = runGit(["rev-parse", "--show-toplevel"], { output: "text", cwd: candidate }).trim();
    if (output === "" || !isAbsolute(output) || resolve(output) !== output) {
      return {
        kind: "unavailable",
        cause: `git returned an invalid repository root from ${candidate}: ${JSON.stringify(output)}`,
      };
    }
    // Git's answer is parsed through the one resolved-base seam (ADR-0116).
    const root = resolveNamedBaseDirectory(output, "Git's repository root");
    return root.ok ? { kind: "repository", root: root.value } : { kind: "unavailable", cause: root.error.reason };
  } catch (error) {
    const cause = gitFailureCause(error);
    const stderr = typeof error === "object" && error !== null && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "")
      : "";
    return /fatal: not a git repository(?: \([^\n]*\))?/i.test(stderr)
      ? { kind: "not-a-repository", cause }
      : { kind: "unavailable", cause };
  }
}

function resolveManifestProjectRoot(
  statePath: string,
  repositoryRoot: CanonicalGitRootObservation,
): ResolvedProjectRoot {
  if (repositoryRoot.kind === "not-a-repository") return projectRootFromCanonicalStatePath(statePath);
  return repositoryRoot.kind === "repository"
    ? { ok: true, value: repositoryRoot.root }
    : {
        ok: false,
        error: `cannot resolve Git repository root for verification manifest authority: ${repositoryRoot.cause}`,
      };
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

/** What admission and population observe of the repository, once, before reading a payload. */
export type PopulationAuthority = Readonly<{
  repositoryRoot: CanonicalGitRootObservation;
  /** The project root the manifest was read from and the pinning scan reads. */
  projectRoot: string;
  manifest: I6EraVerificationManifest;
  /** What the project got because it declares nothing about it; null when it does. */
  worktreesDefault: WorktreesDefault | null;
}>;

export type PopulationAuthorityObservation =
  | Readonly<{ ok: true; value: PopulationAuthority }>
  | Readonly<{ ok: false; error: string }>;

/** Observe the repository root and the frozen verification manifest for the TaskGraph at `statePath`. */
export function observePopulationAuthority(statePath: string): PopulationAuthorityObservation {
  const repositoryRoot = canonicalGitRoot();
  const projectRoot = resolveManifestProjectRoot(statePath, repositoryRoot);
  if (!projectRoot.ok) return { ok: false, error: `Verification manifest authority unavailable: ${projectRoot.error}` };
  const manifest = prepareVerificationManifest(projectRoot.value);
  if (!manifest.ok) return { ok: false, error: `Verification manifest authority unavailable: ${manifest.error}` };
  // Outside a repository no Git change is observed, so a report cannot be read as one.
  const refusal = repositoryRoot.kind === "repository"
    ? reportPathsRefusal(repositoryRoot.root, frozenReportPaths(manifest.value))
    : null;
  if (refusal !== null) return { ok: false, error: `Verification manifest authority unavailable: ${refusal}` };
  const worktreesDefault = manifest.value.attemptWorktrees === undefined ? observeWorktreesDefault(statePath) : null;
  return {
    ok: true,
    value: Object.freeze({
      repositoryRoot,
      projectRoot: projectRoot.value,
      manifest: worktreesDefault?.use === "on" ? isolatingAttemptsByDefault(manifest.value) : manifest.value,
      worktreesDefault,
    }),
  };
}
