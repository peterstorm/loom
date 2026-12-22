/**
 * Installs an implemented attempt's declared files into the main tree
 * (ADR-0167, "Installation"), over `scope-tree-store.ts`.
 *
 * The attempt's base is kept as a scope tree under
 * `refs/loom/attempt/<authority digest>` from its preparation on. Installing
 * compares it with what the attempt left and what the main tree holds
 * (`core/attempt-installation.ts`), and writes only when no path conflicts.
 * Calling it again after a crash finishes the installation.
 *
 * The caller holds the State File lock. That keeps two installations apart; it
 * does not stop a person editing the main tree between the comparison and the
 * write.
 */
import type { AttemptCodeRoot } from "../attempt-workspace";
import { decideAttemptInstallation, type InstallDecision } from "../core/attempt-installation";
import type { DomainResult } from "../core/orchestration-contract";
import { scopeTreeEntriesUnder, type ScopeTreeEntry, type ScopeTreeFailure } from "../core/scope-tree";
import type { ResolvedBaseDirectory } from "../utils/no-follow-fs";
import { captureScopeTree, forgetScopeTree, keepScopeTree, readScopeTree, writeScopeTree, type ScopeTreeOutcome } from "./scope-tree-store";

/** Every attempt's base is a ref below this. */
export const ATTEMPT_BASE_REFS = "refs/loom/attempt/";

export const attemptBaseRef = (authorityDigest: string): string => `${ATTEMPT_BASE_REFS}${authorityDigest}`;

/** The two trees one attempt has, what it may change, and the attempt itself. */
export type AttemptInstallation = Readonly<{
  mainTree: ResolvedBaseDirectory;
  codeRoot: AttemptCodeRoot;
  /** The Task's declared paths, repository-relative. */
  declared: readonly string[];
  authorityDigest: string;
}>;

/** Why nothing could be decided, or why writing stopped part-way (then installing again continues). */
export type AttemptInstallationFailure =
  /** The attempt's base was never recorded, or already forgotten. */
  | Readonly<{ kind: "no-base"; ref: string }>
  | ScopeTreeFailure;

/** Record what the attempt starts from: the declared paths as its prepared code root holds them. */
export function recordAttemptBase({ codeRoot, declared, authorityDigest }: Omit<AttemptInstallation, "mainTree">): ScopeTreeOutcome<null> {
  const base = captureScopeTree(codeRoot, declared);
  return base.ok ? keepScopeTree(codeRoot, attemptBaseRef(authorityDigest), base.value) : base;
}

/** Forget the base once the attempt's settlement is durable. Forgetting none is no failure. */
export const forgetAttemptBase = (mainTree: ResolvedBaseDirectory, authorityDigest: string): ScopeTreeOutcome<null> =>
  forgetScopeTree(mainTree, attemptBaseRef(authorityDigest));

/** The leaves the declared paths hold in one tree now. */
export function declaredLeaves(root: ResolvedBaseDirectory, declared: readonly string[]): ScopeTreeOutcome<readonly ScopeTreeEntry[]> {
  const tree = captureScopeTree(root, declared);
  if (!tree.ok) return tree;
  const leaves = readScopeTree(root, tree.value);
  if (!leaves.ok) return leaves;
  return leaves.value === null
    ? { ok: false, error: { kind: "git-failed", command: "rev-parse", detail: `the tree ${tree.value} just written is missing` } }
    : { ok: true, value: leaves.value };
}

/** Install the attempt, or name what conflicts and write nothing. The decision it acted on. */
export function installAttempt({ mainTree, codeRoot, declared, authorityDigest }: AttemptInstallation): DomainResult<InstallDecision, AttemptInstallationFailure> {
  const ref = attemptBaseRef(authorityDigest);
  const base = readScopeTree(mainTree, ref);
  if (!base.ok) return base;
  if (base.value === null) return { ok: false, error: { kind: "no-base", ref } };
  const attempt = declaredLeaves(codeRoot, declared);
  if (!attempt.ok) return attempt;
  const main = declaredLeaves(mainTree, declared);
  if (!main.ok) return main;
  const started = base.value;
  const decision = decideAttemptInstallation({
    base: declared.flatMap((path) => scopeTreeEntriesUnder(started, path)),
    attempt: attempt.value,
    main: main.value,
  });
  if (decision.kind === "conflict" || decision.paths.length === 0) return { ok: true, value: decision };
  const written = writeScopeTree(mainTree, declared, attempt.value);
  return written.ok ? { ok: true, value: decision } : written;
}
