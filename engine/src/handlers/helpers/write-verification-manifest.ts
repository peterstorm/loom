import { CANONICAL_TASK_GRAPH_LOCATIONS_TEXT, projectRootOfCanonicalStatePath } from "../../core/engine-owned-paths";
import { existsSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { match } from "ts-pattern";
import { governingTaskGraph } from "../../config";
import { VERIFICATION_MANIFEST_SOURCE_PATH } from "../../core/verification-manifest";
import {
  canonicalizeManifestSource,
  manifestReportPaths,
  parseManifestInstallArgs,
  planManifestInstall,
  unresolvedExecutablesWarning,
  type CanonicalManifest,
} from "../../core/verification-manifest-install";
import { reportPathsRefusal } from "../../orchestration/manifest-report-paths";
import {
  ensureDirectoryNoFollow,
  publishStagedRunFile,
  readRunFileNoFollow,
  removeRunFileNoFollow,
  writeRunFileExclusiveNoFollow,
} from "../../utils/no-follow-fs";
import { describeCause } from "../../utils/describe-cause";
import { resolveCanonicalGitRepositoryRoot } from "../../utils/workspace-digest";
import { StateManager } from "../../state-manager";
import type { HookHandler, HookResult } from "../../types";

type ProjectRootResult =
  | Readonly<{ ok: true; value: string }>
  | Readonly<{ ok: false; error: string }>;

function projectRootFromStatePath(statePath: string): ProjectRootResult {
  const projectRoot = projectRootOfCanonicalStatePath(resolve(statePath));
  return projectRoot !== null
    ? { ok: true, value: projectRoot }
    : {
        ok: false,
        error:
          `cannot derive verification manifest target from non-canonical State File path ${statePath}; ` +
          `expected ${CANONICAL_TASK_GRAPH_LOCATIONS_TEXT}`,
      };
}

/**
 * The project the manifest belongs to, or why none may be written. A governing
 * TaskGraph names its own project and refuses once Tasks have frozen the
 * manifest. Without one nothing has frozen anything, and the project is the Git
 * repository the command runs in: that is how a project that is only reviewed
 * gets the check its critical repairs need (ADR-0224).
 */
function installableProjectRoot(): ProjectRootResult {
  const statePath = governingTaskGraph();
  if (statePath === null) {
    const root = resolveCanonicalGitRepositoryRoot(process.cwd());
    return root.ok
      ? { ok: true, value: root.value }
      : { ok: false, error: "write-verification-manifest: no TaskGraph governs this directory, and it is not inside a Git repository" };
  }
  let tasks: number;
  try {
    const manager = StateManager.fromPath(statePath);
    if (manager === null) return { ok: false, error: `No task graph at ${statePath}` };
    tasks = manager.load().tasks.length;
  } catch (cause) {
    return { ok: false, error: `Cannot read task graph at ${statePath}: ${describeCause(cause)}` };
  }
  return tasks === 0
    ? projectRootFromStatePath(statePath)
    : { ok: false, error: "Verification manifest authority is already frozen by task population; refusing mutation" };
}

/** The installed manifest's text, or null when none exists. Never follows a link. */
function readInstalled(target: string): string | null {
  try {
    return readRunFileNoFollow(target);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/**
 * Replace the manifest atomically: stage the canonical bytes in a fresh
 * sibling, then rename it over the target inside the same anchored directory,
 * so a reader sees the old authority or the new one, never a partial file.
 */
function replaceAtomically(target: string, manifest: CanonicalManifest): void {
  const staged = join(dirname(target), `.${basename(target)}.replace-${process.pid}`);
  writeRunFileExclusiveNoFollow(staged, manifest);
  try {
    publishStagedRunFile(staged, target);
  } catch (cause) {
    try {
      removeRunFileNoFollow(staged);
    } catch {
      // Report the publish failure, not the cleanup's: a leftover staged
      // sibling is inert, since population reads only the target path.
    }
    throw cause;
  }
}

const handler: HookHandler = async (stdin, args): Promise<HookResult> => {
  const mode = parseManifestInstallArgs(args);
  if (!mode.ok) return { kind: "error", message: `write-verification-manifest: ${mode.error}` };

  const projectRoot = installableProjectRoot();
  if (!projectRoot.ok) return { kind: "error", message: projectRoot.error };
  const candidate = canonicalizeManifestSource(stdin);
  if (!candidate.ok) return { kind: "error", message: `Invalid verification manifest: ${candidate.error}` };

  const refusal = reportPathsRefusal(projectRoot.value, manifestReportPaths(candidate.value));
  if (refusal !== null) return { kind: "error", message: `write-verification-manifest: ${refusal}` };

  const target = join(projectRoot.value, VERIFICATION_MANIFEST_SOURCE_PATH);
  // Surface a runner that cannot resolve now, not when the first Task runs it (loom#198, Cause 5);
  // printed only once the manifest is in place.
  const warning = unresolvedExecutablesWarning(candidate.value, (process.env.PATH ?? "").split(delimiter),
    ({ kind, path }) => existsSync(kind === "project" ? join(projectRoot.value, path) : path));
  const installed = (): HookResult => {
    if (warning !== null) process.stderr.write(`${warning}\n`);
    return { kind: "passthrough" };
  };
  try {
    ensureDirectoryNoFollow(dirname(target));
    const plan = planManifestInstall(
      readInstalled(target),
      candidate.value,
      mode.value,
      VERIFICATION_MANIFEST_SOURCE_PATH,
    );
    return match(plan)
      .with({ kind: "create" }, ({ manifest }): HookResult => {
        writeRunFileExclusiveNoFollow(target, manifest);
        return installed();
      })
      .with({ kind: "unchanged" }, (): HookResult => installed())
      .with({ kind: "replace" }, ({ manifest }): HookResult => {
        replaceAtomically(target, manifest);
        return installed();
      })
      .with({ kind: "refuse" }, ({ reason }): HookResult => ({ kind: "error", message: reason }))
      .exhaustive();
  } catch (cause) {
    return {
      kind: "error",
      message:
        `Cannot install ${VERIFICATION_MANIFEST_SOURCE_PATH}: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    };
  }
};

export default handler;
