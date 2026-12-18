/**
 * Pure verification for the fail-closed agy worker hook receipt.
 *
 * The read-only worker plugin hook appends one JSON record per lifecycle/tool
 * event to a parent-owned receipt file. The path and per-spawn token arrive
 * only through the child environment; the receipt binds the hook lifecycle and
 * tool policy to the spawn conversation. `verifyAgyWorkerReceipt` parses every
 * record exactly and refuses empty, malformed, mismatched or policy-violating
 * receipts, so an agy user-hook failure (agy hooks fail open) can only fail the
 * worker closed at the Loom boundary.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { isPlainRecord, parseExactRecord, type UnknownRecord } from "./plain-record";
import type { DomainResult } from "./orchestration-contract";

export const AGY_WORKER_RECEIPT_VERSION = 1;
export const AGY_WORKER_RECEIPT_FILE = "receipt.jsonl";
export const AGY_WORKER_RECEIPT_MAX_BYTES = 1_048_576;

export type AgyWorkerReceiptRecord =
  | Readonly<{
    version: 1;
    token: string;
    event: "SessionStart";
    conversationId: string | null;
  }>
  | Readonly<{
    version: 1;
    token: string;
    event: "Stop";
    conversationId: string | null;
  }>
  | Readonly<{
    version: 1;
    token: string;
    event: "PreToolUse";
    conversationId: string | null;
    toolName: string;
    policy: "allow" | "deny";
    reason: string | null;
  }>
  | Readonly<{
    version: 1;
    token: string;
    event: "PostToolUse";
    conversationId: string | null;
    toolName: string;
    error: string | null;
  }>
  | Readonly<{
    version: 1;
    token: string;
    event: "HookError";
    conversationId: string | null;
    message: string;
  }>;

export type AgyWorkerReceipt = Readonly<{
  records: readonly AgyWorkerReceiptRecord[];
}>;

export type AgyWorkerReceiptErrorKind =
  | "empty-receipt"
  | "malformed-receipt"
  | "invalid-expectation"
  | "token-mismatch"
  | "hook-error"
  | "policy-violation"
  | "disallowed-tool"
  | "conversation-mismatch"
  | "missing-session-start"
  | "missing-stop";

export type AgyWorkerReceiptError = Readonly<{
  kind: AgyWorkerReceiptErrorKind;
  message: string;
}>;

export type AgyWorkerReceiptVerifyInput = Readonly<{
  raw: string;
  expectedToken: string;
  expectedConversationId: string;
  allowedTools: readonly string[];
}>;

type ReceiptBase = Readonly<{
  token: string;
  conversationId: string | null;
}>;

const receiptError = (kind: AgyWorkerReceiptErrorKind, message: string): AgyWorkerReceiptError =>
  Object.freeze({ kind, message });

const failure = (kind: AgyWorkerReceiptErrorKind, message: string): DomainResult<never, AgyWorkerReceiptError> =>
  Object.freeze({ ok: false, error: receiptError(kind, message) });

const malformed = (line: number, detail: string): DomainResult<never, AgyWorkerReceiptError> =>
  failure("malformed-receipt", `agy worker hook receipt line ${line}: ${detail}`);

function parseExactFields(
  raw: UnknownRecord,
  keys: readonly string[],
  line: number,
): DomainResult<UnknownRecord, AgyWorkerReceiptError> {
  const parsed = parseExactRecord(raw, keys, "receipt record");
  if (parsed.ok) return Object.freeze({ ok: true as const, value: parsed.value });
  if (parsed.problem === "not-plain-record") return malformed(line, "must be a plain JSON object");
  return malformed(line, parsed.errors[0]);
}

function parseBaseFields(raw: UnknownRecord, line: number): DomainResult<ReceiptBase, AgyWorkerReceiptError> {
  const version = raw.version;
  if (version !== AGY_WORKER_RECEIPT_VERSION) {
    return malformed(line, `version must be ${AGY_WORKER_RECEIPT_VERSION}, got ${JSON.stringify(version) ?? "undefined"}`);
  }
  const token = raw.token;
  if (typeof token !== "string" || token.length === 0) return malformed(line, "token must be a non-empty string");
  const conversationId = raw.conversationId;
  if (conversationId !== null && typeof conversationId !== "string") {
    return malformed(line, "conversationId must be a string or null");
  }
  return Object.freeze({ ok: true, value: Object.freeze({ token, conversationId }) });
}

function parseLifecycleRecord(
  raw: UnknownRecord,
  line: number,
  event: "SessionStart" | "Stop",
): DomainResult<AgyWorkerReceiptRecord, AgyWorkerReceiptError> {
  const exact = parseExactFields(raw, ["version", "token", "event", "conversationId"], line);
  if (!exact.ok) return exact;
  const base = parseBaseFields(exact.value, line);
  if (!base.ok) return base;
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      version: 1 as const,
      token: base.value.token,
      event,
      conversationId: base.value.conversationId,
    }),
  });
}

function parsePreToolUseRecord(
  raw: UnknownRecord,
  line: number,
): DomainResult<AgyWorkerReceiptRecord, AgyWorkerReceiptError> {
  const exact = parseExactFields(
    raw,
    ["version", "token", "event", "conversationId", "toolName", "policy", "reason"],
    line,
  );
  if (!exact.ok) return exact;
  const base = parseBaseFields(exact.value, line);
  if (!base.ok) return base;
  const toolName = exact.value.toolName;
  if (typeof toolName !== "string" || toolName.length === 0) {
    return malformed(line, "toolName must be a non-empty string");
  }
  const policy = exact.value.policy;
  if (policy !== "allow" && policy !== "deny") return malformed(line, 'policy must be "allow" or "deny"');
  const reason = exact.value.reason;
  if (reason !== null && typeof reason !== "string") return malformed(line, "reason must be a string or null");
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      version: 1 as const,
      token: base.value.token,
      event: "PreToolUse" as const,
      conversationId: base.value.conversationId,
      toolName,
      policy,
      reason,
    }),
  });
}

function parsePostToolUseRecord(
  raw: UnknownRecord,
  line: number,
): DomainResult<AgyWorkerReceiptRecord, AgyWorkerReceiptError> {
  const exact = parseExactFields(
    raw,
    ["version", "token", "event", "conversationId", "toolName", "error"],
    line,
  );
  if (!exact.ok) return exact;
  const base = parseBaseFields(exact.value, line);
  if (!base.ok) return base;
  const toolName = exact.value.toolName;
  if (typeof toolName !== "string" || toolName.length === 0) {
    return malformed(line, "toolName must be a non-empty string");
  }
  const errorText = exact.value.error;
  if (errorText !== null && typeof errorText !== "string") return malformed(line, "error must be a string or null");
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      version: 1 as const,
      token: base.value.token,
      event: "PostToolUse" as const,
      conversationId: base.value.conversationId,
      toolName,
      error: errorText,
    }),
  });
}

function parseHookErrorRecord(
  raw: UnknownRecord,
  line: number,
): DomainResult<AgyWorkerReceiptRecord, AgyWorkerReceiptError> {
  const exact = parseExactFields(raw, ["version", "token", "event", "conversationId", "message"], line);
  if (!exact.ok) return exact;
  const base = parseBaseFields(exact.value, line);
  if (!base.ok) return base;
  const message = exact.value.message;
  if (typeof message !== "string" || message.length === 0) {
    return malformed(line, "message must be a non-empty string");
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      version: 1 as const,
      token: base.value.token,
      event: "HookError" as const,
      conversationId: base.value.conversationId,
      message,
    }),
  });
}

function parseReceiptRecord(
  raw: unknown,
  line: number,
): DomainResult<AgyWorkerReceiptRecord, AgyWorkerReceiptError> {
  if (!isPlainRecord(raw)) return malformed(line, "must be a plain JSON object");
  const event = raw.event;
  if (typeof event !== "string") return malformed(line, "event must be a string");
  if (event === "SessionStart") return parseLifecycleRecord(raw, line, "SessionStart");
  if (event === "Stop") return parseLifecycleRecord(raw, line, "Stop");
  if (event === "PreToolUse") return parsePreToolUseRecord(raw, line);
  if (event === "PostToolUse") return parsePostToolUseRecord(raw, line);
  if (event === "HookError") return parseHookErrorRecord(raw, line);
  return malformed(line, `event ${JSON.stringify(event)} is not recognized`);
}

function parseReceiptRecords(raw: string): DomainResult<readonly AgyWorkerReceiptRecord[], AgyWorkerReceiptError> {
  const records: AgyWorkerReceiptRecord[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return malformed(index + 1, "is not valid JSON");
    }
    const record = parseReceiptRecord(parsed, index + 1);
    if (!record.ok) return record;
    records.push(record.value);
  }
  if (records.length === 0) return failure("empty-receipt", "agy worker hook receipt is empty");
  return Object.freeze({ ok: true, value: Object.freeze(records) });
}

function tokensMatch(actual: string, expected: string): boolean {
  const length = Math.max(actual.length, expected.length);
  let mismatch = actual.length === expected.length ? 0 : 1;
  for (let index = 0; index < length; index += 1) {
    const actualCode = actual.charCodeAt(index);
    const expectedCode = expected.charCodeAt(index);
    mismatch |= (Number.isNaN(actualCode) ? 0 : actualCode) ^ (Number.isNaN(expectedCode) ? 0 : expectedCode);
  }
  return mismatch === 0;
}

function verificationFailure(
  records: readonly AgyWorkerReceiptRecord[],
  expectedConversationId: string,
  allowedTools: readonly string[],
): AgyWorkerReceiptError | null {
  const hookError = records.find(
    (record): record is Extract<AgyWorkerReceiptRecord, { event: "HookError" }> => record.event === "HookError",
  );
  if (hookError !== undefined) {
    return receiptError("hook-error", `agy worker hook reported an error: ${hookError.message}`);
  }
  const denied = records.find(
    (record): record is Extract<AgyWorkerReceiptRecord, { event: "PreToolUse" }> =>
      record.event === "PreToolUse" && record.policy === "deny",
  );
  if (denied !== undefined) {
    return receiptError(
      "policy-violation",
      `agy worker hook denied tool ${JSON.stringify(denied.toolName)}: ${denied.reason ?? "no reason given"}`,
    );
  }
  const allowed = new Set(allowedTools);
  const disallowed = records.find(
    (record): record is Extract<AgyWorkerReceiptRecord, { event: "PreToolUse" | "PostToolUse" }> =>
      (record.event === "PreToolUse" || record.event === "PostToolUse") && !allowed.has(record.toolName),
  );
  if (disallowed !== undefined) {
    return receiptError(
      "disallowed-tool",
      `agy worker hook receipt records disallowed tool ${JSON.stringify(disallowed.toolName)}`,
    );
  }
  const mismatched = records.find((record) => record.conversationId !== expectedConversationId);
  if (mismatched !== undefined) {
    return receiptError(
      "conversation-mismatch",
      `agy worker hook receipt conversation id ${JSON.stringify(mismatched.conversationId)} ` +
        `does not match result conversation id ${JSON.stringify(expectedConversationId)}`,
    );
  }
  if (!records.some((record) => record.event === "SessionStart")) {
    return receiptError("missing-session-start", "agy worker hook receipt is missing a SessionStart event");
  }
  if (!records.some((record) => record.event === "Stop")) {
    return receiptError("missing-stop", "agy worker hook receipt is missing a Stop event");
  }
  return null;
}

/** Parse and verify one complete agy worker hook receipt against this spawn. */
export function verifyAgyWorkerReceipt(
  input: AgyWorkerReceiptVerifyInput,
): DomainResult<AgyWorkerReceipt, AgyWorkerReceiptError> {
  if (input.expectedToken.length === 0) {
    return failure("invalid-expectation", "expected receipt token must be a non-empty string");
  }
  if (input.expectedConversationId.length === 0) {
    return failure("invalid-expectation", "expected conversation id must be a non-empty string");
  }
  const parsed = parseReceiptRecords(input.raw);
  if (!parsed.ok) return parsed;
  const records = parsed.value;
  if (records.some((record) => !tokensMatch(record.token, input.expectedToken))) {
    return failure("token-mismatch", "agy worker hook receipt token does not match this worker spawn");
  }
  const failureDetail = verificationFailure(records, input.expectedConversationId, input.allowedTools);
  if (failureDetail !== null) return Object.freeze({ ok: false, error: failureDetail });
  return Object.freeze({ ok: true, value: Object.freeze({ records }) });
}
