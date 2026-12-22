/**
 * `helper branch-review` (loom#425): has everything this branch changed been
 * reviewed as it stands now?
 * Usage: bun cli.ts helper branch-review
 *
 * It compares each changed file's bytes with the ones the repository's
 * completed reviews read. Read-only, and it needs no TaskGraph. Exit 0 when
 * every changed file was read and no critical stands, 2 when a review or a
 * repair is still owed, 1 when it could not tell.
 */
import { judgeBranchReview, renderBranchReview, type BranchReviewVerdict, type ChangedFile, type PlacedReview } from "../../core/branch-review";
import { sha256Bytes } from "../../core/digest";
import { failure, success, type DomainResult } from "../../core/orchestration-contract/identity";
import { changedPathUnion } from "../../core/scope-classification";
import type { ObservedTaskFile } from "../../core/task-record";
import { repositoryLedger } from "../../orchestration/branch-review-ledger";
import { observeDeclaredFiles } from "../../orchestration/task-record-file";
import type { HookHandler, HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";
import { spawnGit, type GitSpawn } from "../../utils/git-execution-policy";
import { resolveCanonicalGitRepositoryRoot } from "../../utils/workspace-digest";
import { commitsSince, deriveChangedPaths } from "./programs/changed-paths";

export type BranchReviewPorts = Readonly<{ cwd: () => string; write: (text: string) => void }>;

const PRODUCTION_PORTS: BranchReviewPorts = Object.freeze({
  cwd: () => process.cwd(),
  write: (text: string) => { process.stdout.write(text); },
});

/** A review reads files, never a link's target, so a symlink's bytes are named so no reviewed file can equal them. */
const changedFileOf = (file: ObservedTaskFile): ChangedFile => ({
  path: file.path,
  sha256: "symlinkTarget" in file ? `symlink:${sha256Bytes(file.symlinkTarget)}` : file.bytes === null ? null : sha256Bytes(file.bytes),
});

function judgeAt(cwd: string): DomainResult<BranchReviewVerdict, string> {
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

const refuse = (message: string): HookResult => ({ kind: "error", message: `branch-review: ${message}` });

export function createBranchReviewHandler(ports: BranchReviewPorts = PRODUCTION_PORTS): HookHandler {
  return async (_stdin, args) => {
    if (args.length > 0) return refuse(`takes no arguments, got: ${args.join(" ")}`);
    try {
      const judged = judgeAt(ports.cwd());
      if (!judged.ok) return refuse(judged.error);
      const text = renderBranchReview(judged.value);
      if (judged.value.kind !== "unchanged" && judged.value.kind !== "reviewed") return { kind: "block", message: text };
      ports.write(`${text}\n`);
      return { kind: "passthrough" };
    } catch (cause) {
      return refuse(describeCause(cause));
    }
  };
}

const handler: HookHandler = createBranchReviewHandler();

export default handler;
