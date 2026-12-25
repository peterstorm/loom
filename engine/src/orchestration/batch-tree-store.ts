/**
 * The log of what a run's batches read, kept in its Run Directory (loom#481,
 * ADR-0181): one write-once entry per batch, numbered in the order they were
 * printed, and a last one that closes it. The number is the entry's only name,
 * because two batches may share requests: a retry is printed together with the
 * reviewers that are still out.
 */
import { realpathSync } from "node:fs";
import { dirname, relative, sep } from "node:path";
import { z } from "zod/v4";
import { isProjectPath, settleTree, type PrintedStep, type TreeChangeReport, type TreeLogEntry, type TreeNow } from "../core/batch-tree";
import { failure, parseArtifactDigest, success, type ArtifactDigest, type DomainResult } from "../core/orchestration-contract/identity";
import { parseReviewPath, type ReviewPath } from "../core/review-path";
import { describeCause } from "../utils/describe-cause";
import { observeWorkspaceFiles, workspaceFailureMessage } from "../utils/workspace-digest";

type Failure = Readonly<{ message: string }>;
/** What the log needs of a Run Directory. */
export type BatchRun = Readonly<{
  runDirectory: string;
  readArtifactBytes: (path: string) => DomainResult<Uint8Array | null, Failure>;
  publishArtifactSet: (artifacts: readonly Readonly<{ relativePath: string; bytes: readonly number[] }>[]) => Promise<DomainResult<unknown, Failure>>;
}>;

/** The project files of the repository around a path, without the records of `runDirectory` and the runs beside it. */
export type ObserveTree = (startPath: string, runDirectory: string) => TreeNow;

/** Whether a path of `root` lies beneath `directory`, which may be anywhere. None does when it is `root` itself, or runs kept at the root would hide the project. */
function beneath(root: string, directory: string): (path: string) => boolean {
  const inRoot = relative(root, directory).split(sep).join("/");
  return (path) => inRoot !== "" && `${path}/`.startsWith(`${inRoot}/`);
}

/** The production observer: every file on disk that Git shows, committed or not. */
export const observeRepositoryTree: ObserveTree = (startPath, runDirectory) => {
  const observed = observeWorkspaceFiles(startPath, (root) => {
    const run = realpathSync(runDirectory);
    const [ofRun, ofRunsRoot] = [beneath(root, run), beneath(root, dirname(run))];
    return (path) => !isProjectPath(path) || ofRun(path) || ofRunsRoot(path);
  });
  return observed.ok ? observed : failure(workspaceFailureMessage(observed.error));
};

const REQUEST = z.strictObject({ requestId: z.string().min(1), role: z.string().min(1) });
const FILE = z.strictObject({
  path: z.custom<ReviewPath>((raw) => parseReviewPath(raw).ok, "not a path in a repository"),
  digest: z.custom<ArtifactDigest>((raw) => parseArtifactDigest(raw).ok, "not a SHA-256 digest"),
});
const ENTRY = z.discriminatedUnion("kind", [
  z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("batch-tree"), root: z.string().min(1), requests: z.tuple([REQUEST], REQUEST), files: z.array(FILE) }),
  z.strictObject({ schemaVersion: z.literal(1), kind: z.literal("closed") }),
]);

const entryPath = (number: number): string => `batch-trees/${number}.json`;

function parseEntry(path: string, bytes: Uint8Array): DomainResult<TreeLogEntry, string> {
  try {
    const parsed = ENTRY.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? success(parsed.data) : failure(`${path} is not a batch tree: ${z.prettifyError(parsed.error)}`);
  } catch (cause) {
    return failure(`${path} is not JSON: ${describeCause(cause)}`);
  }
}

/** The log's last entry, null while it has none, and the path its next one takes. */
function readLog(run: BatchRun): DomainResult<Readonly<{ last: TreeLogEntry | null; next: string }>, string> {
  let last: Readonly<{ path: string; bytes: Uint8Array }> | null = null;
  for (let number = 1; ; number += 1) {
    const path = entryPath(number);
    const read = run.readArtifactBytes(path);
    if (!read.ok) return failure(read.error.message);
    if (read.value !== null) {
      last = { path, bytes: read.value };
      continue;
    }
    if (last === null) return success({ last: null, next: path });
    const entry = parseEntry(last.path, last.bytes);
    return entry.ok ? success({ last: entry.value, next: path }) : entry;
  }
}

/** What an action says of the tree, or null; and why its entry could not be kept, or null. */
export type SettledTree = Readonly<{ report: TreeChangeReport | null; notKept: string | null }>;
const SILENT: SettledTree = Object.freeze({ report: null, notKept: null });

/**
 * Compare the repository with how it was when the run's last batch went out,
 * and log what `step` does. The tree is read once for both, so nothing written
 * in between goes unnamed. `startPath` finds the repository of a run's first
 * batch; every later one reads the same.
 */
export async function settleBatchTree(
  run: BatchRun,
  step: PrintedStep,
  startPath: () => DomainResult<string, string>,
  observe: ObserveTree,
): Promise<SettledTree> {
  const log = readLog(run);
  if (!log.ok) return { report: { kind: "not-compared", reason: log.error }, notKept: null };
  const { last, next } = log.value;
  if (last?.kind === "closed" || (last === null && step.kind !== "sends")) return SILENT;
  const start = last === null ? startPath() : success(last.root);
  const { report, entry } = settleTree(last, step, start.ok ? observe(start.value, run.runDirectory) : start);
  if (entry === null) return { report, notKept: null };
  const kept = await run.publishArtifactSet([{ relativePath: next, bytes: [...Buffer.from(JSON.stringify({ schemaVersion: 1, ...entry }))] }]);
  if (kept.ok) return { report, notKept: null };
  const notKept = kept.error.message;
  return { report: report ?? { kind: "not-compared", reason: `what changes from now on cannot be told: ${notKept}` }, notKept };
}
