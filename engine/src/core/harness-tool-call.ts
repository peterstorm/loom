/**
 * Harness tool-call adapters: the two pure parsers that normalize one
 * finished tool call into the harness-neutral `HarnessToolCall` the shared
 * minting rule reads (AD-8, INV-4).
 *
 * - `claudeToolCall(payload)` reads Claude Code's PostToolUse or
 *   PostToolUseFailure hook payload.
 * - `piToolCall(event, cwd)` reads a Pi child's `tool_result` event.
 *
 * Each reads its harness's own result shape and nothing else, so the facts
 * the shared shell (`machine/tool-evidence-recorder.ts`) mints from one call
 * are the same on both harnesses. Both are total and never throw. Claude
 * Code's current Bash payloads carry no exit field. It reports a finished
 * Bash call through one of two hook events: a success means exit 0, and a
 * failure's `error` names the code (`claudeBashOutcome`). An explicit exit
 * field is still honoured when present, and an unknown Claude Code Bash shape
 * degrades to `exit-unknown`, the outcome that trusts least. Pi uses
 * `details.exitCode` when it is an integer, and otherwise reads `isError` as
 * exit 1 or 0, with an unrecognised result as exit 0 (`piBashOutcome`).
 * An unknown file-tool shape counts as success on both, so a harness format
 * change cannot starve the ledger of writes (`isClaudeToolFailure`).
 *
 * Pi 0.83 `tool_result` shape, probed in
 * `@earendil-works/pi-coding-agent@0.83.0` (dist/core/extensions/types.d.ts,
 * dist/core/tools/bash.js, dist/core/extensions/runner.js), and unchanged in
 * 0.84.2:
 *
 *   { type: "tool_result"; toolName: "bash" | "read" | "edit" | "write" | …;
 *     toolCallId: string; input: Record<string, unknown>;
 *     content: (TextContent | ImageContent)[]; isError: boolean; details }
 *
 * - The bash tool exposes NO exit code: `details` is
 *   `{ truncation?, fullOutputPath? } | undefined`. A nonzero exit throws,
 *   which Pi reports as `isError: true` with the text content ending in
 *   `Command exited with code N`. An abort ends in `Command aborted`; a
 *   timeout in `Command timed out after N seconds`, which from Pi 1.5.1 may go
 *   on to say that the shell had exited and its background processes had not.
 *   All are kills: the command never finished.
 * - File tools report failure only through `isError`. Pi's tools take the
 *   file path as `input.path` (Claude Code: `input.file_path`).
 * - `tool_result` handlers chain: a later handler sees an earlier handler's
 *   `content`/`isError` rewrite. The Pi recorder therefore registers before
 *   every other `tool_result` handler, so it reads the tool's own result.
 */

import { agyCommandOutcome, agySpill, restoreAgySpill, type ReadAgySpill } from "./agy-child-tools";
import { parseErr, parseOk, type LineParseResult } from "./parse-result";
import { isRecord } from "./plain-record";
import type {
  BashToolOutcome,
  FileToolOutcome,
  HarnessToolCall,
  ToolCallId,
} from "../machine/harness-tool-call-types";

/** The parsed harness call id: a non-empty string, or no id at all. */
function parseToolCallId(raw: unknown): ToolCallId | null {
  return typeof raw === "string" && raw !== "" ? (raw as ToolCallId) : null;
}

const recordOrEmpty = (raw: unknown): Readonly<Record<string, unknown>> => (isRecord(raw) ? raw : {});

const isIntegerExit = (raw: unknown): raw is number => typeof raw === "number" && Number.isInteger(raw);

/** A harness tool name's vocabulary entry, read from the table's own keys
 *  only: an untrusted name such as `constructor` is `Other`, never a
 *  prototype member. */
const toolOf = (table: Readonly<Record<string, HarnessToolCall["tool"]>>, name: string): HarnessToolCall["tool"] =>
  Object.hasOwn(table, name) ? table[name] ?? "Other" : "Other";

