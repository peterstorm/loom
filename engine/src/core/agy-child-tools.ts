/**
 * How `agy` speaks when it runs as a Pi child: its hook payloads, its answers
 * and its stream (functional core: no I/O). ADR-0186. Recorded on `agy` 1.6.1.
 *
 * Four of its habits decide the shape here. A hook that fails lets the call go
 * on, so a call runs only by our word (`auto_approve`), and the settings allow
 * none by themselves. The stream has no id for a call; hook and stream both name
 * the conversation and the step, which are used as one. A command that takes
 * long moves to the background, and hook and stream tell its end when it comes.
 * And a command's exit code is only in the text of its result.
 */

import { match } from "ts-pattern";
import type { BashToolOutcome } from "../machine/harness-tool-call-types";
import { WORK_ALLOWS, type JudgedWork } from "./cli-backend";
import {
  addedTo, bashSaid, CLI_QUESTION_TOOL, onFile, QUESTION_TOOL, toldEnd,
  type ChildDialect, type ChildTurn, type EndedCall, type HookAnswer, type PiChildAct, type PiChildCall, type PiChildResult, type Returned, type Said,
} from "./cli-child-dialect";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "./plain-record";

/** The tools a judged `agy` declares. It adds `manage_task` by itself, for commands in the background. */
export const AGY_CHILD_TOOLS = Object.freeze(["read_file", "edit_file", "write_file", "run_command"] as const);
/** The tools it declares for its work. */
export function agyToolsFor(work: JudgedWork): readonly (typeof AGY_CHILD_TOOLS)[number][] {
  const { writes, commands } = WORK_ALLOWS[work];
  return AGY_CHILD_TOOLS.filter((tool) => tool === "run_command" ? commands : writes || tool === "read_file");
}

/** What Loom's own search server offers an `agy` that has no commands, for it has no search of its own. */
const SEARCH_TOOLS = Object.freeze(["search", "list_files"] as const);
/** The names of our servers in the plugin: the one that searches, and the one that asks the user. */
export const AGY_SEARCH_SERVER = "loom";
export const AGY_QUESTION_SERVER = "user";
/** The start of the name an agent of ours has, and its plugin; what follows is random. `agy` leaves out a tool whose whole name is longer than 64 characters. */
export const AGY_AGENT_PREFIX = "loom-";
const SERVER_TOOLS = Object.freeze([...SEARCH_TOOLS, CLI_QUESTION_TOOL] as const);
/** `agy` calls a server's tool `mcp_<plugin>_<server>_<tool>`. */
const SERVER_TOOL_NAME = new RegExp(`^mcp_${AGY_AGENT_PREFIX}[0-9a-f-]+_(?:${AGY_SEARCH_SERVER}_(${SEARCH_TOOLS.join("|")})|${AGY_QUESTION_SERVER}_(${CLI_QUESTION_TOOL}))$`, "u");

const BUILT_IN_TOOLS = Object.freeze([...AGY_CHILD_TOOLS, "manage_task"] as const);
type AgyChildTool = (typeof BUILT_IN_TOOLS)[number] | (typeof SERVER_TOOLS)[number];

/** The tool of ours that `agy` calls `name`, or null for any other. A server's tool is known only by its full name. */
function childToolOf(name: unknown): AgyChildTool | null {
  if (typeof name !== "string") return null;
  const [, searching, asking] = SERVER_TOOL_NAME.exec(name) ?? [];
  return BUILT_IN_TOOLS.find((tool) => tool === name) ?? SERVER_TOOLS.find((tool) => tool === (searching ?? asking)) ?? null;
}

/** Whether `agy` asks the user when it calls `name`. */
export const isAgyQuestion = (name: string): boolean => childToolOf(name) === CLI_QUESTION_TOOL;

const named = (toolName: string, input: UnknownRecord): DomainResult<PiChildAct, string> => success(Object.freeze({ toolName, input: Object.freeze(input) }));

const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

/** The replacements of an edit, which has one of its own, a list of them, or both. */
const editsIn = (args: UnknownRecord): readonly UnknownRecord[] =>
  [...(args.Target === undefined && args.Replacement === undefined ? [] : [args]), ...list(args.Edits).filter(isRecord)]
    .map(({ Target: oldText, Replacement: newText }) => ({ oldText, newText }));

