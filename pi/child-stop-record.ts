/**
 * What a Pi child leaves for its parent about its own stops (ADR-0216, loom#624):
 * how its last check ended, how often it was held open, and — when an
 * implementation child's checks all decided cleanly on a stable workspace and
 * ledger — an HMAC-bound receipt over the exact tree and ledger digests so the
 * parent can verify and reuse the result instead of re-running the test
 * runners. One file per child beside its block counters, keyed as they are,
 * and removed with them once the parent has settled the child.
 *
 * The receipt is verified strictly against the parent's grant-derived key and
 * live workspace/ledger observations; anything missing, tampered, or drifted
 * causes the parent to re-run every stop check from scratch. Nothing here is
 * completion evidence: the Wave Gate still judges every Task.
 *
 * Total: every function returns its fault as data and none throws.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { match } from "ts-pattern";
import { subagentDir } from "../engine/src/config";
import { artifactDigestOfBytes, isSha256Hex } from "../engine/src/core/digest";
import { parseImplementationAuthorityDigest, type ImplementationAuthorityDigest } from "../engine/src/core/implementation-completion";
import { parseHoldCount, type HoldCount } from "../engine/src/core/open-stop-checks";
import { parseArtifactDigest, type ArtifactDigest } from "../engine/src/core/orchestration-contract";
import { failure, success, type DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { compareStrings } from "../engine/src/core/ordering";
import { isRecord } from "../engine/src/core/plain-record";
import type { LedgerObservation } from "../engine/src/core/red-then-green-types";
import { exactKeys } from "../engine/src/core/task-record";
import { clearAgentBlocks } from "../engine/src/handlers/subagent-stop/stop-block-counters";
import type { SessionId } from "../engine/src/machine";
import type { AgentId } from "../engine/src/machine/evidence";
import { readJsonRecord, writeTaskRecordFile } from "../engine/src/orchestration/task-record-file";
import type { TaskGraph } from "../engine/src/types";
import { describeCause } from "../engine/src/utils/describe-cause";
import {
  workspaceFailureMessage,
  type WorkspaceDigestObservation,
  type WorkspaceDigestOptions,
  type WorkspaceDigestResult,
} from "../engine/src/utils/workspace-digest";
import type { StopReceiptKey } from "./write-grant";

/**
 * The type of the message that holds a child open. A launcher of a Pi child sees it as an entry Pi
 * appended to the session. The stream of a child on `claude` has no such entry: there the hold is
 * a user's text that begins with `Stop hook feedback`.
 */
export const CHILD_HOLD_MESSAGE = "loom-stop-check";

export const CHILD_STOP_RECEIPT_VERSION = 1 as const;
const LEDGER_DIGEST_DOMAIN = "loom-pi-child-ledger-v1\0";

/** Validated 64-lowercase-hex HMAC-SHA256 tag minted by `signChildStopReceipt` or `parseChildStop`. */
export type ReceiptMac = string & { readonly __brand: "ReceiptMac" };

/**
 * Unsigned payload of an implementation child's completed stop check (loom#624).
 * Binds the exact Task, attempt authority, frozen manifest digest, workspace
 * tree digest, child ledger epoch digest, and report line.
 */
export type ChildStopCheckReceiptPayload = Readonly<{
  version: typeof CHILD_STOP_RECEIPT_VERSION;
  taskId: string;
  attempt: ImplementationAuthorityDigest;
  manifestDigest: ArtifactDigest | null;
  workspaceDigest: ArtifactDigest;
  ledgerDigest: ArtifactDigest;
  reportLine: string | null;
}>;

/**
 * HMAC-signed receipt binding an implementation child's stop-check result to
 * its write-grant key and exact digests (not completion evidence, since the
 * grant token is present in the child's prompt).
 */
export type ChildStopCheckReceipt = ChildStopCheckReceiptPayload & Readonly<{ mac: ReceiptMac }>;

/** Live parent observations the receipt must match before the parent skips re-running stop checks. */
export type ChildStopReceiptExpectation = Readonly<{
  taskId: string;
  attempt: ImplementationAuthorityDigest;
  manifestDigest: ArtifactDigest | null;
  workspaceDigest: ArtifactDigest;
  ledgerDigest: ArtifactDigest;
}>;

/** Outcome of verifying a child stop-check receipt against the grant key and live parent observations. */
export type ChildStopReceiptVerification =
  | Readonly<{ kind: "verified"; reportLine: string | null }>
  | Readonly<{ kind: "rejected"; reason: string }>;

