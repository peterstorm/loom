/**
 * An attempt's base: what its declared paths held when it started (ADR-0167).
 *
 * It is one scope tree (`scope-tree-store.ts`) under a ref named after the
 * attempt, written once the worktree is ready and deleted once the attempt is
 * settled for good. Nothing else writes, reads or lists those refs.
 * `attemptTrees` is the one place that reads the base, the attempt's worktree
 * and the main tree together, for an installation and for a retry alike.
 */
import { lstatSync } from "node:fs";
import type { IsolatedCodeRoot } from "../attempt-workspace";
import type { AttemptTrees, DeclaredTree } from "../core/attempt-installation";
import type { AttemptGraph, AttemptName } from "../core/attempt-name";
import { attemptBaseRef, attemptOfBaseRef, graphBaseRefs } from "../core/attempt-worktree";
import type { DomainResult } from "../core/orchestration-contract";
import type { ScopeTreeFailure } from "../core/scope-tree";
import { describeCause } from "../utils/describe-cause";
import { GIT_PROBE_OUTPUT_LIMIT, NO_HOOKS, spawnGit } from "../utils/git-execution-policy";
import { describeGitOutcome, gitCleanNegative, gitExitedWith } from "../utils/git-spawn-outcome";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { inspectRepositoryPath } from "../utils/repository-path";
import { captureLeaves, forgetScopeTree, keepScopeTree, readScopeTree, scopeLeafPaths, scopeTreeRefsBelow, writeTree, type ScopeTreeOutcome } from "./scope-tree-store";

export type AttemptBaseFailure =
  /** The attempt's base was never recorded, or already forgotten. */
  | Readonly<{ kind: "no-base"; ref: string }>
  /** Git ignores this declared directory, so it would not list a file the attempt makes there. */
  | Readonly<{ kind: "ignored-directory"; path: string }>
  | ScopeTreeFailure;

type BaseResult<T> = DomainResult<T, AttemptBaseFailure>;

/** Refuse a declared path that is a directory Git ignores as a whole. */
function visibleToGit(root: ResolvedBaseDirectory, path: string): BaseResult<null> {
  try {
    const { absolute, exists, relative } = inspectRepositoryPath(root, path, "declared path", { allowLeafSymlink: true });
    if (!exists || !lstatSync(absolute).isDirectory()) return { ok: true, value: null };
    const outcome = spawnGit([...NO_HOOKS, "check-ignore", "--no-index", "--quiet", "--", relative], { cwd: root, maxBuffer: GIT_PROBE_OUTPUT_LIMIT });
    if (gitExitedWith(outcome, [0])) return { ok: false, error: { kind: "ignored-directory", path: relative } };
    return gitCleanNegative(outcome)
      ? { ok: true, value: null }
      : { ok: false, error: { kind: "git-failed", command: "check-ignore", detail: describeGitOutcome(outcome) } };
  } catch (cause) {
    return { ok: false, error: { kind: "scope-path-failed", path, detail: describeCause(cause) } };
  }
}

/** The paths of the leaves the declared paths hold in one tree. One that could hold a file nothing would name is refused. */
export function declaredLeafPaths(root: ResolvedBaseDirectory, declared: readonly string[]): BaseResult<readonly string[]> {
  for (const path of declared) {
    const visible = visibleToGit(root, path);
    if (!visible.ok) return visible;
  }
  return scopeLeafPaths(root, declared);
}

/** Record what the attempt starts from: the declared paths as its prepared worktree holds them. */
export function recordAttemptBase(codeRoot: IsolatedCodeRoot, declared: readonly string[], attempt: AttemptName): BaseResult<null> {
  const paths = declaredLeafPaths(codeRoot, declared);
  if (!paths.ok) return paths;
  const leaves = captureLeaves(codeRoot, paths.value);
  if (!leaves.ok) return leaves;
  const tree = writeTree(codeRoot, leaves.value);
  return tree.ok ? keepScopeTree(codeRoot, attemptBaseRef(attempt), tree.value) : tree;
}

/** What the attempt started from. */
function readAttemptBase(root: ResolvedBaseDirectory, attempt: AttemptName): BaseResult<DeclaredTree> {
  const ref = attemptBaseRef(attempt);
  const base = readScopeTree(root, ref);
  if (!base.ok) return base;
  return base.value === null ? { ok: false, error: { kind: "no-base", ref } } : { ok: true, value: base.value };
}

/** Whether the attempt's base is recorded, which proves its worktree was prepared. */
export function hasAttemptBase(root: ResolvedBaseDirectory, attempt: AttemptName): ScopeTreeOutcome<boolean> {
  const base = readScopeTree(root, attemptBaseRef(attempt));
  return base.ok ? { ok: true, value: base.value !== null } : base;
}

/** Give a retry the base of the attempt it retries. */
export const inheritAttemptBase = (root: ResolvedBaseDirectory, failed: AttemptName, retry: AttemptName): ScopeTreeOutcome<null> =>
  keepScopeTree(root, attemptBaseRef(retry), `${attemptBaseRef(failed)}^{tree}`);

/** Forget the base once the attempt's settlement is durable. Forgetting none is no failure. */
export const forgetAttemptBase = (root: ResolvedBaseDirectory, attempt: AttemptName): ScopeTreeOutcome<null> =>
  forgetScopeTree(root, attemptBaseRef(attempt));

/** The graph's attempts whose base is recorded. */
export function basedAttempts(root: ResolvedBaseDirectory, graph: AttemptGraph): ScopeTreeOutcome<readonly AttemptName[]> {
  const refs = scopeTreeRefsBelow(root, graphBaseRefs(graph));
  return refs.ok ? { ok: true, value: refs.value.flatMap((ref) => attemptOfBaseRef(ref) ?? []) } : refs;
}

/** The two trees one attempt has, what it may change, and the attempt itself. */
export type AttemptInTrees = Readonly<{
  mainTree: ResolvedBaseDirectory;
  codeRoot: IsolatedCodeRoot;
  /** The Task's declared paths, repository-relative. */
  declared: readonly string[];
  attempt: AttemptName;
}>;

/**
 * What the attempt started from, what it left and what the main tree holds
 * now. A path that any of the three holds is read in all of them, whatever
 * each tree's ignore rules say: a file one tree does not list is still there,
 * and must not read as deleted.
 */
export function attemptTrees({ mainTree, codeRoot, declared, attempt }: AttemptInTrees): BaseResult<AttemptTrees> {
  const base = readAttemptBase(mainTree, attempt);
  if (!base.ok) return base;
  const present = declaredLeafPaths(mainTree, declared);
  if (!present.ok) return present;
  const listed = declaredLeafPaths(codeRoot, declared);
  if (!listed.ok) return listed;
  const paths = [...new Set([...base.value.map(({ path }) => path), ...present.value, ...listed.value])];
  const left = captureLeaves(codeRoot, paths);
  if (!left.ok) return left;
  const main = captureLeaves(mainTree, paths);
  return main.ok ? { ok: true, value: { base: base.value, attempt: left.value, main: main.value } } : main;
}