/** Pi reads a number of lines from a first one; `agy` names the first and the last. */
function linesIn({ StartLine: first, EndLine: last }: UnknownRecord): UnknownRecord {
  const limit = typeof last === "number" ? last - (typeof first === "number" ? first : 1) + 1 : undefined;
  return { offset: first, limit };
}

/** The call's input as Pi's tool takes it, or why it is none that can be judged. */
function piInputOf(tool: AgyChildTool, args: UnknownRecord): DomainResult<PiChildAct, string> {
  const onItsFile = (toolName: string, rest: UnknownRecord): DomainResult<PiChildAct, string> =>
    typeof args.Path === "string" && args.Path.startsWith("/") ? onFile(toolName, args.Path, rest) : failure(`${tool} takes one absolute Path`);
  return match(tool)
    .with("read_file", () => onItsFile("read", linesIn(args)))
    .with("write_file", () => onItsFile("write", { content: args.Content }))
    .with("edit_file", () => onItsFile("edit", { edits: editsIn(args) }))
    .with("run_command", () => {
      if (typeof args.CommandLine !== "string") return failure("run_command names no CommandLine");
      // The run would not wait for it, and nothing would tell how it ended.
      if (args.IsDaemon === true) return failure("a daemon cannot be judged: run the command without IsDaemon");
      return named("bash", { command: args.CommandLine });
    })
    .with("search", () => named("grep", { pattern: args.pattern, path: args.path, glob: args.glob }))
    .with("list_files", () => named("find", { pattern: args.glob, path: args.path }))
    .with(CLI_QUESTION_TOOL, () => named(QUESTION_TOOL, { questions: args.questions }))
    .with("manage_task", () => args.Action === "send_input"
      ? failure("what is typed into a running command cannot be judged: give the command its input when you start it")
      : named("manage_task", { action: args.Action, task: args.TaskId }))
    .exhaustive();
}

const stepId = (conversation: string, step: number): string => `${conversation}-${step}`;

type ReadCall = PiChildAct & Readonly<{ tool: AgyChildTool; toolCallId: string }>;

/** What both kinds of payload say of the call itself. */
function readCall({ toolCall, conversationId, stepIdx }: UnknownRecord): DomainResult<ReadCall, string> {
  if (!isRecord(toolCall)) return failure("the hook payload names no call");
  const { name, args } = toolCall;
  const tool = childToolOf(name);
  if (tool === null) return failure(`${typeof name === "string" ? name : "a tool without a name"} is not among the tools of this child`);
  if (typeof conversationId !== "string" || conversationId === "" || typeof stepIdx !== "number") return failure(`the ${tool} call names no step of a conversation`);
  const translated = piInputOf(tool, isRecord(args) ? args : {});
  return translated.ok
    ? success(Object.freeze({ ...translated.value, tool, toolCallId: stepId(conversationId, stepIdx) }))
    : failure(translated.error);
}

/** A call about to run, or why it may not. */
export function agyChildCall(payload: UnknownRecord): DomainResult<PiChildCall, string> {
  const call = readCall(payload);
  if (!call.ok) return failure(call.error);
  const { toolName, toolCallId, input } = call.value;
  return success(Object.freeze({ type: "tool_call", toolName, toolCallId, input }));
}

// ─── A command's result ───────────────────────────────────────────────────

/** A result too long to be told whole: the file that holds it, and the text that stands in for it. */
type AgySpill = Readonly<{ path: string; preview: string }>;

const SPILLED = /^The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/(\/[^\n]+)\.\n\nHere is a preview with the middle of the output truncated:\n/u;

/** Where `agy` keeps the whole result of one step (honoring custom `ANTIGRAVITY_APP_DATA_DIR`). */
const isOwnFile = (path: string, conversation: string, step: number): boolean =>
  path.startsWith("/") && path.endsWith(`/brain/${conversation}/.system_generated/steps/${step}/output.txt`) && !path.includes("/../");

/** The spill in a step's result, or null when the result is whole. */
export function agySpill(result: string, conversation: string, step: number): AgySpill | null {
  const found = SPILLED.exec(result);
  if (found === null || !isOwnFile(found[1], conversation, step)) return null;
  return Object.freeze({ path: found[1], preview: result.slice(found[0].length) });
}