/** How a child's last check ended. `holds` counts every hold up to it. */
export type KeptChildStop = Readonly<{ holds: HoldCount }> & (
  /** It held the child. The next check replaces this, so a child that leaves it ended before it was checked again. */
  | Readonly<{ kind: "held" }>
  /** It decided, and let the child end. Carries a signed receipt when an implementation child's workspace and ledger stayed stable. */
  | Readonly<{ kind: "judged"; receipt?: ChildStopCheckReceipt }>
  /** It let the child end without deciding. */
  | Readonly<{ kind: "undecided"; reason: string }>
  /** It failed itself. */
  | Readonly<{ kind: "faulted"; reason: string }>
);

/** What a parent finds of a child's stops. */
export type ChildStop =
  | KeptChildStop
  | Readonly<{ kind: "unchecked" }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

const UNCHECKED: ChildStop = Object.freeze({ kind: "unchecked" });

/** The key of one child's counters and record. Made only by `childStopKey`. */
export type ChildStopKey = string & { readonly __brand: "ChildStopKey" };

/** The key of the child `parentSession` spawned under the grant of `agentId`. */
export const childStopKey = (parentSession: SessionId, agentId: AgentId): ChildStopKey => `${parentSession}.${agentId}` as ChildStopKey;

export const childStopPath = (key: ChildStopKey): string => join(subagentDir(), `${key}.pi-child-stop.json`);

/**
 * The protected completion report paths the stop-check runners write under the
 * completion report root for this TaskGraph, so workspace digests before,
 * after, and in the parent exclude the exact runner reports. Pure.
 */
export function stopCheckReportPaths(graph: TaskGraph): readonly string[] {
  const manifest = graph.verification_manifest;
  if (manifest === undefined) return Object.freeze([]);
  const paths = new Set<string>();
  if (manifest.acceptanceRunner !== undefined) paths.add(manifest.acceptanceRunner.report.path);
  if (manifest.affectedRunner !== undefined) paths.add(manifest.affectedRunner.report.path);
  for (const toolchain of manifest.toolchainRunners ?? []) {
    paths.add(toolchain.runner.report.path);
  }
  return Object.freeze([...paths].sort(compareStrings));
}

/**
 * Canonical SHA-256 digest of a readable child ledger epoch, or null when the
 * epoch could not be read. Pure.
 */
export function ledgerDigestOf(ledger: LedgerObservation): ArtifactDigest | null {
  return ledger.kind === "read"
    ? artifactDigestOfBytes(Buffer.from(`${LEDGER_DIGEST_DOMAIN}${JSON.stringify(ledger.events)}`, "utf-8"))
    : null;
}

/** Inputs needed to observe a live `ChildStopReceiptExpectation` on either child or parent. */
export type ChildStopReceiptObservationInput = Readonly<{
  taskId: string;
  attempt: ImplementationAuthorityDigest;
  loadGraph: () => TaskGraph;
  codeRoot: string;
  ledger: LedgerObservation;
  observeDigest: (startPath: string, options?: WorkspaceDigestOptions) => WorkspaceDigestResult<WorkspaceDigestObservation>;
}>;

/**
 * One shared observation seam for child minting (before/after) and parent
 * verification (loom#624): reads the ledger digest, loads the TaskGraph,
 * derives its stop-check report exclusions, and hashes the workspace tree.
 * Total: returns any failure as a descriptive error string.
 */
export function observeChildStopReceiptExpectation(
  input: ChildStopReceiptObservationInput,
): DomainResult<ChildStopReceiptExpectation, string> {
  const ledgerDigest = ledgerDigestOf(input.ledger);
  if (ledgerDigest === null) return failure("child ledger epoch unreadable");
  let loaded: TaskGraph;
  try {
    loaded = input.loadGraph();
  } catch (error) {
    return failure(`task graph unreadable: ${describeCause(error)}`);
  }
  const workspace = input.observeDigest(input.codeRoot, { completionReportPaths: stopCheckReportPaths(loaded) });
  if (!workspace.ok) return failure(`workspace digest unavailable: ${workspaceFailureMessage(workspace.error)}`);
  return success(Object.freeze({
    taskId: input.taskId,
    attempt: input.attempt,
    manifestDigest: loaded.verification_manifest?.manifestDigest ?? null,
    workspaceDigest: workspace.value.digest,
    ledgerDigest,
  }));
}

function receiptMac(key: StopReceiptKey, payload: ChildStopCheckReceiptPayload): ReceiptMac {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify({
      version: payload.version,
      taskId: payload.taskId,
      attempt: payload.attempt,
      manifestDigest: payload.manifestDigest,
      workspaceDigest: payload.workspaceDigest,
      ledgerDigest: payload.ledgerDigest,
      reportLine: payload.reportLine,
    }))
    .digest("hex") as ReceiptMac;
}