/** Build the call for its tool, so each tool carries only its own outcome kind. */
function normalized(
  tool: HarnessToolCall["tool"],
  common: Pick<HarnessToolCall, "input" | "callId" | "cwd">,
  fileOutcome: () => FileToolOutcome,
  bashOutcome: () => BashToolOutcome,
): HarnessToolCall {
  switch (tool) {
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      return { ...common, tool, outcome: fileOutcome() };
    case "Bash":
      return { ...common, tool, outcome: bashOutcome() };
    case "Other":
      return { ...common, tool };
  }
}

// ─── Claude Code ──────────────────────────────────────────────────────────

/** Claude Code's tool names already are the harness vocabulary. */
const CLAUDE_TOOLS: Readonly<Record<string, HarnessToolCall["tool"]>> = Object.freeze({
  Read: "Read",
  Write: "Write",
  Edit: "Edit",
  MultiEdit: "MultiEdit",
  Bash: "Bash",
});

/** The hook payload fields the adapter reads. PostToolUse carries
 *  `tool_response`; PostToolUseFailure carries `error` and `is_interrupt`.
 *  `cwd` is required: the hook shell supplies its own fallback when the
 *  harness sent none. */
export type ClaudeToolPayload = Readonly<{
  hook_event_name?: unknown;
  tool_name: string;
  tool_input?: unknown;
  tool_response?: unknown;
  error?: unknown;
  is_interrupt?: unknown;
  /** Harness id of this tool call: the ledger idempotency key, so a
   *  duplicated hook delivery never double-counts. */
  tool_use_id?: unknown;
  cwd: string;
}>;

/**
 * How Claude Code delivered one finished call. It fires PostToolUse only when
 * the tool succeeded and PostToolUseFailure when it failed, and a Bash command
 * that exits non-zero is a failed call. Probed in Claude Code 2.1.286: the
 * failure input is `{ tool_name, tool_input, tool_use_id, error, is_interrupt,
 * duration_ms }` beside the session fields, and a Bash `error` starts
 * `Exit code N`.
 *
 * A success carries its tool input, because whether a Bash success finished
 * depends on it (`run_in_background`); a success cannot be read without it.
 */
export type ClaudeToolResult =
  | Readonly<{ kind: "succeeded"; toolResponse: unknown; input: Readonly<Record<string, unknown>> }>
  | Readonly<{ kind: "failed"; error: string; interrupted: boolean }>;

/**
 * The result a Claude Code hook payload reports. Only an explicit
 * PostToolUseFailure event is a failure; any other payload carries the
 * PostToolUse `tool_response`, and one without a `tool_response` reads as an
 * unknown exit, never as exit 0. The adapter is total over a failure event
 * for any tool, while `hooks/hooks.json` wires that event for Bash only: a
 * failed file tool mints nothing, so only Bash failures are worth recording.
 */
export function claudeToolResult(payload: ClaudeToolPayload): ClaudeToolResult {
  return payload.hook_event_name === "PostToolUseFailure"
    ? {
        kind: "failed",
        error: typeof payload.error === "string" ? payload.error : "",
        interrupted: payload.is_interrupt === true,
      }
    : { kind: "succeeded", toolResponse: payload.tool_response, input: recordOrEmpty(payload.tool_input) };
}

/**
 * Did Claude Code report this file-tool call as FAILED? Field names vary
 * across harness versions (`is_error`, `isError`, `success: false`, an
 * `error` payload); unknown shapes count as success so the recorder does not
 * silently starve the ledger on a harness format change.
 */
export function isClaudeToolFailure(toolResponse: unknown): boolean {
  if (!isRecord(toolResponse)) return false;
  if (toolResponse.is_error === true || toolResponse.isError === true) return true;
  if (toolResponse.success === false) return true;
  if (typeof toolResponse.error === "string" && toolResponse.error.trim() !== "") return true;
  return typeof toolResponse.error === "object" && toolResponse.error !== null;
}

