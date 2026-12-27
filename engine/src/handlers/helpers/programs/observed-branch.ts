/** A checked-out branch as Git holds it: what it changes, and where a reviewed head sits on it (loom#425). */
import { existsSync } from "node:fs";
import { placementOf, type BranchReviewRecord, type ChangedFile, type PlacedReview, type Recorded } from "../../../core/branch-review";
import { sha256Bytes } from "../../../core/digest";
import type { GitSha } from "../../../core/git-sha";
import { failure, success, type DomainResult } from "../../../core/orchestration-contract/identity";
import { changedPathUnion } from "../../../core/scope-classification";
import type { ObservedTaskFile } from "../../../core/task-record";
import { observeDeclaredFiles } from "../../../orchestration/task-record-file";
import { spawnGit, type GitSpawn } from "../../../utils/git-execution-policy";
import type { CanonicalRepositoryRoot } from "../../../utils/workspace-digest";
import { MAIN_REFERENCES, branchPoint, bytesAt, commitsSince, deriveChangedPaths, deriveChangedPathsAfter, type DerivedChangedPaths } from "./changed-paths";

/** Git run in `root`, wherever the command itself runs. */
export const gitAt = (root: CanonicalRepositoryRoot): GitSpawn => (args, options) => spawnGit(args, { cwd: root, ...options });

/** A review reads files, never a link's target, and refuses to start on a symlink. Its bytes are named so that no
 *  reviewed file can equal them: a branch that changes a symlink never reads as reviewed. */
const changedFileOf = (file: ObservedTaskFile): ChangedFile => ({
  path: file.path,
  sha256: "symlinkTarget" in file ? `symlink:${sha256Bytes(file.symlinkTarget)}` : file.bytes === null ? null : sha256Bytes(file.bytes),
});

/** A checked-out branch: what it changes as it stands now, and where a reviewed head sits on it. */
export type ObservedBranch = Readonly<{
  /** What the branch changes against the point where it left the main branch, by path. */
  derived: DerivedChangedPaths;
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
  const spawn = gitAt(root);
  const derived = deriveChangedPaths(spawn);
  const { base_revision: base, head_revision: head } = derived.authority;
  if (base === null) {
    return failure(`HEAD has no merge base with any of ${MAIN_REFERENCES.join(", ")}, so what this branch changed is not known; `
      + "fetch the main branch, with its history, or name it main or master");
  }
  const files = observeDeclaredFiles(root, changedPathUnion(derived.authority));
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
  // A path that now holds no plain file, such as a directory, holds no version of it either.
  const isHeld = ({ path, sha256 }: ChangedFile): boolean => {
    const present = observeDeclaredFiles(root, [path]);
    return present.ok && present.value.every((file) => changedFileOf(file).sha256 === sha256);
  };
  const isUndone = (reviewed: GitSha, read: ChangedFile): boolean =>
    !changed.some(({ path }) => path === read.path) && !isHeld(read) && bytesAt(branchPoint(reviewed, spawn), read.path, spawn) !== read.sha256;
  return success({
    derived,
    head,
    changed,
    place: ({ record, sequence }) => record.headRevision === base || branch.has(record.headRevision)
      ? { record, sequence, ...observeHead(record.headRevision), runExists: existsSync(record.publication.locator),
        undone: new Set(record.reviewed.filter((file) => isUndone(record.headRevision, file)).map(({ path }) => path)) }
      : null,
  });
}
