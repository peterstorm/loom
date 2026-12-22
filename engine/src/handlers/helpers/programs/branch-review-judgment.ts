/** The Branch Review of a working directory (loom#425): Git's change set and bytes, against what the ledger says was read. */
import { judgeBranchReview, type BranchReviewVerdict, type ChangedFile, type PlacedReview } from "../../../core/branch-review";
import { sha256Bytes } from "../../../core/digest";
import { failure, success, type DomainResult } from "../../../core/orchestration-contract/identity";
import { changedPathUnion } from "../../../core/scope-classification";
import type { ObservedTaskFile } from "../../../core/task-record";
import { repositoryLedger } from "../../../orchestration/branch-review-ledger";
import { observeDeclaredFiles } from "../../../orchestration/task-record-file";
import { spawnGit, type GitSpawn } from "../../../utils/git-execution-policy";
import { resolveCanonicalGitRepositoryRoot } from "../../../utils/workspace-digest";
import { commitsSince, deriveChangedPaths } from "./changed-paths";

/** A review reads files, never a link's target, so a symlink's bytes are named so no reviewed file can equal them. */
const changedFileOf = (file: ObservedTaskFile): ChangedFile => ({
  path: file.path,
  sha256: "symlinkTarget" in file ? `symlink:${sha256Bytes(file.symlinkTarget)}` : file.bytes === null ? null : sha256Bytes(file.bytes),
});

/** Judge the branch checked out at `cwd` against the repository's ledger. Read-only; lets a Git fault throw. */
export function judgeBranchAt(cwd: string): DomainResult<BranchReviewVerdict, string> {
  const root = resolveCanonicalGitRepositoryRoot(cwd);
  if (!root.ok) return failure(`no Git repository was found from ${cwd}: ${JSON.stringify(root.error)}`);
  const spawn: GitSpawn = (args, options) => spawnGit(args, { cwd: root.value, ...options });
  const { authority } = deriveChangedPaths(spawn);
  const files = observeDeclaredFiles(root.value, changedPathUnion(authority));
  if (!files.ok) return files;
  const ledger = repositoryLedger(root.value);
  if (!ledger.ok) return ledger;
  const records = ledger.value.read();
  if (!records.ok) return records;
  const base = authority.base_revision;
  const branch = commitsSince(base, authority.head_revision, spawn);
  const reviews = records.value.flatMap((record): readonly PlacedReview[] =>
    record.kind === "branch-review" && (record.headRevision === base || branch.has(record.headRevision))
      ? [{ record, commits: commitsSince(base, record.headRevision, spawn) }]
      : []);
  return success(judgeBranchReview(files.value.map(changedFileOf), reviews));
}
