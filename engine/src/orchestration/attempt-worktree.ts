/**
 * Prepares and clears away the worktree one attempt works in (ADR-0167,
 * "Preparation" and "Clean-up").
 *
 * The harness makes the worktree; `prepareAttempt` claims it for the attempt
 * by a Git lock, brings it to what the main tree holds now
 * (`main-tree-copy.ts`) and records the declared files as the attempt's base.
 * The base is recorded last, so it is also the proof of preparation: without
 * it the worktree is prepared again from the start, and with it nothing is
 * touched, because the attempt may already have worked there.
 *
 * Nothing about an attempt's worktree is kept outside Git. `sweepAttempts`
 * finds every claimed worktree and recorded base from the locks and refs
 * alone, so a crash at any point leaves nothing it cannot find.
 */
import { isolatedCodeRoot, type AttemptCodeRoot, type AttemptRepositoryRoot } from "../attempt-workspace";
import { attemptLockReason, attemptOfWorktree, mayInstallPackages } from "../core/attempt-worktree";
import type { DomainResult } from "../core/orchestration-contract";
import type { RegisteredWorktree } from "../core/worktree-list";
import { describeScopeTreeFailure } from "../core/scope-tree";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../utils/workspace-digest";
import {
  ATTEMPT_BASE_REFS,
  attemptBaseRef,
  forgetAttemptBase,
  recordAttemptBase,
  type AttemptInstallationFailure,
} from "./attempt-installer";
import { copyMainTree, git, registeredWorktrees, removeWorktree, type Step } from "./main-tree-copy";
import { captureScopeLeaves, keepScopeTree, readScopeTree, writeScopeTree } from "./scope-tree-store";

export type AttemptPreparation = Readonly<{
  mainTree: CanonicalRepositoryRoot;
  /** The worktree the harness made for the attempt. */
  worktree: string;
  /** The Task's declared paths, repository-relative. */
  declared: readonly string[];
  authorityDigest: string;
  /** The failed attempt this one retries: its declared files are carried over, and its base stays the base. */
  retries: Readonly<{ codeRoot: AttemptCodeRoot; authorityDigest: string }> | null;
}>;

export type AttemptPreparationFailure =
  /** The path is not a linked worktree of the main tree's repository. */
  | Readonly<{ kind: "not-a-worktree"; path: string }>
  /** The worktree belongs to another attempt, or holds uncommitted work from before it was claimed. */
  | Readonly<{ kind: "worktree-in-use"; path: string; detail: string }>
  | Readonly<{ kind: "copy-failed"; detail: string }>
  | AttemptInstallationFailure;

type Prepared<T> = DomainResult<T, AttemptPreparationFailure>;

const copyFailed = (detail: string): Prepared<never> => ({ ok: false, error: { kind: "copy-failed", detail } });

/** The registered worktree at `path`, which must be linked and not the main tree. */
function linkedWorktree(mainTree: CanonicalRepositoryRoot, path: string): Prepared<Readonly<{ root: CanonicalRepositoryRoot; registered: RegisteredWorktree }>> {
  const listed = registeredWorktrees(mainTree);
  if (!listed.ok) return copyFailed(listed.error);
  const root = resolveCanonicalGitRepositoryRoot(path);
  const registered = listed.value.slice(1).find((worktree) => root.ok && worktree.path === root.value);
  return !root.ok || registered === undefined || root.value === mainTree
    ? { ok: false, error: { kind: "not-a-worktree", path } }
    : { ok: true, value: { root: root.value, registered } };
}

/** Lock the worktree for the attempt. One it has not claimed yet must be clean: preparing discards what is there. */
function claim(mainTree: CanonicalRepositoryRoot, { path, lockReason }: RegisteredWorktree, authorityDigest: string): Prepared<null> {
  const inUse = (detail: string): Prepared<never> => ({ ok: false, error: { kind: "worktree-in-use", path, detail } });
  const owner = attemptOfWorktree({ path, lockReason });
  if (owner === authorityDigest) return { ok: true, value: null };
  if (owner !== null) return inUse(`it belongs to attempt ${owner}`);
  const status = git(path, ["status", "--porcelain", "--untracked-files=all"]);
  if (!status.ok) return copyFailed(status.error);
  if (status.value.length > 0) return inUse("it holds uncommitted changes");
  // A harness may hold a lock of its own on the worktree it made. The attempt outlives the agent, so its lock takes over.
  const unlocked = lockReason === null ? null : git(mainTree, ["worktree", "unlock", path]);
  if (unlocked?.ok === false) return copyFailed(unlocked.error);
  const locked = git(mainTree, ["worktree", "lock", "--reason", attemptLockReason(authorityDigest), path]);
  return locked.ok ? { ok: true, value: null } : copyFailed(locked.error);
}

