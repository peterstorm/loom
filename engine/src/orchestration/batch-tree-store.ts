/**
 * The files of the repository a run's batches read, kept in its Run Directory
 * (loom#481, ADR-0181). Each batch has one write-once record, named by its first
 * request, so a request id finds it and printing the batch again keeps it.
 */
import { z } from "zod/v4";
import { isPrintedAgain, latestBatch, reportChanges, type BatchRequest, type BatchTree, type TreeChangeReport, type TreeFile } from "../core/batch-tree";
import { sha256Hex } from "../core/digest";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { describeCause } from "../utils/describe-cause";
import { observeWorkspaceFiles, workspaceFailureMessage } from "../utils/workspace-digest";

/** Every file of the repository around a path, or why they could not be read. */
export type ObserveTree = (startPath: string) => DomainResult<Readonly<{ root: string; files: readonly TreeFile[] }>, string>;

/** The production observer: every file Git shows in the repository, committed or not, and none it ignores. */
export const observeRepositoryTree: ObserveTree = (startPath) => {
  const observed = observeWorkspaceFiles(startPath);
  return observed.ok ? observed : failure(workspaceFailureMessage(observed.error));
};

type Failure = Readonly<{ message: string }>;
/** What the store needs of a Run Directory: the requests it issued, and its artifacts. */
export type BatchRun = Readonly<{
  readIssuedRequests: () => DomainResult<readonly Readonly<{ requestId: string }>[], Failure>;
  readArtifactBytes: (path: string) => DomainResult<Uint8Array | null, Failure>;
  publishArtifactSet: (artifacts: readonly Readonly<{ relativePath: string; bytes: readonly number[] }>[]) => Promise<DomainResult<unknown, Failure>>;
}>;

const BATCH_TREE = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("batch-tree"),
  root: z.string().min(1),
  issued: z.number().int().positive(),
  requests: z.array(z.strictObject({ requestId: z.string().min(1), role: z.string().min(1) })).min(1),
  files: z.array(z.strictObject({ path: z.string().min(1), digest: z.string().regex(/^[0-9a-f]{64}$/) })),
});

const CLOSED = "batch-trees/closed.json";
const recordPath = (requestId: string): string => `batch-trees/${sha256Hex(requestId)}.json`;

async function publish(run: BatchRun, relativePath: string, body: unknown): Promise<string | null> {
  const published = await run.publishArtifactSet([{ relativePath, bytes: [...Buffer.from(JSON.stringify(body))] }]);
  return published.ok ? null : published.error.message;
}

function readRecord(run: BatchRun, path: string): DomainResult<BatchTree | null, string> {
  const bytes = run.readArtifactBytes(path);
  if (!bytes.ok) return failure(bytes.error.message);
  if (bytes.value === null) return success(null);
  try {
    const parsed = BATCH_TREE.safeParse(JSON.parse(new TextDecoder().decode(bytes.value)));
    return parsed.success ? success(parsed.data) : failure(`${path} is not a batch tree: ${z.prettifyError(parsed.error)}`);
  } catch (cause) {
    return failure(`${path} is not JSON: ${describeCause(cause)}`);
  }
}

/** The run's latest recorded batch and how many requests it has issued; no batch once the run closed. */
function latestRecorded(run: BatchRun): DomainResult<Readonly<{ batch: BatchTree | null; issued: number }>, string> {
  const issued = run.readIssuedRequests();
  if (!issued.ok) return failure(issued.error.message);
  const closed = run.readArtifactBytes(CLOSED);
  if (!closed.ok) return failure(closed.error.message);
  if (closed.value !== null) return success({ batch: null, issued: issued.value.length });
  const batches: BatchTree[] = [];
  for (const { requestId } of issued.value) {
    const record = readRecord(run, recordPath(requestId));
    if (!record.ok) return record;
    if (record.value !== null) batches.push(record.value);
  }
  return success({ batch: latestBatch(batches), issued: issued.value.length });
}

/** What changed in the repository since the run's latest batch was printed, or null when nothing did. */
export function changesSinceBatch(run: BatchRun, observe: ObserveTree): TreeChangeReport | null {
  const latest = latestRecorded(run);
  if (!latest.ok) return { kind: "not-compared", reason: latest.error };
  if (latest.value.batch === null) return null;
  const now = observe(latest.value.batch.root);
  return now.ok ? reportChanges(latest.value.batch, now.value.files) : { kind: "not-compared", reason: now.error };
}

/** Keep the repository as it is while `requests` go out, or say why it could not be kept. */
export async function keepBatchTree(run: BatchRun, requests: readonly BatchRequest[], startPath: string, observe: ObserveTree): Promise<string | null> {
  const [first] = requests;
  if (first === undefined) return null;
  const latest = latestRecorded(run);
  if (!latest.ok) return latest.error;
  if (latest.value.batch !== null && isPrintedAgain(latest.value.batch, requests)) return null;
  const now = observe(startPath);
  if (!now.ok) return now.error;
  const batch: BatchTree = { root: now.value.root, issued: latest.value.issued, requests, files: now.value.files };
  return publish(run, recordPath(first.requestId), { schemaVersion: 1, kind: "batch-tree", ...batch });
}

/** The run is done, so what changes from now on is somebody's work: a later resume compares nothing. */
export const closeBatchTrees = (run: BatchRun): Promise<string | null> => publish(run, CLOSED, { schemaVersion: 1, kind: "batch-trees-closed" });
