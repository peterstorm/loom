/**
 * Pure projection over Antigravity CLI (`agy` 1.6.1) `transcript_full.jsonl`
 * files (ADR-0233).
 *
 * Parses every non-blank JSONL line once and exposes:
 *  - `agyTranscriptCandidates`: final payload candidates from the final
 *    `PLANNER_RESPONSE` (direct text, or `send_message` fallback when content
 *    is empty), failing cleanly on corrupt trailing lines;
 *  - `agyToolOutputs`: completed tool-result texts (with `Created At` /
 *    `Completed At` stripped, spilled outputs restored via `readSpill`, and
 *    `Command exited with code N.` headers stripped for ADR-0022 read coverage);
 *  - `agyTranscriptWriteTargets`: paths written/edited by completed
 *    `write_file` / `edit_file` calls;
 *  - `agyAnswerModels`: canonical `model` IDs reported on `PLANNER_RESPONSE`
 *    steps (ADR-0195);
 *  - `agyTranscriptToolCalls`: ordered tool call + positional `GENERIC` result pairs.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { agyCommandOutcome, agySpill, restoreAgySpill, type ReadAgySpill } from "./agy-child-tools";
import type { FinalPayloadCandidate } from "./harness-capture";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "./plain-record";

type ParsedLine =
  | Readonly<{ lineNumber: number; kind: "json"; value: UnknownRecord }>
  | Readonly<{ lineNumber: number; kind: "non-object" }>
  | Readonly<{ lineNumber: number; kind: "json-error"; error: string }>;

export type AgyToolCallEntry = Readonly<{
  name: string;
  args: UnknownRecord;
}>;

export type AgyPairedToolCall = Readonly<{
  plannerStepIndex: number;
  resultStepIndex: number | null;
  callIndex: number;
  name: string;
  args: UnknownRecord;
  status: string | null;
  resultContent: string | null;
}>;

export type AgyTranscript = Readonly<{
  lines: readonly ParsedLine[];
  pairedCalls: readonly AgyPairedToolCall[];
}>;

function parseArgsRecord(raw: unknown): UnknownRecord {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    // unread-failure: malformed tool args in transcript degrade to empty args
    return {};
  }
}

function parseToolCalls(raw: unknown): readonly AgyToolCallEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: AgyToolCallEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    entries.push(Object.freeze({ name: item.name, args: parseArgsRecord(item.args) }));
  }
  return Object.freeze(entries);
}

function parseLine(raw: string, lineNumber: number): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return Object.freeze({ lineNumber, kind: "json-error" as const, error: error instanceof Error ? error.message : String(error) });
  }
  return isRecord(value)
    ? Object.freeze({ lineNumber, kind: "json" as const, value })
    : Object.freeze({ lineNumber, kind: "non-object" as const });
}

function collectGenericStepsForTurn(
  lines: readonly ParsedLine[],
  startIndex: number,
  plannerStepIndex: number,
  hasPlannerStepIndex: boolean,
  callCount: number,
): ReadonlyMap<number, UnknownRecord> {
  const byOffset = new Map<number, UnknownRecord>();
  let positionalIndex = 0;
  for (let j = startIndex + 1; j < lines.length; j++) {
    const next = lines[j];
    if (next.kind !== "json") continue;
    if (next.value.type === "PLANNER_RESPONSE" || next.value.type === "CHECKPOINT" || next.value.type === "USER_INPUT") break;
    if (next.value.type !== "GENERIC") continue;
    if (hasPlannerStepIndex && typeof next.value.step_index === "number") {
      const offset = next.value.step_index - plannerStepIndex - 1;
      if (offset >= 0 && offset < callCount) byOffset.set(offset, next.value);
      continue;
    }
    if (positionalIndex < callCount) {
      byOffset.set(positionalIndex, next.value);
      positionalIndex++;
    }
  }
  return byOffset;
}

function pairToolCalls(lines: readonly ParsedLine[]): readonly AgyPairedToolCall[] {
  const paired: AgyPairedToolCall[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.kind !== "json" || line.value.type !== "PLANNER_RESPONSE") continue;
    const hasPlannerStepIndex = typeof line.value.step_index === "number";
    const plannerStepIndex = hasPlannerStepIndex ? (line.value.step_index as number) : i;
    const calls = parseToolCalls(line.value.tool_calls);
    if (calls.length === 0) continue;

    const stepsByOffset = collectGenericStepsForTurn(lines, i, plannerStepIndex, hasPlannerStepIndex, calls.length);
    for (let c = 0; c < calls.length; c++) {
      const call = calls[c];
      const step = stepsByOffset.get(c);
      paired.push(Object.freeze({
        plannerStepIndex,
        resultStepIndex: step !== undefined && typeof step.step_index === "number" ? step.step_index : null,
        callIndex: c,
        name: call.name,
        args: call.args,
        status: step !== undefined && typeof step.status === "string" ? step.status : null,
        resultContent: step !== undefined && typeof step.content === "string" ? step.content : null,
      }));
    }
  }
  return Object.freeze(paired);
}

/** Parse an `agy` `transcript_full.jsonl` file once. */
export function parseAgyTranscript(lines: readonly string[]): AgyTranscript {
  const parsed: ParsedLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    if (trimmed === "") continue;
    parsed.push(parseLine(trimmed, index + 1));
  }
  return Object.freeze({ lines: Object.freeze(parsed), pairedCalls: pairToolCalls(parsed) });
}

