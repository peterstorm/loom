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

import { exactRecordErrors, isPlainRecord, parseExactRecord, type UnknownRecord } from "./plain-record";
import type { DomainResult } from "./orchestration-contract";

export const AGY_WORKER_RECEIPT_VERSION = 1;
export const AGY_WORKER_RECEIPT_FILE = "receipt.jsonl";
export const AGY_WORKER_RECEIPT_MAX_BYTES = 1_048_576;

/** The worker plugin, its MCP server, and the names `agy` gives that server's tools: `mcp_<plugin>_<server>_<tool>`. */
export const AGY_WORKER_PLUGIN_NAME = "loom-agy-worker";
export const AGY_WORKER_MCP_SERVER = "loom";
export const AGY_WORKER_SEARCH_TOOL = `mcp_${AGY_WORKER_PLUGIN_NAME}_${AGY_WORKER_MCP_SERVER}_search` as const;
export const AGY_WORKER_LIST_TOOL = `mcp_${AGY_WORKER_PLUGIN_NAME}_${AGY_WORKER_MCP_SERVER}_list_files` as const;

/** The one built-in tool a worker declares. `agy` 1.6 dropped `list_dir`, `find_by_name` and `grep_search` without an error. */
export const AGY_WORKER_BUILT_IN_TOOLS = Object.freeze(["read_file"] as const);

export const AGY_WORKER_READ_ONLY_TOOLS = Object.freeze([
  ...AGY_WORKER_BUILT_IN_TOOLS,
  AGY_WORKER_SEARCH_TOOL,
  AGY_WORKER_LIST_TOOL,
] as const);

export const AGY_WORKER_HOOK_ALLOWED_TOOLS = Object.freeze([
  ...AGY_WORKER_READ_ONLY_TOOLS,
  "finish",
] as const);

const PARSE_ERROR_DETAIL_LIMIT = 160;

type AgyWorkerReceiptBase = Readonly<{
  version: 1;
  token: string;
  conversationId: string | null;
}>;

export type AgyWorkerReceiptRecord =
  | Readonly<AgyWorkerReceiptBase & { event: "SessionStart" | "Stop" }>
  | Readonly<AgyWorkerReceiptBase & {
    event: "PreToolUse";
    toolName: string;
    policy: "allow";
    reason: null;
  }>
  | Readonly<AgyWorkerReceiptBase & {
    event: "PreToolUse";
    toolName: string;
    policy: "deny";
    reason: string;
  }>
  | Readonly<AgyWorkerReceiptBase & {
    event: "PostToolUse";
    toolName: string;
    error: string | null;
  }>
  | Readonly<AgyWorkerReceiptBase & {
    event: "HookError";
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
  | "disallowed-tool"
  | "unrecorded-tool"
  | "conversation-mismatch"
  | "missing-session-start"
  | "missing-stop"
  | "lifecycle-order";

export type AgyWorkerReceiptError = Readonly<{
  kind: AgyWorkerReceiptErrorKind;
  message: string;
}>;

export type AgyWorkerReceiptVerifyInput = Readonly<{
  raw: string;
  expectedToken: string;
  expectedConversationId: string;
  /** The tool of every call the program itself reported, one entry per call. */
  reportedTools: readonly string[];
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
  return malformed(line, exactRecordErrors(parsed, "receipt record", "a plain JSON object")[0]);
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
  if (policy === "allow") {
    if (reason !== null) return malformed(line, 'reason must be null when policy is "allow"');
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        version: 1 as const,
        token: base.value.token,
        event: "PreToolUse" as const,
        conversationId: base.value.conversationId,
        toolName,
        policy: "allow" as const,
        reason: null,
      }),
    });
  }
  if (typeof reason !== "string" || reason.length === 0) {
    return malformed(line, 'reason must be a non-empty string when policy is "deny"');
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      version: 1 as const,
      token: base.value.token,
      event: "PreToolUse" as const,
      conversationId: base.value.conversationId,
      toolName,
      policy: "deny" as const,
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
    const line = lines[index];
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return malformed(index + 1, `is not valid JSON: ${detail.slice(0, PARSE_ERROR_DETAIL_LIMIT)}`);
    }
    const record = parseReceiptRecord(parsed, index + 1);
    if (!record.ok) return record;
    records.push(record.value);
  }
  if (records.length === 0) return failure("empty-receipt", "agy worker hook receipt is empty");
  return Object.freeze({ ok: true, value: Object.freeze(records) });
}