/** The line a failed Claude Code Bash call's `error` starts with. */
const CLAUDE_EXIT_LINE = /^(?:Error: )?Exit code (\d+)(?:\n|$)/;

/** The status line Claude Code adds when its Bash timeout killed the command. */
const CLAUDE_TIMED_OUT = /(?:^|\n)Command timed out after /;

/**
 * A failed Claude Code Bash call. An interrupt or a timeout is a kill: the
 * command never finished, even though a timeout's `error` also starts
 * `Exit code 143`. Otherwise `Exit code N` is the exit, and the rest of the
 * error is the captured output. A failure without that line (the command
 * never spawned) has no known exit.
 */
function failedBashOutcome(error: string, interrupted: boolean): BashToolOutcome {
  if (interrupted || CLAUDE_TIMED_OUT.test(error)) return { kind: "interrupted" };
  const exitLine = CLAUDE_EXIT_LINE.exec(error);
  if (exitLine === null) return { kind: "exit-unknown", stdout: error };
  return { kind: "exited", exit: Number(exitLine[1]), stdout: error.slice(exitLine[0].length) };
}

/**
 * A successful Claude Code Bash call, read defensively from its
 * `tool_response`.
 * - `interrupted: true` is a kill. A call with `run_in_background`, or with a
 *   `backgroundTaskId` in the response, is backgrounded: it returned before its
 *   command finished.
 * - An integer `exit_code` (or the `exitCode`, `returnCode`, `code`
 *   spellings of other harness versions) is the exit.
 * - Claude Code's Bash success shape (`stdout` and a boolean `interrupted`)
 *   means exit 0, unless it carries a `returnCodeInterpretation`: that marks
 *   a non-zero exit the harness chose not to call a failure (`grep` finding
 *   nothing), whose code is unknown.
 * - Anything else, including a bare string, is an unknown exit, which never
 *   counts as success on its own.
 */
function succeededBashOutcome(toolResponse: unknown, input: Readonly<Record<string, unknown>>): BashToolOutcome {
  if (typeof toolResponse === "string") return { kind: "exit-unknown", stdout: toolResponse };
  if (!isRecord(toolResponse)) return { kind: "exit-unknown", stdout: "" };
  if (toolResponse.interrupted === true) return { kind: "interrupted" };
  if (input.run_in_background === true || typeof toolResponse.backgroundTaskId === "string") return { kind: "backgrounded" };
  const stdoutRaw = toolResponse.stdout ?? toolResponse.output;
  const stdout = typeof stdoutRaw === "string" ? stdoutRaw : "";
  const exit = toolResponse.exit_code ?? toolResponse.exitCode ?? toolResponse.returnCode ?? toolResponse.code;
  if (isIntegerExit(exit)) return { kind: "exited", exit, stdout };
  const successShape = typeof toolResponse.stdout === "string" && typeof toolResponse.interrupted === "boolean";
  const reinterpreted = typeof toolResponse.returnCodeInterpretation === "string";
  return successShape && !reinterpreted ? { kind: "exited", exit: 0, stdout } : { kind: "exit-unknown", stdout };
}

/**
 * Claude Code's spill of a large Bash result. Over its inline budget it keeps
 * only the head of the output in `tool_response.stdout` (30 000 characters,
 * probed in Claude Code 2.1.x) and writes the whole output to the file
 * `persistedOutputPath` names, `persistedOutputSize` bytes long. The tail,
 * where `helper run-tests` prints its receipt as the last line, is then only
 * in that file.
 */
export type PersistedBashOutput = Readonly<{ path: string; bytes: number; head: string }>;

/** The spill a successful Claude Code Bash payload reports, or null when its
 *  output is inline (or the payload is any other call). */
