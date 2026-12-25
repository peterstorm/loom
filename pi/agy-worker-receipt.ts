/**
 * Parent-owned receipt session and fail-closed verification for one agy worker.
 *
 * The receipt directory and per-spawn token live in a private temp directory
 * outside the disposable worktree. The worker plugin hook writes the receipt
 * from its inherited environment; the model has no shell or outside-workspace
 * file access. A successful agy result is accepted only when the receipt binds
 * the token, conversation, hook lifecycle and read-only tool policy.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_WORKER_RECEIPT_FILE,
  AGY_WORKER_RECEIPT_MAX_BYTES,
  verifyAgyWorkerReceipt,
} from "../engine/src/core/agy-worker-receipt";
import type { DomainResult } from "../engine/src/core/orchestration-contract";
import type { AgyWorkerResult } from "./agy-worker";
import {
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
} from "./agy-worker-boundary";

export const AGY_WORKER_RECEIPT_FAILURE_PREFIX = "agy worker receipt verification failed";

type AgyWorkerReceiptSession = Readonly<{
  directory: string;
  token: string;
}>;

type AgyWorkerReceiptReadError = Readonly<{ message: string }>;

function createReceiptSession(): AgyWorkerReceiptSession {
  const directory = mkdtempSync(join(tmpdir(), "loom-agy-worker-receipt-"));
  chmodSync(directory, 0o700);
  return Object.freeze({ directory, token: randomBytes(32).toString("hex") });
}

function receiptEnvOf(session: AgyWorkerReceiptSession): Readonly<Record<string, string>> {
  return Object.freeze({
    [AGY_WORKER_RECEIPT_DIR_ENV]: session.directory,
    [AGY_WORKER_RECEIPT_TOKEN_ENV]: session.token,
  });
}

function readFailure(message: string): DomainResult<string, AgyWorkerReceiptReadError> {
  return Object.freeze({ ok: false as const, error: Object.freeze({ message }) });
}

function readReceiptRaw(session: AgyWorkerReceiptSession): DomainResult<string, AgyWorkerReceiptReadError> {
  const path = join(session.directory, AGY_WORKER_RECEIPT_FILE);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      return readFailure(`agy worker hook receipt at ${path} is not a regular file`);
    }
    if (stat.size > AGY_WORKER_RECEIPT_MAX_BYTES) {
      return readFailure(`agy worker hook receipt exceeds ${AGY_WORKER_RECEIPT_MAX_BYTES} bytes`);
    }
    return Object.freeze({ ok: true, value: readFileSync(path, "utf8") });
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return readFailure("agy worker hook receipt is missing (the worker hook failed open or did not run)");
    }
    const detail = error instanceof Error ? error.message : String(error);
    return readFailure(`agy worker hook receipt could not be read: ${detail}`);
  }
}

function receiptFailure(result: AgyWorkerResult, detail: string): AgyWorkerResult {
  return Object.freeze({
    ...result,
    outcome: "failed" as const,
    // Nothing is wrong with the task: `agy` cannot vouch for how it did it, and another backend need not.
    blame: "program" as const,
    response: null,
    structuredOutput: null,
    error: `${AGY_WORKER_RECEIPT_FAILURE_PREFIX}: ${detail}`,
  });
}

/** Accept a successful result only with a valid fail-closed hook receipt. */
function verifyAgyWorkerRunReceipt(
  result: AgyWorkerResult,
  session: AgyWorkerReceiptSession,
): AgyWorkerResult {
  if (result.outcome !== "success") return result;
  if (result.conversationId === null || result.conversationId.length === 0) {
    return receiptFailure(result, "agy worker result has no conversation id to bind the hook receipt");
  }
  const raw = readReceiptRaw(session);
  if (!raw.ok) return receiptFailure(result, raw.error.message);
  const verified = verifyAgyWorkerReceipt({
    raw: raw.value,
    expectedToken: session.token,
    expectedConversationId: result.conversationId,
    reportedTools: result.tools,
  });
  if (!verified.ok) return receiptFailure(result, verified.error.message);
  return result;
}

/** Run `use` with a private child-only receipt environment, then verify its result before cleanup. */
export async function runAgyWorkerWithReceipt(
  use: (receiptEnv: Readonly<Record<string, string>>) => Promise<AgyWorkerResult>,
): Promise<AgyWorkerResult> {
  const session = createReceiptSession();
  try {
    const result = await use(receiptEnvOf(session));
    return verifyAgyWorkerRunReceipt(result, session);
  } finally {
    rmSync(session.directory, { recursive: true, force: true });
  }
}