// Constant-time comparison: accumulate every mismatch without an early exit so
// the matching prefix of a token is not leaked through timing.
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

function hookAndToolPolicyFailure(records: readonly AgyWorkerReceiptRecord[]): AgyWorkerReceiptError | null {
  const hookError = records.find(
    (record): record is Extract<AgyWorkerReceiptRecord, { event: "HookError" }> => record.event === "HookError",
  );
  if (hookError !== undefined) {
    return receiptError("hook-error", `agy worker hook reported an error: ${hookError.message}`);
  }
  // A call the hook denied never ran (agy then reports no PostToolUse), so it proves the boundary and
  // is no breach of it. A breach is any other tool that the hook let through or that ran.
  const allowed = new Set<string>(AGY_WORKER_HOOK_ALLOWED_TOOLS);
  const disallowed = records.find(
    (record): record is Extract<AgyWorkerReceiptRecord, { event: "PreToolUse" | "PostToolUse" }> =>
      ((record.event === "PreToolUse" && record.policy === "allow") || record.event === "PostToolUse") &&
      !allowed.has(record.toolName),
  );
  if (disallowed !== undefined) {
    return receiptError(
      "disallowed-tool",
      `agy worker hook receipt records disallowed tool ${JSON.stringify(disallowed.toolName)}`,
    );
  }
  return null;
}

function conversationFailure(
  records: readonly AgyWorkerReceiptRecord[],
  expectedConversationId: string,
): AgyWorkerReceiptError | null {
  const mismatched = records.find((record) => record.conversationId !== expectedConversationId);
  if (mismatched === undefined) return null;
  return receiptError(
    "conversation-mismatch",
    `agy worker hook receipt conversation id ${JSON.stringify(mismatched.conversationId)} ` +
      `does not match result conversation id ${JSON.stringify(expectedConversationId)}`,
  );
}

/**
 * A call `agy` reported and the hook did not record. `agy` asks the hook about
 * every call before it runs, also about one it then refuses (measured on 1.6.1),
 * and goes on without it when the hook fails, so this is the hook having failed.
 */
function unrecordedToolFailure(records: readonly AgyWorkerReceiptRecord[], reportedTools: readonly string[]): AgyWorkerReceiptError | null {
  const recorded = (tool: string): number => records.filter((record) => record.event === "PreToolUse" && record.toolName === tool).length;
  const reported = (tool: string): number => reportedTools.filter((name) => name === tool).length;
  const missed = reportedTools.find((tool) => reported(tool) > recorded(tool));
  return missed === undefined ? null
    : receiptError("unrecorded-tool", `agy reported ${reported(missed)} calls of ${missed} and its hook recorded ${recorded(missed)}`);
}

function lifecycleFailure(records: readonly AgyWorkerReceiptRecord[]): AgyWorkerReceiptError | null {
  if (!records.some((record) => record.event === "SessionStart")) {
    return receiptError("missing-session-start", "agy worker hook receipt is missing a SessionStart event");
  }
  if (!records.some((record) => record.event === "Stop")) {
    return receiptError("missing-stop", "agy worker hook receipt is missing a Stop event");
  }
  const firstStopIndex = records.findIndex((record) => record.event === "Stop");
  let lastToolIndex = -1;
  for (let index = 0; index < records.length; index += 1) {
    const event = records[index]?.event;
    if (event === "PreToolUse" || event === "PostToolUse") lastToolIndex = index;
  }
  const firstEvent = records[0]?.event;
  const lastEvent = records[records.length - 1]?.event;
  if (firstEvent !== "SessionStart" || lastEvent !== "Stop" || lastToolIndex > firstStopIndex) {
    return receiptError(
      "lifecycle-order",
      "agy worker hook receipt lifecycle order is invalid: SessionStart must be first, Stop must be last, " +
        "and no tool events may follow Stop",
    );
  }
  return null;
}

const verificationFailure = (
  records: readonly AgyWorkerReceiptRecord[],
  { expectedConversationId, reportedTools }: AgyWorkerReceiptVerifyInput,
): AgyWorkerReceiptError | null =>
  hookAndToolPolicyFailure(records)
    ?? conversationFailure(records, expectedConversationId)
    ?? lifecycleFailure(records)
    ?? unrecordedToolFailure(records, reportedTools);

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
  const failureDetail = verificationFailure(records, input);
  if (failureDetail !== null) return Object.freeze({ ok: false, error: failureDetail });
  return Object.freeze({ ok: true, value: Object.freeze({ records }) });
}