export function persistedBashOutput(payload: ClaudeToolPayload): PersistedBashOutput | null {
  if (payload.hook_event_name === "PostToolUseFailure" || toolOf(CLAUDE_TOOLS, payload.tool_name) !== "Bash") return null;
  const response = payload.tool_response;
  if (!isRecord(response)) return null;
  const { persistedOutputPath: path, persistedOutputSize: bytes, stdout: head } = response;
  return typeof path === "string" && path !== "" && typeof bytes === "number" && Number.isSafeInteger(bytes) &&
    bytes > 0 && typeof head === "string"
    ? { path, bytes, head }
    : null;
}

/**
 * The payload with its spilled stdout restored: `whole` replaces the head
 * only when it is the whole output this payload's own spill reported, exactly
 * `bytes` bytes of UTF-8 that begin with the head the harness kept. The spill
 * is read from the payload itself, so a spill cannot be paired with another
 * call's output. Anything else (no spill, or a file rewritten, truncated or
 * swapped since the call) returns `null`, and the payload keeps its head,
 * which carries no receipt and so mints nothing.
 */
export function withPersistedBashOutput(payload: ClaudeToolPayload, whole: string): ClaudeToolPayload | null {
  const spill = persistedBashOutput(payload);
  if (spill === null || Buffer.byteLength(whole, "utf8") !== spill.bytes || !whole.startsWith(spill.head)) return null;
  return { ...payload, tool_response: { ...recordOrEmpty(payload.tool_response), stdout: whole } };
}

/** A Claude Code Bash call's outcome, from the hook event that delivered it. */
export function claudeBashOutcome(result: ClaudeToolResult): BashToolOutcome {
  return result.kind === "failed"
    ? failedBashOutcome(result.error, result.interrupted)
    : succeededBashOutcome(result.toolResponse, result.input);
}

/** Normalize Claude Code's PostToolUse or PostToolUseFailure payload. */
export function claudeToolCall(payload: ClaudeToolPayload): HarnessToolCall {
  const result = claudeToolResult(payload);
  return normalized(
    toolOf(CLAUDE_TOOLS, payload.tool_name),
    { input: recordOrEmpty(payload.tool_input), callId: parseToolCallId(payload.tool_use_id), cwd: payload.cwd },
    () => (result.kind === "failed" || isClaudeToolFailure(result.toolResponse) ? { kind: "failed" } : { kind: "succeeded" }),
    () => claudeBashOutcome(result),
  );
}

/**
 * One tool call before it runs (ADR-0124): its tool and input as the harness
 * will hand them to the minting rule once the call completes, and the
 * directory it runs in. A guard reads from it the FileWrite facts the call
 * would mint (`pendingWriteFacts`), never an outcome, which does not exist yet.
 */
export type PendingToolCall = Readonly<{ tool: HarnessToolCall["tool"]; input: Readonly<Record<string, unknown>>; cwd: string }>;

/** Normalize Claude Code's PreToolUse payload fields into the call its PostToolUse will carry. */
export function claudePendingToolCall(toolName: string, toolInput: unknown, cwd: string): PendingToolCall {
  return Object.freeze({ tool: toolOf(CLAUDE_TOOLS, toolName), input: recordOrEmpty(toolInput), cwd });
}

// ─── Pi ───────────────────────────────────────────────────────────────────

/** Pi's lowercase tool names, mapped onto the harness vocabulary: the one Pi
 *  tool table. Every other Pi tool (`grep`, `find`, `ls`, `subagent`, custom
 *  tools) is `Other`. */
const PI_TOOLS: Readonly<Record<string, HarnessToolCall["tool"]>> = Object.freeze({
  read: "Read",
  write: "Write",
  edit: "Edit",
  multi_edit: "MultiEdit",
  bash: "Bash",
});

