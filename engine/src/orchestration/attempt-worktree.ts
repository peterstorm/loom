/**
 * Prepares and clears away the worktree one attempt works in (ADR-0167,
 * "Preparation" and "Clean-up").
 *
 * Claude Code makes its agents' worktrees, Loom makes Pi's
 * (`agent-worktree.ts`); `prepareAttempt` claims one for the attempt
 * (`attempt-record.ts`), brings it to what the main tree holds now
 * (`main-tree-copy.ts`) and records the declared files as the attempt's base
 * (`attempt-base.ts`). The base is recorded last, so it is also the proof of
 * preparation: without it the worktree is prepared again from the start, and
 * with it nothing is touched, because the attempt may already have worked
 * there. It proves that only for the worktree recorded as the attempt's:
 * an attempt has one worktree, and claiming another forgets the base first.
 *
 * Nothing about an attempt's worktree is kept outside Git. `sweepAttempts`
 * finds every claimed worktree and recorded base of a graph from its records
 * and refs alone, so a crash at any point leaves nothing it cannot find. What to
 * claim and what to sweep is decided in `core/attempt-worktree.ts`.
 */
import { lstatSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { match, P } from "ts-pattern";
import { linkedWorktreeAt, recordAttempt, recordedAttempts } from "../attempt-record";
import { isolatedCodeRoot, type IsolatedCodeRoot } from "../attempt-workspace";
import { attemptLabel, type AttemptGraph, type AttemptName } from "../core/attempt-name";
import {
  abandonedWorktrees,
  decideClaim,
  decideSweep,
  mayInstallPackages,
  worktreesOf,
  type SeenWorktree,
  type WorktreeClaim,
} from "../core/attempt-worktree";
import { leftAsStarted, type DeclaredTree } from "../core/attempt-installation";
import { projectOfAgentWorktree } from "../core/engine-owned-paths";
import type { ImplementationAuthorityDigest } from "../core/implementation-completion";
import type { DomainResult } from "../core/orchestration-contract";
import { describeScopeTreeFailure } from "../core/scope-tree";
import { observeHostProcess } from "../machine/host-process";
import { describeCause } from "../utils/describe-cause";
import { inspectRepositoryPath } from "../utils/repository-path";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { ignoreAgentWorktrees } from "./agent-worktree";
import {
  attemptTrees,
  basedAttempts,
  declaredLeafPaths,
  forgetAttemptBase,
  hasAttemptBase,
  inheritAttemptBase,
  recordAttemptBase,
  type AttemptBaseFailure,
} from "./attempt-base";
import { confineBash } from "./bash-confinement";
import { copyMainTree, copyPath, git, registeredWorktrees, removeWorktree, type Step } from "./main-tree-copy";
import { writeScopeTree } from "./scope-tree-store";

export type AttemptPreparation = Readonly<{
  mainTree: CanonicalRepositoryRoot;
  /** The State File of the attempt's graph. It is never copied: the copy would be a second graph. */
  stateFile: string;
  /** The worktree the harness made for the attempt. */
  worktree: string;
  /** The Task's declared paths, repository-relative. */
  declared: readonly string[];
  /** Files and directories Git ignores that the project's Verification Manifest names: the attempt needs them, and they are never its work. */
  ignoredFiles: readonly string[];
  attempt: AttemptName;
  /** The failed attempt of the same graph this one retries. The declared files it changed are carried over, and its base stays the base. */
  retries: ImplementationAuthorityDigest | null;
  /** Whether the operator was told that nothing confines this agent's Bash. Only then may it start without a sandbox. Asked only when there is none. */
  unconfinedReported: () => boolean;
}>;

export type AttemptPreparationFailure =
  /** The path is not a linked worktree of the main tree's repository. */
  | Readonly<{ kind: "not-a-worktree"; path: string; detail: string }>
  /** The worktree belongs to another attempt or holds uncommitted work from before it was claimed, or the attempt has another one. */
  | Readonly<{ kind: "worktree-in-use"; path: string; detail: string }>
  /** No worktree of the attempt to retry is there any more, and its files went with it. One that is there but cannot be used is `not-a-worktree`. */
  | Readonly<{ kind: "failed-attempt-gone"; authorityDigest: ImplementationAuthorityDigest }>
  | Readonly<{ kind: "copy-failed"; detail: string }>
  /** The attempt holds no worktree, or its preparation was never finished. */
  | Readonly<{ kind: "not-prepared"; authorityDigest: ImplementationAuthorityDigest }>
  | AttemptBaseFailure;

/** The failure, as an operator reads it. */
export const describePreparationFailure = (failure: AttemptPreparationFailure): string =>
  match(failure)
    .with({ kind: "not-a-worktree" }, ({ path, detail }) => `${path} is not a worktree an attempt can use: ${detail}`)
    .with({ kind: "worktree-in-use" }, ({ path, detail }) => `the worktree ${path} cannot be claimed: ${detail}`)
    .with({ kind: "not-prepared" }, ({ authorityDigest }) => `no worktree is prepared for attempt ${authorityDigest}`)
    .with({ kind: "failed-attempt-gone" }, ({ authorityDigest }) => `the worktree of the failed attempt ${authorityDigest} is gone, and its files with it`)
    .with({ kind: "copy-failed" }, ({ detail }) => detail)
    .with({ kind: "no-base" }, ({ ref }) => `the attempt's base ${ref} is not recorded`)
    .with({ kind: "ignored-directory" }, ({ path }) => `Git ignores the declared directory ${path}, so it would not list the files made there`)
    .with({ kind: P.union("git-failed", "staging-failed", "scope-path-failed") }, describeScopeTreeFailure)
    .exhaustive();

export type Prepared<T> = DomainResult<T, AttemptPreparationFailure>;

const notAWorktree = (path: string, detail: string): Prepared<never> => ({ ok: false, error: { kind: "not-a-worktree", path, detail } });

const copyFailed = (detail: string): Prepared<never> => ({ ok: false, error: { kind: "copy-failed", detail } });

/** Every worktree Git lists, whose it is, and whether its directory is there. One that cannot be looked at counts as there. */
function seenWorktrees(mainTree: CanonicalRepositoryRoot): Step<readonly SeenWorktree[]> {
  const listed = registeredWorktrees(mainTree);
  if (!listed.ok) return listed;
  const present = (path: string): boolean => {
    try {
      return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  };
  try {
    const owners = recordedAttempts(mainTree);
    return { ok: true, value: listed.value.map((worktree) => ({ ...worktree, owner: owners.get(worktree.path) ?? null, present: present(worktree.path) })) };
  } catch (cause) {
    return { ok: false, error: `reading which attempt has which worktree failed: ${describeCause(cause)}` };
  }
}

/** The worktree at `path` among the registered ones; it must be linked and not the main tree. */
function linkedWorktree(mainTree: CanonicalRepositoryRoot, worktrees: readonly SeenWorktree[], path: string): Prepared<Readonly<{ root: IsolatedCodeRoot; registered: SeenWorktree }>> {
  const refused = (detail: string): Prepared<never> => notAWorktree(path, detail);
  const resolved = resolveCanonicalGitRepositoryRoot(path);
  if (!resolved.ok) return refused("message" in resolved.error ? resolved.error.message : resolved.error.kind);
  const root = isolatedCodeRoot(mainTree, resolved.value);
  const registered = worktrees.slice(1).find((worktree) => worktree.path === resolved.value);
  return root === null || registered === undefined
    ? refused("it is not a linked worktree of the main tree's repository")
    : { ok: true, value: { root, registered } };
}

/** What a retry starts from: the declared leaves the failed attempt left, and the worktree that holds them. */
type FailedAttempt = Readonly<{ name: AttemptName; codeRoot: IsolatedCodeRoot; left: DeclaredTree }>;

/**
 * Read the failed attempt before anything is changed, so a retry whose failed
 * attempt cannot be read leaves everything as it was. One that changed none of
 * its declared files leaves nothing to continue: the retry starts from the main
 * tree. Claude Code deletes a worktree itself only when its agent changed
 * nothing at all.
 */
function readFailed(mainTree: CanonicalRepositoryRoot, worktrees: readonly SeenWorktree[], declared: readonly string[], name: AttemptName): Prepared<FailedAttempt | null> {
  const worktree = worktreesOf(worktrees, name).find(({ present }) => present);
  if (worktree === undefined) return { ok: false, error: { kind: "failed-attempt-gone", authorityDigest: name.authorityDigest } };
  // A directory that lost its `.git` file resolves to the repository around it, whose files are not the attempt's.
  const found = linkedWorktree(mainTree, worktrees, worktree.path);
  if (!found.ok) return found;
  if (found.value.registered !== worktree) return notAWorktree(worktree.path, `Git takes it for ${found.value.root}`);
  const codeRoot = found.value.root;
  const trees = attemptTrees({ mainTree, codeRoot, declared, attempt: name });
  if (!trees.ok) return trees;
  return { ok: true, value: leftAsStarted(trees.value) ? null : { name, codeRoot, left: trees.value.attempt } };
}

/** Carry the claim out. A worktree the attempt does not hold must be clean: preparing discards what is there. Each step may be repeated, so a claim cut short is simply carried out again. */
function claim(path: string, decision: WorktreeClaim, { mainTree, attempt }: AttemptPreparation): Prepared<null> {
  const inUse = (detail: string): Prepared<never> => ({ ok: false, error: { kind: "worktree-in-use", path, detail } });
  if (decision.kind === "held") return { ok: true, value: null };
  if (decision.kind === "refused") return inUse(decision.detail);
  const status = git(path, ["status", "--porcelain", "--untracked-files=all"]);
  if (!status.ok) return copyFailed(status.error);
  if (status.value.length > 0) return inUse("it holds uncommitted changes");
  for (const gone of decision.gone) {
    const leftover = removeWorktree(mainTree, gone);
    if (leftover !== null) return copyFailed(leftover);
  }
  // A base recorded for a worktree that is gone would vouch for this one, which nothing has prepared.
  const forgotten = forgetAttemptBase(mainTree, attempt);
  if (!forgotten.ok) return forgotten;
  try {
    // Recorded before its maker's lock goes: with neither, no sweep would find it after a crash.
    recordAttempt(path, attempt);
    ignoreAgentWorktrees(path);
  } catch (cause) {
    return copyFailed(`recording whose worktree ${path} is failed: ${describeCause(cause)}`);
  }
  // A harness may hold a lock of its own on the worktree it made. It may drop that one before its last hook has run.
  const unlocked = decision.unlock ? git(mainTree, ["worktree", "unlock", path]) : null;
  if (unlocked?.ok === false) return copyFailed(unlocked.error);
  const locked = git(mainTree, ["worktree", "lock", "--reason", attemptLabel(attempt), path]);
  return locked.ok ? { ok: true, value: null } : copyFailed(locked.error);
}

/**
 * Make each path Git may ignore exactly the main tree's; the copy itself leaves
 * those out. One the manifest names is copied whole. A declared directory is
 * what the copy made it, so of the declared paths only the files are.
 */
function copyIgnorable(root: CanonicalRepositoryRoot, { mainTree, declared, ignoredFiles }: AttemptPreparation): Step<void> {
  const copyNamed = (path: string, label: string, directories: "whole" | "left"): void => {
    const from = inspectRepositoryPath(mainTree, path, label, { allowLeafSymlink: true });
    if (directories === "left" && from.exists && lstatSync(from.absolute).isDirectory()) return;
    copyPath(mainTree, root, inspectRepositoryPath(root, path, label, { allowLeafSymlink: true }).relative);
  };
  try {
    for (const path of ignoredFiles) copyNamed(path, "ignored file", "whole");
    for (const path of declared) copyNamed(path, "declared path", "left");
    return { ok: true, value: undefined };
  } catch (cause) {
    return { ok: false, error: `copying the declared and ignored files failed: ${describeCause(cause)}` };
  }
}

/** Bring the worktree to what the main tree holds, whatever an interrupted preparation left in it. */
function copyInto(root: CanonicalRepositoryRoot, preparation: AttemptPreparation): Step<void> {
  const { mainTree, declared, stateFile } = preparation;
  const head = git(mainTree, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) return head;
  const checkedOut = git(root, ["checkout", "--quiet", "--force", "--detach", head.value.toString("utf-8").trim()]);
  if (!checkedOut.ok) return checkedOut;
  const cleaned = git(root, ["clean", "-ffd", "--quiet"]);
  if (!cleaned.ok) return cleaned;
  const copied = copyMainTree(mainTree, root, stateFile, ".", mayInstallPackages(declared) ? "private" : "linked");
  return copied.ok ? copyIgnorable(root, preparation) : copied;
}

/** Carry the failed attempt's declared files and base over to its retry. */
function carryOver(codeRoot: IsolatedCodeRoot, failed: FailedAttempt, { declared, attempt }: AttemptPreparation): Prepared<null> {
  const written = writeScopeTree(codeRoot, declared, failed.left);
  return written.ok ? inheritAttemptBase(codeRoot, failed.name, attempt) : written;
}

/** Make the worktree ready for the attempt; its code root. Calling it again changes nothing once it has succeeded. */
export function prepareAttempt(preparation: AttemptPreparation): Prepared<IsolatedCodeRoot> {
  const { mainTree, worktree, declared, attempt, retries, unconfinedReported } = preparation;
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return copyFailed(worktrees.error);
  const found = linkedWorktree(mainTree, worktrees.value, worktree);
  if (!found.ok) return found;
  const { root: codeRoot, registered } = found.value;
  // Prepared once, it is never touched again, even when the harness has unlocked it since.
  if (worktreesOf([registered], attempt).length > 0) {
    const ready = hasAttemptBase(mainTree, attempt);
    if (!ready.ok) return ready;
    if (ready.value) return { ok: true, value: codeRoot };
  }
  // What an installation would refuse is refused here, before an agent has worked on it.
  const carried = declaredLeafPaths(mainTree, declared);
  if (!carried.ok) return carried;
  const failed: Prepared<FailedAttempt | null> = retries === null
    ? { ok: true, value: null }
    : readFailed(mainTree, worktrees.value, declared, { graph: attempt.graph, authorityDigest: retries });
  if (!failed.ok) return failed;
  const claimed = claim(registered.path, decideClaim(worktrees.value, registered, attempt), preparation);
  if (!claimed.ok) return claimed;
  const copied = copyInto(codeRoot, preparation);
  if (!copied.ok) return copyFailed(copied.error);
  const confined = confineBash(mainTree, codeRoot);
  if (!confined.ok) return copyFailed(confined.error);
  // The spawn asked for a sandbox itself, and may have found one that fails now. The next call prepares it again.
  if (confined.value.kind === "unconfined" && !unconfinedReported()) {
    return copyFailed(`its agent was started as confined, and no sandbox works now: ${confined.value.reason}`);
  }
  const based = failed.value === null ? recordAttemptBase(codeRoot, declared, attempt) : carryOver(codeRoot, failed.value, preparation);
  return based.ok ? { ok: true, value: codeRoot } : based;
}

/** The code root of a worktree already prepared for the attempt. Changes nothing. */
export function preparedCodeRoot(mainTree: CanonicalRepositoryRoot, attempt: AttemptName): Prepared<IsolatedCodeRoot> {
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return copyFailed(worktrees.error);
  const held = worktreesOf(worktrees.value, attempt).find(({ present }) => present);
  if (held === undefined) return { ok: false, error: { kind: "not-prepared", authorityDigest: attempt.authorityDigest } };
  const found = linkedWorktree(mainTree, worktrees.value, held.path);
  if (!found.ok) return found;
  const ready = hasAttemptBase(mainTree, attempt);
  if (!ready.ok) return ready;
  return ready.value
    ? { ok: true, value: found.value.root }
    : { ok: false, error: { kind: "not-prepared", authorityDigest: attempt.authorityDigest } };
}

/**
 * The first of `attempts` whose work is still there, or null: one without a
 * base has done none, and the harness deletes the worktree of an agent that
 * changed nothing.
 */
export function firstPrepared(mainTree: CanonicalRepositoryRoot, attempts: readonly AttemptName[]): Prepared<AttemptName | null> {
  if (attempts.length === 0) return { ok: true, value: null };
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return copyFailed(worktrees.error);
  for (const attempt of attempts.filter((name) => worktreesOf(worktrees.value, name).some(({ present }) => present))) {
    const based = hasAttemptBase(mainTree, attempt);
    if (!based.ok) return based;
    if (based.value) return { ok: true, value: attempt };
  }
  return { ok: true, value: null };
}

/**
 * The worktree a retry's declared files will be carried over from: that of the
 * first of `attempts` whose work is still there, or null when the retry starts
 * from the main tree. `prepareAttempt` decides the same way.
 */
export function continuedCodeRoot(mainTree: CanonicalRepositoryRoot, declared: readonly string[], attempts: readonly AttemptName[]): Prepared<IsolatedCodeRoot | null> {
  const continued = firstPrepared(mainTree, attempts);
  if (!continued.ok) return continued;
  if (continued.value === null) return { ok: true, value: null };
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return copyFailed(worktrees.error);
  const failed = readFailed(mainTree, worktrees.value, declared, continued.value);
  return failed.ok ? { ok: true, value: failed.value?.codeRoot ?? null } : failed;
}

/** The code root of the attempt whose worktree holds `directory`, or null when it is in no attempt's. */
export function codeRootHolding(mainTree: CanonicalRepositoryRoot, directory: string): Prepared<IsolatedCodeRoot | null> {
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return copyFailed(worktrees.error);
  try {
    const holding = linkedWorktreeAt(realpathSync.native(directory));
    const attempt = worktrees.value.find(({ path }) => path === holding?.root)?.owner ?? null;
    return attempt === null ? { ok: true, value: null } : preparedCodeRoot(mainTree, attempt);
  } catch (cause) {
    return copyFailed(`telling which worktree holds ${directory} failed: ${describeCause(cause)}`);
  }
}

/**
 * Claude Code makes a branch `worktree-<name>` with each agent's worktree, and
 * leaves it behind; Loom makes Pi's worktrees without one. Preparing detached
 * the worktree from it, so it holds no work, and `-d` keeps one that holds a
 * commit the main tree lacks. Why it was kept, empty when it was not.
 */
const dropHarnessBranch = (mainTree: CanonicalRepositoryRoot, worktree: string): readonly string[] => {
  if (projectOfAgentWorktree(worktree) === null) return [];
  const branch = `worktree-${basename(worktree)}`;
  if (!git(mainTree, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok) return [];
  const dropped = git(mainTree, ["branch", "--quiet", "-d", branch]);
  return dropped.ok ? [] : [`branch ${branch} was kept: ${dropped.error}`];
};

/**
 * Clear away every attempt of `graph` not in `live`: its worktree, then its
 * base. A worktree Loom made for an agent that was never started goes too. The
 * problems, empty when nothing is left over. A worktree or base that cannot be
 * cleared does not stop the others, and the next sweep finds it again; a branch
 * kept for its commits is reported this once.
 */
export function sweepAttempts(mainTree: CanonicalRepositoryRoot, graph: AttemptGraph, live: ReadonlySet<ImplementationAuthorityDigest>): readonly string[] {
  const worktrees = seenWorktrees(mainTree);
  if (!worktrees.ok) return [worktrees.error];
  const based = basedAttempts(mainTree, graph);
  if (!based.ok) return [describeScopeTreeFailure(based.error)];
  const abandoned = abandonedWorktrees(worktrees.value, (maker) => observeHostProcess(maker).kind === "exited")
    .flatMap((path) => removeWorktree(mainTree, path) ?? []);
  const finished = decideSweep(worktrees.value, based.value, graph, live).flatMap(({ attempt, worktrees: paths }) => {
    const stuck = paths.flatMap((path) => removeWorktree(mainTree, path) ?? []);
    if (stuck.length > 0) return stuck;
    const kept = paths.flatMap((path) => dropHarnessBranch(mainTree, path));
    const forgotten = forgetAttemptBase(mainTree, attempt);
    return forgotten.ok ? kept : [...kept, describeScopeTreeFailure(forgotten.error)];
  });
  return [...abandoned, ...finished];
}
