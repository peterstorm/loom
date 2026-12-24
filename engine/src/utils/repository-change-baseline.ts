/**
 * The repository change baseline: the `repository-change` digest scheme
 * (`file\0<mode>\0<bytes>` or `symlink\0<target>`) over every Git-dirty path,
 * captured before an implementation attempt and compared after it.
 */
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import {
  REPOSITORY_CHANGE_BASELINE,
  changedDeclaredArtifacts,
  restrictedArtifactBaseline,
  type ArtifactBaseline,
  type ArtifactSnapshot,
  type DeclaredArtifactBaseline,
} from "../core/artifact-baseline";
import { sha256Bytes } from "../core/digest";
import { isInAgentWorktree } from "../core/engine-owned-paths";
import { changedPaths } from "./git";
import type { ResolvedBaseDirectory } from "./no-follow-fs";
import { canonicalRepositoryPaths, inspectRepositoryPath } from "./repository-path";

type RepositoryChangeBaseline = ArtifactBaseline<"repository-change">;

/** Git-visible tracked and untracked paths whose worktree/index state differs
 * from HEAD. Ignored files are deliberately outside Loom's review/lint scope.
 * An agent's worktree is left out whatever Git says of it: Claude Code makes one
 * a moment before Loom has Git ignore it, and a sibling may be spawned then.
 * Each source runs on the route `changedPathListing` (utils/git.ts) classifies
 * it for, so no clean filter executes while the paths are named. Git answers
 * relative to the root it ran in, so the one repository-path entry point
 * parses them against the resolved root without probing any of them. */
export function repositoryChangedPaths(root: ResolvedBaseDirectory): readonly string[] {
  const changed = [
    ...changedPaths(root, "worktree"),
    ...changedPaths(root, "index"),
    ...changedPaths(root, "untracked"),
  ].filter((path) => !isInAgentWorktree(path));
  return Object.freeze([...canonicalRepositoryPaths(root, changed, "repository change baseline")].sort());
}

function snapshotRepositoryArtifact(root: ResolvedBaseDirectory, artifact: string): ArtifactSnapshot {
  const inspected = inspectRepositoryPath(root, artifact, "repository change", {
    allowLeafSymlink: true,
  });
  if (!inspected.exists) return Object.freeze({ kind: "missing" });
  const digest = (bytes: Buffer): ArtifactSnapshot => Object.freeze({ kind: "sha256", digest: sha256Bytes(bytes) });
  const stat = lstatSync(inspected.absolute);
  if (stat.isSymbolicLink()) return digest(Buffer.from(`symlink\0${readlinkSync(inspected.absolute)}`, "utf-8"));
  if (stat.isFile()) {
    return digest(Buffer.concat([Buffer.from(`file\0${stat.mode & 0o777}\0`, "utf-8"), readFileSync(inspected.absolute)]));
  }
  throw new Error(`repository change must be a file or leaf symlink: ${artifact}`);
}

function captureRepositoryArtifacts(root: ResolvedBaseDirectory, artifacts: readonly string[]): RepositoryChangeBaseline {
  const captured = REPOSITORY_CHANGE_BASELINE.capture(artifacts,
    (artifact) => snapshotRepositoryArtifact(root, artifact), "repository change baseline");
  if (!captured.ok) throw new Error(captured.errors.join("; "));
  return captured.value;
}

/** Compact repository boundary captured before an implementation attempt.
 * Clean tracked paths need no stored hash: if they become dirty, their entry in
 * repositoryChangedPaths is itself proof that this attempt changed them. */
export function captureRepositoryChangeBaseline(root: ResolvedBaseDirectory): RepositoryChangeBaseline {
  return captureRepositoryArtifacts(root, repositoryChangedPaths(root));
}

/** Detect every Git-visible path whose state changed after a compact repository
 * boundary. Symmetric-difference paths became dirty or clean; paths dirty at
 * both observations are compared by exact bytes. */
export function changedRepositoryArtifactsSince(
  root: ResolvedBaseDirectory,
  baseline: readonly DeclaredArtifactBaseline[] | undefined,
): readonly string[] {
  if (baseline === undefined) {
    throw new Error("No implementation-attempt repository baseline is available");
  }
  const parsed = REPOSITORY_CHANGE_BASELINE.parse(baseline, "repository baseline");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const currentPaths = repositoryChangedPaths(root);
  const baselinePaths = new Set<string>(parsed.value.map(({ artifact }) => artifact));
  const currentSet = new Set(currentPaths);
  const sharedBaseline = restrictedArtifactBaseline(parsed.value, (artifact) => currentSet.has(artifact));
  const sharedCurrent = captureRepositoryArtifacts(root, sharedBaseline.map(({ artifact }) => artifact));
  const compared = changedDeclaredArtifacts(sharedBaseline, sharedCurrent);
  if (!compared.ok) throw new Error(compared.errors.join("; "));
  const changed = new Set<string>(compared.value);
  for (const path of baselinePaths) {
    if (!currentSet.has(path)) changed.add(path);
  }
  for (const path of currentPaths) {
    if (!baselinePaths.has(path)) changed.add(path);
  }
  return Object.freeze([...changed].sort());
}