/**
 * A tool name read back from a Pi transcript, as the tool it spells in
 * `PI_TOOLS`: case-folded, with `multiedit` (Claude's `MultiEdit`, folded)
 * read as `multi_edit`. A live `tool_result` event carries the registered
 * name exactly (`piToolCall`); a transcript is read after the fact for what
 * the child may have written, so a spelling a live event would not carry
 * still reads as the tool it names rather than as `Other`.
 */
export function piTranscriptTool(name: string): HarnessToolCall["tool"] {
  const folded = name.toLowerCase();
  return toolOf(PI_TOOLS, folded === "multiedit" ? "multi_edit" : folded);
}

/**
 * The tool-input keys that may name a Pi write target, in probe order. One
 * ordered vocabulary for the extension's write guard (`piWriteTargetPaths`)
 * and the transcript's write targets (`pi/transcript-adapter.ts`), so the
 * paths a guard verified and the paths a settlement attributes cannot drift.
 */
export const WRITE_TARGET_KEYS = Object.freeze(["path", "file_path", "filePath"] as const);

/**
 * What one tool input says of its own write target, the one reading both
 * `writeTargetPathOf` and `piWriteTargetPaths` share:
 * - `absent`: no `WRITE_TARGET_KEYS` key is present at all;
 * - `named`: the value of the first key, in probe order, whose value is not
 *   nullish is a non-empty string;
 * - `unnamed`: a key is present, but that first non-nullish value is not a
 *   non-empty string, or every present key holds `null`/`undefined`. A later
 *   key never stands in for an earlier non-nullish value that is not a path,
 *   so the target a guard verifies is the one the tool reads.
 */
type OwnWriteTarget =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "named"; path: string }>
  | Readonly<{ kind: "unnamed" }>;

const ABSENT_TARGET: OwnWriteTarget = Object.freeze({ kind: "absent" });
const UNNAMED_TARGET: OwnWriteTarget = Object.freeze({ kind: "unnamed" });

function ownWriteTargetOf(input: Readonly<Record<string, unknown>>): OwnWriteTarget {
  if (!WRITE_TARGET_KEYS.some((key) => key in input)) return ABSENT_TARGET;
  const key = WRITE_TARGET_KEYS.find((candidate) => input[candidate] != null);
  const value = key === undefined ? undefined : input[key];
  return typeof value === "string" && value.length > 0 ? Object.freeze({ kind: "named", path: value }) : UNNAMED_TARGET;
}

/** The input's own write target when it names one (`ownWriteTargetOf`), else `null`. */
export function writeTargetPathOf(args: unknown): string | null {
  if (!isRecord(args)) return null;
  const target = ownWriteTargetOf(args);
  return target.kind === "named" ? target.path : null;
}

export type PiWriteTargetPathsResult = LineParseResult<readonly [string, ...string[]]>;

/** A frozen success or refusal; the value type comes from the caller's declared result. */
const accepted = <T>(value: T): LineParseResult<T> => Object.freeze(parseOk(value));
const refused = <T>(error: string): LineParseResult<T> => Object.freeze(parseErr<T>(error));

/**
 * A path that Pi's file tools do not take as it is written: they drop a leading
 * `@`, put the home folder for `~`, open a `file://` address and make every kind
 * of space a plain one. Whoever else resolves such a path means another file.
 */
const PI_REWRITES_PATH = /^(?:@|~(?:\/|$)|file:\/\/)|[\u00A0\u2000-\u200A\u202F\u205F\u3000]/u;

/** `path` as a target every reader takes for the same file. */
const plainTarget = (at: string, path: string): LineParseResult<string> =>
  PI_REWRITES_PATH.test(path)
    ? refused(`${at} names ${JSON.stringify(path)}, which Pi would read as another path: give a plain relative or absolute path, without a leading @ or ~, file:// or unusual spaces`)
    : accepted(path);

const unnamedTargetError = (path: string): string => `${path} must name one non-empty path, file_path, or filePath target`;

