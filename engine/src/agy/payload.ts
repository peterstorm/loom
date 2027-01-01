/**
 * Antigravity CLI (`agy` 1.6.1) camelCase protojson hook stdin parser,
 * response builders, hardened `O_NOFOLLOW | O_NONBLOCK` spill reader, and
 * transcript step fallback reader (ADR-0233).
 */

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import type { ReadAgySpill } from "../core/agy-child-tools";
import { parseAgyTranscript, stripAgyStepTimestamps } from "../core/agy-transcript-projection";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "../core/plain-record";
import { CLAUDE_TRANSCRIPT_MAX_BYTES, readClaudeTranscriptText } from "../orchestration/claude-transcript-file";

export type AgyHookEvent = "session-start" | "pre-invocation" | "pre-tool-use" | "post-tool-use" | "stop";

export type AgyHookPayload = Readonly<{
  hookEventName: string;
  conversationId: string;
  rootConversationId: string;
  cwd: string;
  workspacePaths: readonly string[];
  transcriptPath: string | null;
  stepIdx: number | null;
  invocationNum: number | null;
  fullyIdle: boolean | null;
  terminationReason: string | null;
  continuationActive: boolean | null;
  executionNum: number | null;
  toolName: string | null;
  toolArgs: UnknownRecord;
  result: string | null;
  error: string | null;
  raw: UnknownRecord;
}>;

const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return Object.freeze(value.filter((item): item is string => typeof item === "string" && item !== ""));
}

