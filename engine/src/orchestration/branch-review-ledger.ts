/**
 * The Branch Review ledger (loom#425): what completed reviews read, and which
 * Fix Rounds are closed, one small file per publication.
 *
 * It is kept per repository, not per worktree: every worktree shares the
 * repository's common Git directory, whose path names the ledger's directory.
 * A record repeats facts the Run Directory holds, so it says what was
 * reviewed even after the worktree with that Run Directory is gone.
 *
 * Every refusal is data; nothing here throws.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { branchReviewDir } from "../config";
import { parseRecorded, type BranchRecord, type Recorded } from "../core/branch-review";
import { sha256Hex } from "../core/digest";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { describeCause } from "../utils/describe-cause";
import { isAbsence, readFileOrAbsence } from "../utils/file-absence";
import { runGit } from "../utils/git-execution-policy";
import { writeTaskRecordFile } from "./task-record-file";

export type BranchReviewLedger = Readonly<{
  /** Every record of the repository. One that cannot be read refuses them all: it may be the one that matters. */
  read: () => DomainResult<readonly Recorded[], string>;
  /** Keep `record`, after every record already there. A publication already kept stays as it is, in its first place. */
  keep: (record: BranchRecord) => DomainResult<string, string>;
}>;

const publicationDigest = (record: BranchRecord): string =>
  record.kind === "branch-review" ? record.publication.resultDigest : record.publication.dispositionDigest;
/** The locator is part of the name: two Runs may publish the same bytes. */
const fileName = (record: BranchRecord): string =>
  `${record.kind}.${sha256Hex(`${record.publication.locator}\0${publicationDigest(record)}`)}.json`;

function readRecord(path: string): DomainResult<Recorded, string> {
  const read = readFileOrAbsence(path);
  if (read.kind !== "bytes") return failure(`${path} cannot be read: ${read.kind === "refused" ? describeCause(read.cause) : "no file is there"}`);
  try {
    const record = parseRecorded(JSON.parse(new TextDecoder().decode(read.bytes)));
    return record.ok ? record : failure(`${path}: ${record.error}`);
  } catch (cause) {
    return failure(`${path} is not JSON: ${describeCause(cause)}`);
  }
}

function readRecords(directory: string): DomainResult<readonly Recorded[], string> {
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch (cause) {
    return isAbsence(cause) ? success([]) : failure(`the review records in ${directory} cannot be listed: ${describeCause(cause)}`);
  }
  const records: Recorded[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const record = readRecord(join(directory, name));
    if (!record.ok) return record;
    records.push(record.value);
  }
  return success(records);
}

function keepRecord(directory: string, record: BranchRecord): DomainResult<string, string> {
  const path = join(directory, fileName(record));
  const kept = readRecords(directory);
  if (!kept.ok) return kept;
  if (existsSync(path)) return success(path);
  const recorded: Recorded = { sequence: 1 + kept.value.reduce((last, { sequence }) => Math.max(last, sequence), 0), record };
  return writeTaskRecordFile(path, `${JSON.stringify(recorded, null, 2)}\n`, directory);
}

/** The ledger kept in `directory`. */
export const ledgerIn = (directory: string): BranchReviewLedger => Object.freeze({
  read: () => readRecords(directory),
  keep: (record) => keepRecord(directory, record),
});

/** The ledger of the repository `cwd` is in, or why there is none. */
export function repositoryLedger(cwd: string, root: string = branchReviewDir()): DomainResult<BranchReviewLedger, string> {
  try {
    const common = realpathSync(resolve(cwd, runGit(["rev-parse", "--git-common-dir"], { output: "text", cwd }).trim()));
    return success(ledgerIn(join(root, sha256Hex(common).slice(0, 16))));
  } catch (cause) {
    return failure(`the repository at ${cwd} cannot be named: ${describeCause(cause)}`);
  }
}