/** One `edits[]` entry's target: an entry must name its own. */
const editTarget = (edit: unknown, index: number): LineParseResult<string> => {
  const at = `write input.edits[${index}]`;
  if (!isRecord(edit)) return refused(`${at} must be a plain object`);
  const target = ownWriteTargetOf(edit);
  return target.kind === "named" ? plainTarget(at, target.path) : refused(unnamedTargetError(at));
};

/**
 * Every target one Pi write-tool input names: its own target, or else each of
 * its `edits[]` targets (deduplicated, in order). A target key that is
 * present, even holding `null`, commits the input to its own target
 * (`ownWriteTargetOf`): `edits[]` is read only when no target key is present,
 * so `{ path: null, edits: [...] }` fails rather than reading the edits. A
 * path Pi would rewrite is no target (`PI_REWRITES_PATH`). All or nothing: one
 * target that cannot be proven fails the whole input, so no partial batch exists.
 */
export function piWriteTargetPaths(raw: unknown): PiWriteTargetPathsResult {
  if (!isRecord(raw)) return refused("write input must be a plain object");
  const own = ownWriteTargetOf(raw);
  if (own.kind === "named") {
    const target = plainTarget("write input", own.path);
    return target.ok ? accepted(Object.freeze([target.value] as const)) : target;
  }
  if (own.kind === "unnamed") return refused(unnamedTargetError("write input"));
  if (!Array.isArray(raw.edits) || raw.edits.length === 0) {
    return refused("write input must contain a target or a non-empty edits array");
  }
  // Head first: the first edit's target makes the list non-empty by type.
  const [firstEdit, ...restEdits] = raw.edits as readonly unknown[];
  const first = editTarget(firstEdit, 0);
  if (!first.ok) return first;
  const paths: [string, ...string[]] = [first.value];
  for (const [offset, edit] of restEdits.entries()) {
    const parsed = editTarget(edit, offset + 1);
    if (!parsed.ok) return parsed;
    if (!paths.includes(parsed.value)) paths.push(parsed.value);
  }
  return accepted(Object.freeze(paths));
}

/** The `tool_result` event fields the adapter reads, all untrusted. */
export type PiToolResultEvent = Readonly<{
  /** Pi's event discriminant (`"tool_result"`); not read. */
  type?: string;
  toolName: string;
  toolCallId?: unknown;
  input?: unknown;
  content?: unknown;
  isError?: unknown;
  details?: unknown;
}>;

/** The status line Pi's bash tool appends when it killed the command. From Pi 1.5.1 a timeout may add that the shell itself had exited. */
const PI_KILLED_STATUS = /(?:^|\n)Command (?:aborted|timed out after [\d.]+ seconds(?:\. The shell exited [^\n]*)?)$/;

/** The text blocks of a Pi result, joined: the captured output. */
export function piText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
}

/**
 * A Pi bash result's outcome, read only from that call's own result (FR-033):
 * `details.exitCode` when it is an integer, otherwise `isError` read as 1 or
 * 0. An error result ending in Pi's abort or timeout status line is a kill:
 * the command never finished, so it is `interrupted`. `details.exitCode` is
 * absent in Pi 0.83 and 0.84 (see the shape above); that branch exists only
 * for a future Pi version that adds it.
 */
function piBashOutcome(event: PiToolResultEvent): BashToolOutcome {
  const stdout = piText(event.content);
  const exitCode = isRecord(event.details) ? event.details.exitCode : undefined;
  if (isIntegerExit(exitCode)) return { kind: "exited", exit: exitCode, stdout };
  const failed = event.isError === true;
  if (failed && PI_KILLED_STATUS.test(stdout.trimEnd())) return { kind: "interrupted" };
  return { kind: "exited", exit: failed ? 1 : 0, stdout };
}

/**
 * Pi's spill of a large Bash result (the twin of Claude Code's
 * `persistedBashOutput`): over its inline budget (2000 lines or 50 KiB,
 * probed in Pi 1.10) Pi keeps the tail of the output in the result text and
 * writes the whole combined output to `fullOutputPath`, `truncation.totalBytes`
 * long. The tail, where `helper run-tests` prints its receipt as the last
 * line, is then only in that file.
 */