/** Parse one `agy` camelCase protojson stdin payload strictly without wire casts. */
export function parseAgyHookPayload(
  stdin: string,
  env: NodeJS.ProcessEnv = process.env,
): DomainResult<AgyHookPayload, string> {
  if (stdin.trim() === "") return failure("empty hook stdin");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdin);
  } catch (error) {
    return failure(`invalid hook JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) return failure("hook payload must be a JSON object");

  const conversationId = stringOrNull(parsed.conversationId);
  if (conversationId === null) return failure("hook payload missing conversationId");
  const rootConversationId = stringOrNull(parsed.rootConversationId)
    ?? stringOrNull(env.ANTIGRAVITY_ROOT_CONVERSATION_ID)
    ?? conversationId;
  const workspacePaths = stringArray(parsed.workspacePaths);
  const cwd = stringOrNull(parsed.cwd) ?? workspacePaths[0] ?? process.cwd();
  const toolCall = isRecord(parsed.toolCall) ? parsed.toolCall : null;
  const toolName = toolCall !== null ? stringOrNull(toolCall.name) : null;
  const toolArgs = toolCall !== null && isRecord(toolCall.args) ? toolCall.args : {};

  return success(Object.freeze({
    hookEventName: stringOrNull(parsed.hookEventName) ?? "",
    conversationId,
    rootConversationId,
    cwd,
    workspacePaths,
    transcriptPath: stringOrNull(parsed.transcriptPath),
    stepIdx: numberOrNull(parsed.stepIdx),
    invocationNum: numberOrNull(parsed.invocationNum),
    fullyIdle: typeof parsed.fullyIdle === "boolean" ? parsed.fullyIdle : null,
    terminationReason: stringOrNull(parsed.terminationReason),
    continuationActive: typeof parsed.continuationActive === "boolean" ? parsed.continuationActive : null,
    executionNum: numberOrNull(parsed.executionNum),
    toolName,
    toolArgs,
    result: typeof parsed.result === "string" ? parsed.result : null,
    error: typeof parsed.error === "string" ? parsed.error : null,
    raw: parsed,
  }));
}

export const isAgyChildPayload = (payload: AgyHookPayload): boolean =>
  payload.conversationId !== payload.rootConversationId;

export type AgyHookResponse = Readonly<Record<string, unknown>>;

export const AGY_EMPTY_RESPONSE: AgyHookResponse = Object.freeze({});

export const agyDeny = (reason: string): AgyHookResponse =>
  Object.freeze({ decision: "deny", reason });

export const agyOverwrite = (overwrite: Readonly<Record<string, unknown>>): AgyHookResponse =>
  Object.freeze({ decision: "allow", overwrite });

export const agyOverwriteResult = (overwriteResult: string): AgyHookResponse =>
  Object.freeze({ overwriteResult });

export const agyInjectSystemMessages = (messages: readonly string[]): AgyHookResponse => {
  const nonEmpty = messages.filter((m) => m.trim() !== "");
  if (nonEmpty.length === 0) return AGY_EMPTY_RESPONSE;
  return Object.freeze({
    injectSteps: nonEmpty.map((systemMessage) => Object.freeze({ systemMessage: Object.freeze({ systemMessage }) })),
  });
};

export const agyContinueStop = (reason: string): AgyHookResponse =>
  Object.freeze({ decision: "continue", reason });

export const agyTerminateInvocation = (userMessage: string): AgyHookResponse =>
  Object.freeze({
    injectSteps: Object.freeze([Object.freeze({ errorMessage: Object.freeze({ userMessage }) })]),
    terminationBehavior: "terminate",
  });

/** Bounded streaming regular-file reader (16 MiB cap, `O_NOFOLLOW | O_NONBLOCK`) for `agy` spill files. */
export const MAX_SPILL_BYTES = 16_777_216;

export function readBoundedFileNoFollow(filePath: string, maxBytes: number): string | null {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) return null;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    // unread-failure: caller handles absent/symlink/unreadable file fail-closed or via preview fallback
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65_536);
    while (total <= maxBytes) {
      const limit = Math.min(buf.length, maxBytes + 1 - total);
      const n = readSync(fd, buf, 0, limit, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    // unread-failure: read error falls back to null so caller handles preview/refusal
    return null;
  } finally {
    closeSync(fd);
  }
}

export const readAgySpillFile: ReadAgySpill = (path, isWhole) => {
  const text = readBoundedFileNoFollow(path, MAX_SPILL_BYTES);
  return text !== null && isWhole(text) ? text : null;
};

/** Fallback: read a completed tool call's result text for `stepIdx` from `transcript_full.jsonl` when PostToolUse omits `result`. */
export function readAgyStepResultFromTranscript(
  transcriptPath: string | null,
  stepIdx: number | null,
): string | null {
  if (transcriptPath === null || stepIdx === null) return null;
  try {
    const raw = readClaudeTranscriptText(transcriptPath, CLAUDE_TRANSCRIPT_MAX_BYTES);
    const transcript = parseAgyTranscript(raw.split("\n"));
    const paired = transcript.pairedCalls.find((call) => call.resultStepIndex === stepIdx);
    const fallbackLine = transcript.lines.find(
      (line) => line.kind === "json" && line.value.step_index === stepIdx && line.value.type === "GENERIC",
    );
    const fallbackContent = fallbackLine !== undefined && fallbackLine.kind === "json" && typeof fallbackLine.value.content === "string"
      ? fallbackLine.value.content
      : null;
    const rawContent = paired?.resultContent ?? fallbackContent;
    return rawContent !== null ? stripAgyStepTimestamps(rawContent) : null;
  } catch {
    // unread-failure: missing or unreadable transcript returns null so caller avoids fabricating output
    return null;
  }
}

/** Translate an `agy` tool name + args to the Claude-shaped payload existing Loom handlers parse. */
export function toClaudeToolPayload(
  payload: AgyHookPayload,
  agentId?: string,
): Readonly<{
  session_id: string;
  agent_id?: string;
  tool_name: string;
  tool_input: Readonly<Record<string, unknown>>;
  tool_use_id?: string;
  cwd: string;
}> {
  const toolNameMap: Readonly<Record<string, string>> = {
    read_file: "Read",
    write_file: "Write",
    edit_file: "Edit",
    run_command: "Bash",
  };
  const mappedName = payload.toolName !== null && Object.hasOwn(toolNameMap, payload.toolName)
    ? toolNameMap[payload.toolName]
    : (payload.toolName ?? "");
  const args = payload.toolArgs;
  const toolInput: Record<string, unknown> = { ...args };
  if (typeof args.Path === "string") {
    toolInput.file_path = args.Path;
    toolInput.path = args.Path;
  }
  if (typeof args.Content === "string") toolInput.content = args.Content;
  // Preserve non-string CommandLine too so guardStateFile's fail-closed non-string check still fires.
  if (Object.hasOwn(args, "CommandLine")) toolInput.command = args.CommandLine;
  const toolUseId = payload.stepIdx !== null ? `${payload.conversationId}:${payload.stepIdx}` : undefined;
  return Object.freeze({
    session_id: payload.rootConversationId,
    ...(agentId === undefined ? {} : { agent_id: agentId }),
    tool_name: mappedName,
    tool_input: Object.freeze(toolInput),
    ...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
    cwd: payload.cwd,
  });
}