/** Sign a child stop-check receipt with the grant's derived stop-receipt key. Pure. */
export function signChildStopReceipt(
  key: StopReceiptKey,
  payload: Omit<ChildStopCheckReceiptPayload, "version">,
): ChildStopCheckReceipt {
  const full: ChildStopCheckReceiptPayload = Object.freeze({ version: CHILD_STOP_RECEIPT_VERSION, ...payload });
  return Object.freeze({ ...full, mac: receiptMac(key, full) });
}

/**
 * Verify a child stop-check receipt against the parent's grant-derived key and
 * live observations (format-guarded constant-time MAC comparison first). Pure
 * and total: malformed MAC strings return `rejected` without throwing.
 */
export function verifyChildStopReceipt(
  key: StopReceiptKey,
  receipt: ChildStopCheckReceipt,
  expected: ChildStopReceiptExpectation,
): ChildStopReceiptVerification {
  if (!isSha256Hex(receipt.mac)) {
    return Object.freeze({ kind: "rejected", reason: "receipt MAC mismatch" });
  }
  const expectedMac = receiptMac(key, receipt);
  if (!timingSafeEqual(Buffer.from(expectedMac, "hex"), Buffer.from(receipt.mac, "hex"))) {
    return Object.freeze({ kind: "rejected", reason: "receipt MAC mismatch" });
  }
  if (receipt.taskId !== expected.taskId) {
    return Object.freeze({ kind: "rejected", reason: `receipt Task ${receipt.taskId} does not match ${expected.taskId}` });
  }
  if (receipt.attempt !== expected.attempt) {
    return Object.freeze({ kind: "rejected", reason: "receipt attempt authority does not match" });
  }
  if (receipt.manifestDigest !== expected.manifestDigest) {
    return Object.freeze({ kind: "rejected", reason: "verification manifest changed since child stop check" });
  }
  if (receipt.workspaceDigest !== expected.workspaceDigest) {
    return Object.freeze({ kind: "rejected", reason: "workspace digest drifted since child stop check" });
  }
  if (receipt.ledgerDigest !== expected.ledgerDigest) {
    return Object.freeze({ kind: "rejected", reason: "child ledger changed since child stop check" });
  }
  return Object.freeze({ kind: "verified", reportLine: receipt.reportLine });
}

const RECEIPT_KEYS = ["version", "taskId", "attempt", "manifestDigest", "workspaceDigest", "ledgerDigest", "reportLine", "mac"] as const;

function parseChildStopReceipt(raw: unknown): DomainResult<ChildStopCheckReceipt, string> {
  if (!isRecord(raw)) return failure("the record's receipt must be an object");
  const shape = exactKeys(raw, RECEIPT_KEYS, "the record's receipt");
  if (shape !== null) return failure(shape);
  if (raw.version !== CHILD_STOP_RECEIPT_VERSION) return failure(`the record's receipt version must be ${CHILD_STOP_RECEIPT_VERSION}`);
  if (typeof raw.taskId !== "string" || raw.taskId.trim() === "") return failure("the record's receipt taskId must be a non-empty string");
  const attempt = parseImplementationAuthorityDigest(raw.attempt, "the record's receipt attempt");
  if (!attempt.ok) return failure(attempt.error.errors.join("; "));
  let manifestDigest: ArtifactDigest | null = null;
  if (raw.manifestDigest !== null) {
    const parsedManifest = parseArtifactDigest(raw.manifestDigest);
    if (!parsedManifest.ok) return failure(`the record's receipt manifestDigest is invalid: ${parsedManifest.error.message}`);
    manifestDigest = parsedManifest.value;
  }
  const workspaceDigest = parseArtifactDigest(raw.workspaceDigest);
  if (!workspaceDigest.ok) return failure(`the record's receipt workspaceDigest is invalid: ${workspaceDigest.error.message}`);
  const ledgerDigest = parseArtifactDigest(raw.ledgerDigest);
  if (!ledgerDigest.ok) return failure(`the record's receipt ledgerDigest is invalid: ${ledgerDigest.error.message}`);
  if (raw.reportLine !== null && typeof raw.reportLine !== "string") return failure("the record's receipt reportLine must be a string or null");
  if (!isSha256Hex(raw.mac)) return failure("the record's receipt mac must be 64 lowercase hex characters");
  return success(Object.freeze({
    version: CHILD_STOP_RECEIPT_VERSION,
    taskId: raw.taskId,
    attempt: attempt.value,
    manifestDigest,
    workspaceDigest: workspaceDigest.value,
    ledgerDigest: ledgerDigest.value,
    reportLine: raw.reportLine,
    mac: raw.mac as ReceiptMac,
  }));
}