export type PiPersistedBashOutput = Readonly<{ path: string; bytes: number; tail: string }>;

/** The spill a successful Pi Bash result reports, or null when its output is
 *  inline (or the result is any other tool, or a failure). */
export function piPersistedBashOutput(event: PiToolResultEvent): PiPersistedBashOutput | null {
  if (event.isError === true || toolOf(PI_TOOLS, event.toolName) !== "Bash") return null;
  if (!isRecord(event.details)) return null;
  const { fullOutputPath: path, truncation } = event.details;
  if (!isRecord(truncation)) return null;
  const { truncated, totalBytes, content: tail } = truncation;
  return typeof path === "string" && path !== "" && truncated === true &&
    typeof totalBytes === "number" && Number.isSafeInteger(totalBytes) && totalBytes > 0 &&
    typeof tail === "string" && tail !== ""
    ? { path, bytes: totalBytes, tail }
    : null;
}

/**
 * The event with its spilled output restored: `whole` replaces the truncated
 * text only when it is the whole output this event's own spill reported,
 * exactly `bytes` bytes of UTF-8 that end with the tail the harness kept. Pi's
 * tail truncation joins the kept lines with a newline and drops the empty line
 * after a final newline, so a spill file that ended with `\n` ends with the
 * kept tail followed by that newline. The spill is read from the event itself,
 * so a spill cannot be paired with another call's output. Anything else (no
 * spill, or a file rewritten, truncated or swapped since the call) returns
 * `null`, and the event keeps its truncated text, which carries no receipt and
 * so mints nothing.
 */
export function withPersistedPiBashOutput(event: PiToolResultEvent, whole: string): PiToolResultEvent | null {
  const spill = piPersistedBashOutput(event);
  if (spill === null || Buffer.byteLength(whole, "utf8") !== spill.bytes) return null;
  if (!whole.endsWith(spill.tail) && !whole.endsWith(`${spill.tail}\n`)) return null;
  return { ...event, content: [{ type: "text", text: whole }] };
}

/** The save error of a truncated Pi Bash result whose spill file could not be written, or null. */
export function piTruncatedOutputSaveError(event: PiToolResultEvent): string | null {
  if (event.isError === true || toolOf(PI_TOOLS, event.toolName) !== "Bash") return null;
  if (!isRecord(event.details)) return null;
  const { fullOutputPath: path, fullOutputError: error, truncation } = event.details;
  if (!isRecord(truncation) || truncation.truncated !== true) return null;
  return (typeof path !== "string" || path === "") && typeof error === "string" && error !== "" ? error : null;
}

/** One Pi tool call as `tool`, its outcome read from the result alone. */
function piCallAs(tool: HarnessToolCall["tool"], event: PiToolResultEvent, cwd: string): HarnessToolCall {
  return normalized(
    tool,
    { input: recordOrEmpty(event.input), callId: parseToolCallId(event.toolCallId), cwd },
    () => (event.isError === true ? { kind: "failed" } : { kind: "succeeded" }),
    () => piBashOutcome(event),
  );
}

/** Normalize a Pi child's `tool_result` event. Pi events carry no cwd: the
 *  shell passes the session's. */
export function piToolCall(event: PiToolResultEvent, cwd: string): HarnessToolCall {
  return piCallAs(toolOf(PI_TOOLS, event.toolName), event, cwd);
}

/** Normalize a Pi child's `tool_call` event into the call its `tool_result` will carry. */
export function piPendingToolCall(toolName: string, input: unknown, cwd: string): PendingToolCall {
  return Object.freeze({ tool: toolOf(PI_TOOLS, toolName), input: recordOrEmpty(input), cwd });
}