const STEP_TIMESTAMPS = /^Created At: [^\n]*\nCompleted At: [^\n]*\n/u;

/** Strip `agy`'s two-line `Created At` / `Completed At` header from a `GENERIC` step content string. */
export function stripAgyStepTimestamps(content: string): string {
  return content.replace(STEP_TIMESTAMPS, "");
}

/**
 * Extract the final payload candidate(s) from an `agy` subagent transcript.
 *
 * Inspects the final completed `PLANNER_RESPONSE`:
 * - Non-empty `content` -> that single text payload.
 * - Empty `content` with a single `send_message` call carrying a non-empty
 *   string `Message` -> that `Message` payload.
 * - Trailing malformed JSON lines fail closed with line provenance.
 */
export function agyTranscriptCandidates(
  transcript: AgyTranscript,
): DomainResult<readonly FinalPayloadCandidate[], string> {
  for (let i = transcript.lines.length - 1; i >= 0; i--) {
    const line = transcript.lines[i];
    if (line.kind === "json-error") {
      return failure(`corrupt agy transcript JSON at line ${line.lineNumber}: ${line.error}`);
    }
    if (line.kind !== "json" || line.value.type !== "PLANNER_RESPONSE") continue;
    // Never fall back past a failed/canceled/running final PLANNER_RESPONSE to an earlier preamble turn.
    if (line.value.status !== "DONE") return success(Object.freeze([]));
    const step = typeof line.value.step_index === "number" ? line.value.step_index : line.lineNumber;
    const content = typeof line.value.content === "string" ? line.value.content : "";
    if (content.length > 0) {
      return success(Object.freeze([Object.freeze({ origin: `transcript.step[${step}].content`, text: content })]));
    }
    const sends = parseToolCalls(line.value.tool_calls)
      .filter((call) => call.name === "send_message" && typeof call.args.Message === "string" && call.args.Message.length > 0);
    if (sends.length > 0) {
      return success(Object.freeze(sends.map((call, idx) => Object.freeze({
        origin: `transcript.step[${step}].send_message[${idx}]`,
        text: call.args.Message as string,
      }))));
    }
    return success(Object.freeze([]));
  }
  return success(Object.freeze([]));
}

/** Joined stdout of completed `run_command` tool calls in an `agy` transcript (for implementation test fallback). */
export function agyBashTestOutput(
  transcript: AgyTranscript,
  conversationId = "",
  readSpill: ReadAgySpill = () => null,
): string {
  const outputs: string[] = [];
  for (const call of transcript.pairedCalls) {
    if (call.name !== "run_command" || call.status !== "DONE" || call.resultContent === null) continue;
    const stripped = stripAgyStepTimestamps(call.resultContent);
    const spill = conversationId !== "" && call.resultStepIndex !== null
      ? agySpill(stripped, conversationId, call.resultStepIndex)
      : null;
    const whole = spill === null ? stripped : restoreAgySpill(spill, readSpill);
    const outcome = agyCommandOutcome(whole);
    if ((outcome.kind === "exited" || outcome.kind === "exit-unknown") && outcome.stdout.length > 0) {
      outputs.push(outcome.stdout);
    }
  }
  return outputs.join("\n");
}

/** Completed tool-result output texts for ADR-0022 read-coverage verification. */
export function agyToolOutputs(
  transcript: AgyTranscript,
  conversationId = "",
  readSpill: ReadAgySpill = () => null,
): readonly string[] {
  const outputs: string[] = [];
  for (const call of transcript.pairedCalls) {
    if (call.status !== "DONE" || call.resultContent === null) continue;
    const stripped = stripAgyStepTimestamps(call.resultContent);
    const spill = conversationId !== "" && call.resultStepIndex !== null
      ? agySpill(stripped, conversationId, call.resultStepIndex)
      : null;
    const whole = spill === null ? stripped : restoreAgySpill(spill, readSpill);
    if (call.name === "run_command") {
      const outcome = agyCommandOutcome(whole);
      if (outcome.kind === "exited" || outcome.kind === "exit-unknown") {
        if (outcome.stdout.length > 0) outputs.push(outcome.stdout);
      }
      continue;
    }
    if (whole.length > 0) outputs.push(whole);
  }
  return Object.freeze(outputs);
}

/** Every file path written or edited by completed `write_file`/`edit_file` calls. */
export function agyTranscriptWriteTargets(transcript: AgyTranscript): readonly string[] {
  const targets: string[] = [];
  for (const call of transcript.pairedCalls) {
    if (call.status !== "DONE") continue;
    if (call.name !== "write_file" && call.name !== "edit_file") continue;
    if (typeof call.args.Path === "string" && call.args.Path.trim() !== "") {
      targets.push(call.args.Path);
    }
  }
  return Object.freeze(targets);
}

/** Canonical `model` IDs reported by `PLANNER_RESPONSE` turns, in order (ADR-0195). */
export function agyAnswerModels(transcript: AgyTranscript): readonly string[] {
  const models: string[] = [];
  for (const line of transcript.lines) {
    if (line.kind !== "json" || line.value.type !== "PLANNER_RESPONSE") continue;
    if (typeof line.value.model === "string" && line.value.model.trim() !== "") {
      models.push(line.value.model);
    }
  }
  return Object.freeze(models);
}

/** Tool call + positional result pairs parsed from the transcript. */
export function agyTranscriptToolCalls(transcript: AgyTranscript): readonly AgyPairedToolCall[] {
  return transcript.pairedCalls;
}
