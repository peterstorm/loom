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
  AGY_WORKER_HOOK_ALLOWED_TOOLS,
  AGY_WORKER_RECEIPT_DIR_ENV,
  AGY_WORKER_RECEIPT_TOKEN_ENV,
} from "./agy-worker-boundary";

export const AGY_WORKER_RECEIPT_FAILURE_PREFIX = "agy worker receipt verification failed";

export type AgyWorkerReceiptSession = Readonly<{
  directory: string;
  token: string;
  env: Readonly<Record<string, string>>;
}>;

export type AgyWorkerReceiptReadError = Readonly<{ message: string }>;

function createReceiptSession(): AgyWorkerReceiptSession {
  const directory = mkdtempSync(join(tmpdir(), "loom-agy-worker-receipt-"));
  chmodSync(directory, 0o700);
  const token = randomBytes(32).toString("hex");
  const env = Object.freeze({
    [AGY_WORKER_RECEIPT_DIR_ENV]: directory,
    [AGY_WORKER_RECEIPT_TOKEN_ENV]: token,
  });
  return Object.freeze({ directory, token, env });
}

/** Run `use` with a fresh private receipt session, removing it afterward. */
export async function withAgyWorkerReceipt<T>(
  use: (session: AgyWorkerReceiptSession) => Promise<T>,
): Promise<T> {
  const session = createReceiptSession();
  try {
    return await use(session);
  } finally {
    rmSync(session.directory, { recursive: true, force: true });
  }
}

function readReceiptRaw(session: AgyWorkerReceiptSession): DomainResult<string, AgyWorkerReceiptReadError> {
  const path = join(session.directory, AGY_WORKER_RECEIPT_FILE);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      return Object.freeze({
        ok: false,
        error: Object.freeze({ message: `agy worker hook receipt at ${path} is not a regular file` }),
      });
    }
    if (stat.size > AGY_WORKER_RECEIPT_MAX_BYTES) {
      return Object.freeze({
        ok: false,
        error: Object.freeze({
          message: `agy worker hook receipt exceeds ${AGY_WORKER_RECEIPT_MAX_BYTES} bytes`,
        }),
      });
    }
    return Object.freeze({ ok: true, value: readFileSync(path, "utf8") });
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return Object.freeze({
        ok: false,
        error: Object.freeze({
          message: "agy worker hook receipt is missing (the worker hook failed open or did not run)",
        }),
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      ok: false,
      error: Object.freeze({ message: `agy worker hook receipt could not be read: ${detail}` }),
    });
  }
}

function receiptFailure(result: AgyWorkerResult, detail: string): AgyWorkerResult {
  return Object.freeze({
    ...result,
    outcome: "error" as const,
    ok: false,
    status: "ERROR",
    response: null,
    structuredOutput: null,
    error: `${AGY_WORKER_RECEIPT_FAILURE_PREFIX}: ${detail}`,
  });
}

/** Accept a successful result only with a valid fail-closed hook receipt. */
export function verifyAgyWorkerRunReceipt(
  result: AgyWorkerResult,
  session: AgyWorkerReceiptSession,
): AgyWorkerResult {
  if (!result.ok) return result;
  if (result.conversationId === null || result.conversationId.length === 0) {
    return receiptFailure(result, "agy worker result has no conversation id to bind the hook receipt");
  }
  const raw = readReceiptRaw(session);
  if (!raw.ok) return receiptFailure(result, raw.error.message);
  const verified = verifyAgyWorkerReceipt({
    raw: raw.value,
    expectedToken: session.token,
    expectedConversationId: result.conversationId,
    allowedTools: AGY_WORKER_HOOK_ALLOWED_TOOLS,
  });
  if (!verified.ok) return receiptFailure(result, verified.error.message);
  return result;
}