/** Normalize one tool call a Pi transcript recorded, paired with its result:
 *  `piToolCall`'s outcome rules over the transcript's name reading
 *  (`piTranscriptTool`). */
export function piTranscriptToolCall(event: PiToolResultEvent, cwd: string): HarnessToolCall {
  return piCallAs(piTranscriptTool(event.toolName), event, cwd);
}

// ─── Antigravity CLI (`agy`) ──────────────────────────────────────────────

const AGY_TOOLS: Readonly<Record<string, HarnessToolCall["tool"]>> = Object.freeze({
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  run_command: "Bash",
});

/** Normalize `agy`'s PascalCase tool args into the shared `file_path`/`command` vocabulary. */
function agyNormalizedInput(tool: HarnessToolCall["tool"], rawArgs: unknown): Readonly<Record<string, unknown>> {
  const args = recordOrEmpty(rawArgs);
  if (tool === "Bash") {
    return Object.freeze({ ...args, ...(typeof args.CommandLine === "string" ? { command: args.CommandLine } : {}) });
  }
  if (tool === "Read" || tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const target = typeof args.Path === "string" ? args.Path : undefined;
    return Object.freeze({
      ...args,
      ...(target === undefined ? {} : { file_path: target, path: target }),
      ...(typeof args.Content === "string" ? { content: args.Content } : {}),
    });
  }
  return args;
}

/** The `agy` PostToolUse hook payload fields `agyToolCall` reads. */
export type AgyToolPayload = Readonly<{
  toolName: string;
  toolArgs?: unknown;
  result?: unknown;
  error?: unknown;
  conversationId?: unknown;
  stepIdx?: unknown;
  cwd: string;
}>;

const AGY_BACKGROUNDED = /^Tool is running as a background task with task id:/u;

function agyBashOutcome(payload: AgyToolPayload, readSpill: ReadAgySpill): BashToolOutcome {
  const args = recordOrEmpty(payload.toolArgs);
  if (args.IsDaemon === true) return { kind: "backgrounded" };
  const resultText = typeof payload.result === "string" ? payload.result : "";
  const errorText = typeof payload.error === "string" ? payload.error : "";
  if (resultText === "" && errorText !== "") return { kind: "exit-unknown", stdout: errorText };
  if (AGY_BACKGROUNDED.test(resultText)) return { kind: "backgrounded" };
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  const stepIdx = typeof payload.stepIdx === "number" ? payload.stepIdx : -1;
  const spill = conversationId !== "" && stepIdx >= 0 ? agySpill(resultText, conversationId, stepIdx) : null;
  const whole = spill === null ? resultText : restoreAgySpill(spill, readSpill);
  return agyCommandOutcome(whole);
}

/** Normalize an `agy` PostToolUse payload into the harness-neutral `HarnessToolCall`. */
export function agyToolCall(payload: AgyToolPayload, readSpill: ReadAgySpill = () => null): HarnessToolCall {
  const tool = toolOf(AGY_TOOLS, payload.toolName);
  const callId = typeof payload.conversationId === "string" && payload.conversationId !== "" && typeof payload.stepIdx === "number"
    ? parseToolCallId(`${payload.conversationId}:${payload.stepIdx}`)
    : null;
  const hasError = typeof payload.error === "string" && payload.error.trim() !== "";
  return normalized(
    tool,
    { input: agyNormalizedInput(tool, payload.toolArgs), callId, cwd: payload.cwd },
    () => (hasError ? { kind: "failed" } : { kind: "succeeded" }),
    () => agyBashOutcome(payload, readSpill),
  );
}

/** Normalize an `agy` PreToolUse payload into the call its PostToolUse will carry. */
export function agyPendingToolCall(toolName: string, toolArgs: unknown, cwd: string): PendingToolCall {
  const tool = toolOf(AGY_TOOLS, toolName);
  return Object.freeze({ tool, input: agyNormalizedInput(tool, toolArgs), cwd });
}
