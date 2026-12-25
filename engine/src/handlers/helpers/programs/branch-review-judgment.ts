/** The Branch Review of a working directory (loom#425): Git's change set and bytes, against what the ledger says was read. */
import { existsSync } from "node:fs";
import { isBranchReview, judgeBranchReview, placementOf, type BranchReviewRecord, type BranchReviewVerdict, type ChangedFile, type PlacedReview, type Recorded } from "../../../core/branch-review";
import { planReview, type FileSize, type MeasureScope, type ReviewPlan } from "../../../core/branch-review-plan";
import { sha256Bytes } from "../../../core/digest";
import type { GitSha } from "../../../core/git-sha";
import { failure, success, type DomainResult } from "../../../core/orchestration-contract/identity";
import { changedPathUnion } from "../../../core/scope-classification";
import { obligatedUnits } from "../../../core/standalone-read-coverage";
import type { ObservedTaskFile } from "../../../core/task-record";
import { repositoryLedger } from "../../../orchestration/branch-review-ledger";
import { observeDeclaredFiles } from "../../../orchestration/task-record-file";
import { spawnGit, type GitSpawn } from "../../../utils/git-execution-policy";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../../utils/workspace-digest";
import { MAIN_REFERENCES, branchPoint, bytesAt, commitsSince, deriveChangedPaths, deriveChangedPathsAfter } from "./changed-paths";
import { frozenScopeDiff, frozenScopeFiles } from "./standalone-requests";

/** A review reads files, never a link's target, and refuses to start on a symlink. Its bytes are named so that no
 *  reviewed file can equal them: a branch that changes a symlink never reads as reviewed. */
const changedFileOf = (file: ObservedTaskFile): ChangedFile => ({
  path: file.path,
  sha256: "symlinkTarget" in file ? `symlink:${sha256Bytes(file.symlinkTarget)}` : file.bytes === null ? null : sha256Bytes(file.bytes),
});

/** A checked-out branch: what it changes as it stands now, and where a reviewed head sits on it. */
export type ObservedBranch = Readonly<{
  /** Where the branch left the main branch. */
  base: string;
  head: string;
  changed: readonly ChangedFile[];
  /** `recorded` placed on the branch, or null when its head is not in the branch's history. */
  place: (recorded: Recorded<BranchReviewRecord>) => PlacedReview | null;
}>;

/**
 * Observe the branch checked out at `root`. Without a main branch to compare
 * with, nothing says which commits are the branch's own, so that refuses: an
 * empty change set would read as reviewed. Lets a Git fault throw.
 */
export function observeBranch(root: CanonicalRepositoryRoot): DomainResult<ObservedBranch, string> {
  const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd: root, ...options });
  const { authority } = deriveChangedPaths(spawn);
  const { base_revision: base, head_revision: head } = authority;
  if (base === null) {
    return failure(`HEAD has no merge base with any of ${MAIN_REFERENCES.join(", ")}, so what this branch changed is not known; `
      + "fetch the main branch, with its history, or name it main or master");
  }
  const files = observeDeclaredFiles(root, changedPathUnion(authority));
  if (!files.ok) return files;
  const branch = commitsSince(base, head, spawn);
  const heads = new Map<GitSha, Pick<PlacedReview, "placement" | "changedAfter">>();
  const observeHead = (reviewed: GitSha) => {
    const seen = heads.get(reviewed) ?? { placement: placementOf(reviewed, commitsSince(base, reviewed, spawn)),
      changedAfter: new Set(changedPathUnion(deriveChangedPathsAfter(reviewed, spawn).authority)) };
    heads.set(reviewed, seen);
    return seen;
  };
  const changed = files.value.map(changedFileOf);
  const isUndone = (reviewed: GitSha, { path, sha256 }: ChangedFile): boolean => {
    if (changed.some((file) => file.path === path)) return false;
    // A path that now holds no plain file, such as a directory, holds no version of it either.
    const present = observeDeclaredFiles(root, [path]);
    if (present.ok && present.value.every((file) => changedFileOf(file).sha256 === sha256)) return false;
    return bytesAt(branchPoint(reviewed, spawn), path, spawn) !== sha256;
  };
  return success({
    base,
    head,
    changed,
    place: ({ record, sequence }) => record.headRevision === base || branch.has(record.headRevision)
      ? { record, sequence, ...observeHead(record.headRevision), runExists: existsSync(record.publication.locator),
        undone: new Set(record.reviewed.filter((file) => isUndone(record.headRevision, file)).map(({ path }) => path)) }
      : null,
  });
}

/** Measure files as `start` does: the diff each reviewer would have to read, taken from the files as they are now. */
const measureAt = (root: CanonicalRepositoryRoot, { base, head }: ObservedBranch): MeasureScope => (since, { changed, alsoRead }) => {
  const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd: root, ...options });
  const start = { obligation: "baseline-diff", baselineRevision: since ?? base, whole: alsoRead } as const;
  return [...changed, ...alsoRead].map((path): FileSize => {
    const present = observeDeclaredFiles(root, [path]);
    if (!present.ok) return { path, refused: present.error };
    if (present.value.some((file) => "symlinkTarget" in file)) return { path, refused: "it is a symlink" };
    return { path, units: obligatedUnits(frozenScopeDiff(frozenScopeFiles([path], root), start, head, spawn)) };
  });
};

/** Judge the branch checked out at `cwd` against the repository's ledger, and plan the reviews it owes. Read-only; lets a Git fault throw. */
export function judgeBranchAt(cwd: string): DomainResult<BranchReviewVerdict<ReviewPlan>, string> {
  const root = resolveCanonicalGitRepositoryRoot(cwd);
  if (!root.ok) return failure(`no Git repository was found from ${cwd}: ${JSON.stringify(root.error)}`);
  const branch = observeBranch(root.value);
  if (!branch.ok) return branch;
  const ledger = repositoryLedger(root.value);
  if (!ledger.ok) return ledger;
  const records = ledger.value.read();
  if (!records.ok) return records;
  const placed: PlacedReview[] = [];
  const elsewhere: Recorded<BranchReviewRecord>[] = [];
  for (const recorded of records.value) {
    if (!isBranchReview(recorded)) continue;
    const onBranch = branch.value.place(recorded);
    if (onBranch === null) elsewhere.push(recorded);
    else placed.push(onBranch);
  }
  const verdict = judgeBranchReview(branch.value.changed, { head: branch.value.head, placed, elsewhere });
  return success("next" in verdict ? { ...verdict, next: planReview(verdict.next, measureAt(root.value, branch.value)) } : verdict);
}
