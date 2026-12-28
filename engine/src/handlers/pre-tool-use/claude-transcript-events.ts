/**
 * Claude Code transcript JSONL → the rules gate's harness-neutral
 * `TranscriptEvent`s. The Claude half of the adapter pair (the Pi half is
 * `pi/rules-gate.ts`); the decision itself lives once, in `core/rules-gate`.
 *
 * Pure: text in, events out. Lines that are not JSON objects are dropped —
 * parse, don't validate.
 */

import { READ_TOOL_MAX_LINES, type TranscriptEvent } from "../../core/rules-gate";
import { isRecord } from "../../core/plain-record";
import { stripNamespace } from "../../utils/strip-namespace";

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const positiveInt = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

const COMMAND_NAME_RE = /<command-name>\/?([^<\s]+)<\/command-name>/;

const toolUseEvent = (block: Record<string, unknown>, messageId: string): TranscriptEvent => {
  const callId = asString(block["id"]);
  const input = isRecord(block["input"]) ? block["input"] : {};
  const path = asString(input["file_path"]);
  const skill = asString(input["skill"]);
  const command = asString(input["command"]);
  switch (block["name"]) {
    case "Read":
      return path === ""
        ? { kind: "other-call", callId, messageId }
        : {
            kind: "read", callId, messageId, path,
            offset: positiveInt(input["offset"], 1),
            limit: Math.min(READ_TOOL_MAX_LINES, positiveInt(input["limit"], READ_TOOL_MAX_LINES)),
          };
    case "Write":
    case "Edit":
    case "MultiEdit":
      return path === "" ? { kind: "other-call", callId, messageId } : { kind: "write", callId, messageId, path };
    case "Skill":
      return skill === "" ? { kind: "other-call", callId, messageId } : { kind: "skill", callId, messageId, name: stripNamespace(skill) };
    case "Bash":
      return command === "" ? { kind: "other-call", callId, messageId } : { kind: "command", callId, messageId, command };
    default:
      return { kind: "other-call", callId, messageId };
  }
};

const assistantBlockEvents = (block: Record<string, unknown>, messageId: string): readonly TranscriptEvent[] => {
  if (block["type"] === "tool_use") return [toolUseEvent(block, messageId)];
  if (block["type"] === "text" && typeof block["text"] === "string") return [{ kind: "text", messageId, text: block["text"] }];
  return [];
};

const assistantEvents = (entry: Record<string, unknown>): readonly TranscriptEvent[] => {
  const message = isRecord(entry["message"]) ? entry["message"] : {};
  const content = Array.isArray(message["content"]) ? message["content"] : [];
  const messageId = asString(message["id"]) || asString(entry["uuid"]);
  return content.filter(isRecord).flatMap((block) => assistantBlockEvents(block, messageId));
};

/**
 * How many lines a `Read` returned when it stopped before the end of the file: at
 * its `limit`, or at Claude Code's own token limit. The counts sit beside the
 * message, in the entry of the one result it carries.
 */
const returnedLines = (entry: Record<string, unknown>): number | null => {
  const toolUseResult = entry["toolUseResult"];
  const file = isRecord(toolUseResult) ? toolUseResult["file"] : undefined;
  if (!isRecord(file)) return null;
  const { startLine, numLines, totalLines } = file;
  if (typeof startLine !== "number" || typeof numLines !== "number" || typeof totalLines !== "number") return null;
  return startLine + numLines <= totalLines ? numLines : null;
};

const toolResultEvent = (block: Record<string, unknown>, returned: number | null): TranscriptEvent => {
  const callId = asString(block["tool_use_id"]);
  return block["is_error"] === true ? { kind: "result", callId, ok: false } : { kind: "result", callId, ok: true, returnedLines: returned };
};

const userEvents = (entry: Record<string, unknown>): readonly TranscriptEvent[] => {
  const message = isRecord(entry["message"]) ? entry["message"] : {};
  const content = message["content"];
  if (typeof content === "string") {
    const command = COMMAND_NAME_RE.exec(content);
    return command?.[1] === undefined ? [] : [{ kind: "skill-command", name: stripNamespace(command[1]) }];
  }
  return (Array.isArray(content) ? content : []).filter(isRecord).flatMap((block): readonly TranscriptEvent[] =>
    block["type"] === "tool_result" ? [toolResultEvent(block, returnedLines(entry))] : [],
  );
};

const isCompactBoundary = (entry: Record<string, unknown>): boolean =>
  entry["type"] === "system" && entry["subtype"] === "compact_boundary";

const entryEvents = (entry: Record<string, unknown>): readonly TranscriptEvent[] => {
  switch (entry["type"]) {
    case "assistant":
      return assistantEvents(entry);
    case "user":
      return userEvents(entry);
    default:
      return [];
  }
};

const parseLine = (line: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // A torn trailing line (transcript still being flushed) is not evidence.
    return undefined;
  }
};

/**
 * Events in the model's CURRENT context: everything after the last compaction
 * boundary. Lines that are not JSON objects are skipped — parse, don't validate.
 */
export function parseTranscriptEvents(jsonl: string): readonly TranscriptEvent[] {
  const entries = jsonl.split("\n").map(parseLine).filter((entry) => entry !== undefined);
  const lastBoundary = entries.findLastIndex(isCompactBoundary);
  return entries.slice(lastBoundary + 1).flatMap(entryEvents);
}
