/**
 * Antigravity CLI (`agy`) parent `transcript_full.jsonl` → `core/rules-gate`
 * `TranscriptEvent[]` adapter (ADR-0233).
 *
 * Slices after the last `type === "CHECKPOINT"` compaction boundary, preserves
 * exact line coverage from `agy`'s `Showing lines A-B of N` `read_file` header
 * (including byte-offset continuations and refusing spilled truncated reads),
 * extracts `LOOM: applying` from assistant prose or completed `run_command`
 * lines, and identifies the `PLANNER_RESPONSE` owning `pendingStepIdx` (even
 * before `agy` flushes the pending `GENERIC` step) so same-message reads never
 * satisfy the gate.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { agySpill } from "./agy-child-tools";
import { parseAgyTranscript, stripAgyStepTimestamps, type AgyPairedToolCall } from "./agy-transcript-projection";
import type { TranscriptEvent } from "./rules-gate";
import { isRecord } from "./plain-record";

const AGY_READ_MAX_LINES = 800;
const SHOWING_LINES_HEADER_RE = /^Showing lines (\d+)-(\d+) of (\d+)$/u;
const PARTIAL_READ_HEADER_RE = /^Partial read \(lines \d+-\d+ of \d+\)\./u;
const SPILL_BANNER_PREFIX = "The tool's output was truncated due to being too long.";
const USER_REQUEST_SLASH_RE = /<USER_REQUEST>\s*\/([a-z0-9][a-z0-9-]*)(?:\s|<|$)/iu;

export type AgyRulesTranscriptProjection = Readonly<{
  events: readonly TranscriptEvent[];
  pendingCallId: string | undefined;
}>;

type ReadSpan = Readonly<{ offset: number; limit: number; returnedLines: number | null }>;

/**
 * Locate the `agy` `read_file` header line at the start of `body`, skipping at
 * most a few optional leading Loom notice/blank lines (`[Loom ...]`) so file
 * body contents can never spoof a `Showing lines` header.
 */
function findAgyReadHeader(body: string): string | null {
  const lines = body.split("\n");
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("[Loom")) continue;
    return trimmed;
  }
  return null;
}

function readSpanOf(call: AgyPairedToolCall, conversationId: string): ReadSpan {
  const startArg = typeof call.args.StartLine === "number" && Number.isInteger(call.args.StartLine) && call.args.StartLine >= 1
    ? call.args.StartLine
    : 1;
  const endArg = typeof call.args.EndLine === "number" && Number.isInteger(call.args.EndLine) && call.args.EndLine >= startArg
    ? call.args.EndLine
    : null;
  const argLimit = endArg === null ? AGY_READ_MAX_LINES : Math.min(AGY_READ_MAX_LINES, endArg - startArg + 1);

  if (call.resultContent === null) return { offset: startArg, limit: argLimit, returnedLines: null };
  const body = stripAgyStepTimestamps(call.resultContent);
  const header = findAgyReadHeader(body);
  // Fail closed on spilled outputs, 46 KB byte-cap Partial reads, or unrecognized headers so rules-gate never credits e.limit.
  if (
    header === null
    || header.startsWith(SPILL_BANNER_PREFIX)
    || PARTIAL_READ_HEADER_RE.test(header)
    || (call.resultStepIndex !== null && agySpill(body, conversationId, call.resultStepIndex) !== null)
  ) {
    return { offset: startArg, limit: argLimit, returnedLines: 0 };
  }
  const match = SHOWING_LINES_HEADER_RE.exec(header);
  if (match === null) return { offset: startArg, limit: argLimit, returnedLines: 0 };
  const shownStart = Number(match[1]);
  const shownEnd = Number(match[2]);
  const returnedLines = shownEnd >= shownStart ? shownEnd - shownStart + 1 : 0;
  return { offset: shownStart, limit: Math.max(argLimit, returnedLines), returnedLines };
}