/** Bring the worktree to what the main tree holds, whatever an interrupted preparation left in it. */
function copyInto(root: CanonicalRepositoryRoot, { mainTree, declared }: AttemptPreparation): Step<unknown> {
  const head = git(mainTree, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok) return head;
  const checkedOut = git(root, ["checkout", "--quiet", "--force", "--detach", head.value.toString("utf-8").trim()]);
  if (!checkedOut.ok) return checkedOut;
  const cleaned = git(root, ["clean", "-ffd", "--quiet"]);
  if (!cleaned.ok) return cleaned;
  return copyMainTree(mainTree, root, ".", mayInstallPackages(declared) ? "private" : "linked");
}

/** Carry the failed attempt's declared files and base over to its retry. */
function carryOver(codeRoot: AttemptRepositoryRoot, failed: NonNullable<AttemptPreparation["retries"]>, { declared, authorityDigest }: AttemptPreparation): Prepared<null> {
  const ref = attemptBaseRef(failed.authorityDigest);
  const base = readScopeTree(codeRoot, ref);
  if (!base.ok) return base;
  if (base.value === null) return { ok: false, error: { kind: "no-base", ref } };
  const left = captureScopeLeaves(failed.codeRoot, declared);
  if (!left.ok) return left;
  const written = writeScopeTree(codeRoot, declared, left.value);
  return written.ok ? keepScopeTree(codeRoot, attemptBaseRef(authorityDigest), `${ref}^{tree}`) : written;
}

/** Make the worktree ready for the attempt; its code root. Calling it again changes nothing once it has succeeded. */
export function prepareAttempt(preparation: AttemptPreparation): Prepared<AttemptRepositoryRoot> {
  const { mainTree, worktree, declared, authorityDigest, retries } = preparation;
  const found = linkedWorktree(mainTree, worktree);
  if (!found.ok) return found;
  const claimed = claim(mainTree, found.value.registered, authorityDigest);
  if (!claimed.ok) return claimed;
  const codeRoot = isolatedCodeRoot(found.value.root);
  const recorded = readScopeTree(mainTree, attemptBaseRef(authorityDigest));
  if (!recorded.ok) return recorded;
  if (recorded.value !== null) return { ok: true, value: codeRoot };
  const copied = copyInto(found.value.root, preparation);
  if (!copied.ok) return copyFailed(copied.error);
  const based = retries === null ? recordAttemptBase({ codeRoot, declared, authorityDigest }) : carryOver(codeRoot, retries, preparation);
  return based.ok ? { ok: true, value: codeRoot } : based;
}

/** The attempts whose base is recorded. */
function recordedAttempts(mainTree: CanonicalRepositoryRoot): Step<readonly string[]> {
  const refs = git(mainTree, ["for-each-ref", "--format=%(refname)", ATTEMPT_BASE_REFS]);
  return refs.ok
    ? { ok: true, value: refs.value.toString("utf-8").split("\n").filter((ref) => ref !== "").map((ref) => ref.slice(ATTEMPT_BASE_REFS.length)) }
    : refs;
}

/**
 * Clear away every attempt not in `live`: its worktree, then its base. The
 * problems, empty when nothing is left over; one that cannot be cleared does
 * not stop the others, and the next sweep finds it again.
 */
export function sweepAttempts(mainTree: CanonicalRepositoryRoot, live: ReadonlySet<string>): readonly string[] {
  const worktrees = registeredWorktrees(mainTree);
  if (!worktrees.ok) return [worktrees.error];
  const recorded = recordedAttempts(mainTree);
  if (!recorded.ok) return [recorded.error];
  const problems: string[] = [];
  const stuck = new Set<string>();
  for (const worktree of worktrees.value) {
    const attempt = attemptOfWorktree(worktree);
    if (attempt === null || live.has(attempt)) continue;
    const leftover = removeWorktree(mainTree, worktree.path, []);
    if (leftover === null) continue;
    problems.push(leftover);
    stuck.add(attempt);
  }
  for (const attempt of recorded.value) {
    if (live.has(attempt) || stuck.has(attempt)) continue;
    const forgotten = forgetAttemptBase(mainTree, attempt);
    if (!forgotten.ok) problems.push(describeScopeTreeFailure(forgotten.error));
  }
  return problems;
}