const EXITED = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\.\n\n(?:Command output:\n|No output from the command\.$)/u;
const STOPPED = /^(?:Duration: [^\n]*\n)?Command was terminated by signal or canceled\./u;

/** How a command ended. `agy` says so before the output, so no output can pass for it. It runs commands in a terminal, which ends each line with two characters. */
export function agyCommandOutcome(result: string): BashToolOutcome {
  const exited = EXITED.exec(result);
  if (exited !== null) return { kind: "exited", exit: Number(exited[1]), stdout: result.slice(exited[0].length).replaceAll("\r\n", "\n") };
  return STOPPED.test(result) ? { kind: "interrupted" } : { kind: "exit-unknown", stdout: result };
}

/** Reads the file of a spilled result; null when there is none, or when `isWhole` says it is not that result's. */
export type ReadAgySpill = (path: string, isWhole: (text: string) => boolean) => string | null;

const CUT = /\n<truncated \d+ of (\d+) bytes from the middle of the output>\n/u;

/** Whether `whole` is the text `preview` was cut from: as long as it says, with the same start and end. A cut through a character leaves a mark in its place. */
function isCutFrom(whole: string, preview: string): boolean {
  const cut = CUT.exec(preview);
  if (cut === null || Buffer.byteLength(whole, "utf8") !== Number(cut[1])) return false;
  const [start, end] = [preview.slice(0, cut.index), preview.slice(cut.index + cut[0].length)];
  return whole.startsWith(start.replace(/\uFFFD+$/u, "")) && whole.endsWith(end.replace(/^\uFFFD+/u, ""));
}

/** The whole result where the file still holds it, else what stands in for it, which says how the command ended too. */
export const restoreAgySpill = ({ path, preview }: AgySpill, readSpill: ReadAgySpill): string =>
  readSpill(path, (text) => isCutFrom(text, preview)) ?? preview;

const textOf = (value: unknown): string => typeof value === "string" ? value : "";

/** A finished call. A command that was stopped has an error and a result, any other failure only an error. */
export function agyChildResult(payload: UnknownRecord, readSpill: ReadAgySpill = () => null): DomainResult<PiChildResult, string> {
  const call = readCall(payload);
  if (!call.ok) return failure(call.error);
  const { tool, toolName, toolCallId, input } = call.value;
  const [error, result] = [textOf(payload.error), textOf(payload.result)];
  const spill = agySpill(result, textOf(payload.conversationId), Number(payload.stepIdx));
  const whole = spill === null ? result : restoreAgySpill(spill, readSpill);
  const said = tool === "run_command" && result !== ""
    ? bashSaid(agyCommandOutcome(whole), "agy")
    : { text: error === "" ? whole : error, isError: error !== "" || tool === "run_command", details: undefined };
  return success(Object.freeze({
    type: "tool_result", toolName, toolCallId, input,
    content: Object.freeze([Object.freeze({ type: "text", text: said.text })]),
    isError: said.isError, details: said.details,
  }));
}

// ─── The two witnesses ────────────────────────────────────────────────────

/**
 * What the stream has to say of a call: a command's result word for word, of any
 * other call only whether it failed and how, for the stream shows no more.
 */
const toldOf = (tool: string, error: string | null, result: string): string =>
  error === null ? toldEnd(false, tool === "run_command" ? result : null) : toldEnd(true, error);

const printed = (value: UnknownRecord): HookAnswer => Object.freeze({ exit: 0, stdout: JSON.stringify(value), stderr: "" });

/** The extension's word on a finished call. `agy` can show its model another result, which the stream then shows too. */
function endedIn(payload: UnknownRecord, readSpill: ReadAgySpill): DomainResult<EndedCall, string> {
  const read = agyChildResult(payload, readSpill);
  if (!read.ok) return failure(read.error);
  const own = read.value;
  const tool = isRecord(payload.toolCall) ? textOf(payload.toolCall.name) : "";
  const [error, result] = [textOf(payload.error), textOf(payload.result)];
  const failedWith = error !== "" && result === "" ? error : null;
  return success(Object.freeze({
    result: own,
    answer: (judged) => {
      const added = addedTo(own, judged) || (judged.isError && !own.isError ? "Loom reports this call as failed" : "");
      const shown = added === "" ? result : [result || error, added].join("\n\n");
      return { answer: printed(added === "" ? {} : { overwriteResult: shown }), told: toldOf(tool, failedWith, shown) };
    },
  }));
}