function eventsForPairedCall(
  call: AgyPairedToolCall,
  isPending: boolean,
  conversationId: string,
): readonly TranscriptEvent[] {
  const callId = `step-${call.plannerStepIndex}-call-${call.callIndex}`;
  const messageId = `step-${call.plannerStepIndex}`;
  const events: TranscriptEvent[] = [];

  if (call.name === "read_file" && typeof call.args.Path === "string" && call.args.Path !== "") {
    const span = readSpanOf(call, conversationId);
    events.push({ kind: "read", callId, messageId, path: call.args.Path, offset: span.offset, limit: span.limit });
    if (!isPending && call.status === "DONE") {
      events.push({ kind: "result", callId, ok: true, returnedLines: span.returnedLines });
    } else if (!isPending && call.status === "ERROR") {
      events.push({ kind: "result", callId, ok: false });
    }
    return events;
  }

  if ((call.name === "write_file" || call.name === "edit_file") && typeof call.args.Path === "string" && call.args.Path !== "") {
    events.push({ kind: "write", callId, messageId, path: call.args.Path });
  } else if (call.name === "run_command" && typeof call.args.CommandLine === "string") {
    events.push({ kind: "command", callId, messageId, command: call.args.CommandLine });
  } else {
    events.push({ kind: "other-call", callId, messageId });
  }

  if (!isPending && call.status === "DONE") {
    events.push({ kind: "result", callId, ok: true, returnedLines: null });
  } else if (!isPending && call.status === "ERROR") {
    events.push({ kind: "result", callId, ok: false });
  }
  return events;
}

function lastCheckpointIndex(lines: readonly string[]): number {
  let checkpoint = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && parsed.type === "CHECKPOINT") checkpoint = i;
    } catch {
      // unread-failure: malformed JSONL lines cannot be compaction checkpoints
    }
  }
  return checkpoint;
}

/**
 * Project an `agy` parent `transcript_full.jsonl` into `rules-gate` events,
 * resetting at the latest `CHECKPOINT` compaction step and excluding any
 * same-turn reads belonging to `pendingStepIdx` (even before the pending
 * `GENERIC` step is flushed to disk).
 */
export function agyRulesTranscriptEvents(
  lines: readonly string[],
  pendingStepIdx?: number,
  conversationId = "",
): AgyRulesTranscriptProjection {
  const checkpoint = lastCheckpointIndex(lines);
  const windowLines = checkpoint >= 0 ? lines.slice(checkpoint + 1) : lines;
  const transcript = parseAgyTranscript(windowLines);
  const events: TranscriptEvent[] = [];
  let lastPlannerStepBeforePending: number | null = null;

  for (const line of transcript.lines) {
    if (line.kind !== "json") continue;
    const { type, content, step_index: stepIndex } = line.value;
    if (type === "USER_INPUT" && typeof content === "string") {
      const slash = USER_REQUEST_SLASH_RE.exec(content);
      if (slash !== null) events.push({ kind: "skill-command", name: slash[1].toLowerCase() });
    } else if (type === "PLANNER_RESPONSE") {
      const numericStep = typeof stepIndex === "number" ? stepIndex : line.lineNumber;
      if (pendingStepIdx !== undefined && numericStep < pendingStepIdx) {
        lastPlannerStepBeforePending = numericStep;
      }
      if (typeof content === "string" && content !== "") {
        events.push({ kind: "text", messageId: `step-${numericStep}`, text: content });
      }
    }
  }

  let pendingCallId: string | undefined;
  for (const call of transcript.pairedCalls) {
    const isPending = pendingStepIdx !== undefined && (
      call.resultStepIndex === pendingStepIdx
      || (call.resultStepIndex === null && call.plannerStepIndex + 1 + call.callIndex === pendingStepIdx)
    );
    if (isPending) pendingCallId = `step-${call.plannerStepIndex}-call-${call.callIndex}`;
    events.push(...eventsForPairedCall(call, isPending, conversationId));
  }

  // If PreToolUse fired before agy wrote the pending GENERIC step (or its PLANNER_RESPONSE entry),
  // bind a synthetic pending call on the latest owning PLANNER_RESPONSE so same-message reads never satisfy the gate.
  if (pendingCallId === undefined && pendingStepIdx !== undefined && lastPlannerStepBeforePending !== null) {
    const syntheticId = `step-${lastPlannerStepBeforePending}-pending-${pendingStepIdx}`;
    events.push({ kind: "other-call", callId: syntheticId, messageId: `step-${lastPlannerStepBeforePending}` });
    pendingCallId = syntheticId;
  }

  return Object.freeze({ events: Object.freeze(events), pendingCallId });
}