/** Parse one raw JSON child stop record into a validated `ChildStop`. Pure and total. */
export function parseChildStop(raw: unknown): DomainResult<ChildStop, string> {
  if (!isRecord(raw)) return failure("the record must be an object");
  const { kind } = raw;
  if (kind === "held") {
    const shape = exactKeys(raw, ["kind", "holds"], "the record");
    if (shape !== null) return failure(shape);
    const holds = parseHoldCount(raw.holds);
    return holds === null ? failure("the record's holds must be a non-negative integer") : success(Object.freeze({ kind, holds }));
  }
  if (kind === "judged") {
    const hasReceipt = Object.hasOwn(raw, "receipt");
    const shape = exactKeys(raw, hasReceipt ? ["kind", "holds", "receipt"] : ["kind", "holds"], "the record");
    if (shape !== null) return failure(shape);
    const holds = parseHoldCount(raw.holds);
    if (holds === null) return failure("the record's holds must be a non-negative integer");
    if (!hasReceipt) return success(Object.freeze({ kind, holds }));
    const receipt = parseChildStopReceipt(raw.receipt);
    return receipt.ok ? success(Object.freeze({ kind, holds, receipt: receipt.value })) : receipt;
  }
  if (kind === "undecided" || kind === "faulted") {
    const shape = exactKeys(raw, ["kind", "holds", "reason"], "the record");
    if (shape !== null) return failure(shape);
    const holds = parseHoldCount(raw.holds);
    if (holds === null) return failure("the record's holds must be a non-negative integer");
    return typeof raw.reason === "string"
      ? success(Object.freeze({ kind, holds, reason: raw.reason }))
      : failure("the record's reason must be a string");
  }
  return failure("the record's kind must be held, judged, undecided or faulted");
}

/** Keep how the child's last check ended, in place of the one before. Why it could not be kept, or null: then the one before is gone too, where it can be. */
export function keepChildStop(key: ChildStopKey, stop: KeptChildStop): string | null {
  const written = writeTaskRecordFile(childStopPath(key), JSON.stringify(stop), subagentDir());
  if (written.ok) return null;
  const stale = removedRecord(key);
  return stale === null ? written.error : `${written.error}; an earlier one may still stand: ${stale}`;
}

export function readChildStop(key: ChildStopKey): ChildStop {
  const read = readJsonRecord(childStopPath(key), UNCHECKED, parseChildStop);
  return read.ok ? read.value : Object.freeze({ kind: "unreadable", reason: read.error });
}

/** Remove the child's record. Why it stays, or null. */
function removedRecord(key: ChildStopKey): string | null {
  try {
    rmSync(childStopPath(key), { force: true });
    return null;
  } catch (cause) {
    return describeCause(cause);
  }
}

/** Forget a settled child's record and its block counts. Why each file that stays could not be removed. */
export function forgetChildStop(key: ChildStopKey): readonly string[] {
  const stays = removedRecord(key);
  return [...clearAgentBlocks(key), ...(stays === null ? [] : [stays])];
}

const MISSING_CAUSES =
  "its Pi is older than 0.87.0, it ran on `agy`, its run was aborted, failed or ended first, "
  + "the hook before its end got no answer from the process that judges it, or its record could not be written";

/** What the last check came to, after the holds before it. */
const lastCheck = (holds: HoldCount, came: string): string =>
  holds === 0 ? `this child's last check of itself ${came}` : `this child was held open ${holds} time(s), and its last check of itself ${came}`;

/** What the parent's note adds about the child, or null for one that was judged and never held. */
export const describeChildStop = (stop: ChildStop): string | null =>
  match(stop)
    .with({ kind: "unchecked" }, () => `this child left no word that it checked itself: ${MISSING_CAUSES}`)
    .with({ kind: "unreadable" }, ({ reason }) => `whether this child checked itself cannot be read: ${reason}`)
    .with({ kind: "held" }, ({ holds }) => `this child was held open ${holds} time(s), and ended before it was checked again`)
    .with({ kind: "judged" }, ({ holds }) => holds === 0 ? null : `this child checked itself and was held open ${holds} time(s) before it ended`)
    .with({ kind: "undecided" }, ({ holds, reason }) => lastCheck(holds, `did not decide: ${reason}`))
    .with({ kind: "faulted" }, ({ holds, reason }) => lastCheck(holds, `failed: ${reason}`))
    .exhaustive();