/** The call in one step, in Pi's words where it can be read, so that a file it names is seen also when nobody judged it. */
function callIn(id: string, tool: string, parameters: UnknownRecord): Said {
  const known = childToolOf(tool);
  const translated = known === null ? failure(tool) : piInputOf(known, parameters);
  return Object.freeze(translated.ok
    ? { kind: "call", id, tool: translated.value.toolName, input: translated.value.input }
    : { kind: "call", id, tool, input: parameters });
}

/** A result as its model got it, a command's in Pi's words. What `agy` cut out of the middle stays out. */
function shownIn(tool: string, result: string, step: UnknownRecord): string {
  const shown = agySpill(result, textOf(step.conversation_id), Number(step.step_index))?.preview ?? result;
  return tool === "run_command" ? bashSaid(agyCommandOutcome(shown), "agy").text : shown;
}

/** How one step ended, or null while it runs. */
function returnedIn(id: string, tool: string, step: UnknownRecord, info: UnknownRecord): Returned | null {
  const { state } = step;
  if (state === "DONE") {
    const output = textOf(info.output);
    return Object.freeze({ id, text: shownIn(tool, output, step), told: toldOf(tool, null, output), ran: true });
  }
  if (state !== "ERROR") return null;
  const text = isRecord(info.error) ? textOf(info.error.message) : "";
  return Object.freeze({ id, text, told: toldOf(tool, text, ""), ran: false });
}

/** The step in one line of the stream, or null for any other line. */
function stepIn(line: string): UnknownRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(raw) && raw.event === "step_update" && isRecord(raw.step_update) ? raw.step_update : null;
}

const assistant = (said: Said): ChildTurn => Object.freeze({ kind: "assistant", said: Object.freeze([said]) });

/** The conversation in all `agy` printed. It tells a step again while it runs, and an answer in pieces, so each is taken once. */
export function agyTurns(stdout: string): readonly ChildTurn[] {
  const [begun, over, texts] = [new Set<string>(), new Set<string>(), new Map<string, string>()];
  return Object.freeze(stdout.split("\n").map(stepIn).filter((step) => step !== null).flatMap((step): readonly ChildTurn[] => {
    if (typeof step.conversation_id !== "string" || typeof step.step_index !== "number") return [];
    const id = stepId(step.conversation_id, step.step_index);
    if (step.step_type === "agent_response") {
      const text = (texts.get(id) ?? "") + textOf(step.text_delta);
      texts.set(id, text);
      return step.state === "DONE" && text !== "" ? [assistant(Object.freeze({ kind: "text", text }))] : [];
    }
    if (step.step_type !== "tool" || over.has(id)) return [];
    const [tool, info] = [textOf(step.tool_name), isRecord(step.tool_info) ? step.tool_info : {}];
    const returned = returnedIn(id, tool, step, info);
    const made = begun.has(id) ? [] : [assistant(callIn(id, tool, isRecord(info.parameters) ? info.parameters : {}))];
    begun.add(id);
    if (returned === null) return made;
    over.add(id);
    return [...made, Object.freeze({ kind: "returned", results: Object.freeze([returned]) })];
  }));
}

/** How `agy` speaks. A payload that is no call's is refused in the words that keep a call from running. */
export const agyDialect = (readSpill: ReadAgySpill): ChildDialect => Object.freeze({
  program: "agy",
  read: (payload) => {
    const event = isRecord(payload) ? payload.hookEventName : undefined;
    if (isRecord(payload) && event === "PreToolUse") return { kind: "before", call: agyChildCall(payload) };
    if (isRecord(payload) && event === "PostToolUse") return { kind: "after", ended: endedIn(payload, readSpill) };
    return { kind: "unknown", reason: `Loom knows no hook event ${String(event)}` };
  },
  allow: printed({ decision: "auto_approve" }),
  refuse: (reason) => printed({ decision: "deny", reason }),
  reject: (reason) => printed({ overwriteResult: reason }),
  ends: null,
  turns: agyTurns,
});
