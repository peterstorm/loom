/**
 * The tool calls of a `claude` that runs as a Pi child, in the words of Pi's
 * extension events (functional core: no I/O). ADR-0184: Loom's Pi extension
 * judges such a child, so its handlers get what a Pi child would send them.
 *
 * `claudeChildCall` reads a PreToolUse payload and refuses what the extension
 * could not judge or settlement could not read. `claudeChildResult` reads the
 * payload of the finished call. What a call came to is read by Claude Code's own
 * adapter (`claudeBashOutcome`) and only spelled here as Pi spells it.
 */

import { match } from "ts-pattern";
import { claudeBashOutcome, claudeToolResult, isClaudeToolFailure, type ClaudeToolPayload } from "./harness-tool-call";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "./plain-record";
import type { BashToolOutcome } from "../machine/harness-tool-call-types";

/** The tools an implementing `claude` gets: each has a tool of Pi that the extension knows. */
export const CLAUDE_CHILD_TOOLS = Object.freeze(["Read", "Grep", "Glob", "Edit", "Write", "Bash"] as const);
export type ClaudeChildTool = (typeof CLAUDE_CHILD_TOOLS)[number];

const isChildTool = (name: string): name is ClaudeChildTool => (CLAUDE_CHILD_TOOLS as readonly string[]).includes(name);

export type PiChildCall = Readonly<{ type: "tool_call"; toolName: string; toolCallId: string; input: UnknownRecord }>;
export type PiChildResult = Readonly<{
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input: UnknownRecord;
  content: readonly Readonly<{ type: "text"; text: string }>[];
  isError: boolean;
  details: Readonly<{ exitCode: number }> | undefined;
}>;

type NamedInput = Readonly<{ toolName: string; input: UnknownRecord }>;

const named = (toolName: string, input: UnknownRecord): DomainResult<NamedInput, string> => success(Object.freeze({ toolName, input: Object.freeze(input) }));

/** The call's input as Pi's tool takes it, or why it is none that can be judged. */
function piInputOf(tool: ClaudeChildTool, input: UnknownRecord): DomainResult<NamedInput, string> {
  const path = typeof input.file_path === "string" && input.file_path !== "" ? input.file_path : null;
  const onFile = (toolName: string, rest: UnknownRecord): DomainResult<NamedInput, string> =>
    path === null ? failure(`${tool} names no file`) : named(toolName, { path, ...rest });
  return match(tool)
    .with("Read", () => onFile("read", { offset: input.offset, limit: input.limit }))
    .with("Write", () => onFile("write", { content: input.content }))
    .with("Edit", () => onFile("edit", { edits: [{ oldText: input.old_string, newText: input.new_string }] }))
    .with("Grep", () => named("grep", { pattern: input.pattern, path: input.path }))
    .with("Glob", () => named("find", { pattern: input.pattern, path: input.path }))
    .with("Bash", () => {
      if (typeof input.command !== "string") return failure("Bash names no command");
      // Nothing would tell how such a command ended.
      if (input.run_in_background === true) return failure("a command in the background cannot be judged: run it in the foreground");
      return named("bash", { command: input.command });
    })
    .exhaustive();
}

type ReadCall = NamedInput & Readonly<{ tool: ClaudeChildTool; toolCallId: string; payload: ClaudeToolPayload }>;

/** What both kinds of payload say of the call itself. */
function readCall(raw: unknown): DomainResult<ReadCall, string> {
  if (!isRecord(raw)) return failure("the hook payload is no object");
  const { tool_name: tool, tool_use_id: toolCallId, tool_input: input, cwd } = raw;
  if (typeof tool !== "string" || !isChildTool(tool)) return failure(`${typeof tool === "string" ? tool : "a tool without a name"} is not among the tools of this child`);
  if (typeof toolCallId !== "string" || toolCallId === "") return failure(`the ${tool} call has no id`);
  if (typeof cwd !== "string" || cwd === "") return failure(`the ${tool} call names no directory`);
  if (!isRecord(input)) return failure(`the ${tool} call has no input`);
  const translated = piInputOf(tool, input);
  return translated.ok
    ? success(Object.freeze({ ...translated.value, tool, toolCallId, payload: { ...raw, tool_name: tool, cwd } }))
    : failure(translated.error);
}

/** A call about to run in `root`, or why it may not. Every guard and record reads a relative path against the root, so nothing may run elsewhere. */
export function claudeChildCall(raw: unknown, root: string): DomainResult<PiChildCall, string> {
  const call = readCall(raw);
  if (!call.ok) return failure(call.error);
  const { toolName, toolCallId, input, payload } = call.value;
  if (payload.cwd !== root) return failure(`claude works in ${payload.cwd} and not in ${root}`);
  return success(Object.freeze({ type: "tool_call", toolName, toolCallId, input }));
}

type Said = Pick<PiChildResult, "isError" | "details"> & Readonly<{ text: string }>;

const withStatus = (text: string, status: string): string => text === "" ? status : `${text}\n\n${status}`;

/** How a command ended, as Pi's Bash tool says it. Pi reads a result without an error as exit 0, so an unknown exit is an error here. */
const bashSaid = (outcome: BashToolOutcome, errors: string): Said =>
  match(outcome)
    .with({ kind: "exited" }, ({ exit, stdout }) => {
      const text = [stdout, errors].filter((part) => part !== "").join("\n");
      return { text: exit === 0 ? text : withStatus(text, `Command exited with code ${exit}`), isError: exit !== 0, details: { exitCode: exit } };
    })
    .with({ kind: "interrupted" }, () => ({ text: "Command aborted", isError: true, details: undefined }))
    .with({ kind: "exit-unknown" }, ({ stdout }) => ({ text: withStatus(stdout, "Claude Code did not say how this command ended"), isError: true, details: undefined }))
    .exhaustive();

/** What a hook answers `claude`: exit 2 refuses a call that has not run, or reports one that has as failed; the text on stdout is only context. */
export type ClaudeHookAnswer = Readonly<{ exit: 0 | 2; stdout: string; stderr: string }>;
export const SILENT_HOOK: ClaudeHookAnswer = Object.freeze({ exit: 0, stdout: "", stderr: "" });
export const refusingHook = (reason: string): ClaudeHookAnswer => Object.freeze({ exit: 2, stdout: "", stderr: reason });

/** What the extension made of a result, for the model: Pi rewrites the result itself, `claude` can only be told beside it. */
export function claudeResultAnswer(event: "PostToolUse" | "PostToolUseFailure", own: PiChildResult, judged: PiChildResult): ClaudeHookAnswer {
  const known = new Set(own.content.map(({ text }) => text));
  const added = judged.content.flatMap(({ text }) => known.has(text) ? [] : [text]).join("\n\n");
  if (judged.isError && !own.isError) return refusingHook(added || "Loom reports this call as failed");
  return added === "" ? SILENT_HOOK
    : Object.freeze({ exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: added } }), stderr: "" });
}

const textOf = (response: unknown): string => typeof response === "string" ? response : JSON.stringify(response) ?? "";

const commandSaid = (payload: ClaudeToolPayload): Said => {
  const response = payload.tool_response;
  return bashSaid(claudeBashOutcome(claudeToolResult(payload)), isRecord(response) && typeof response.stderr === "string" ? response.stderr : "");
};

const otherSaid = (payload: ClaudeToolPayload): Said =>
  match(claudeToolResult(payload))
    .with({ kind: "failed" }, ({ error }) => ({ text: error, isError: true, details: undefined }))
    .with({ kind: "succeeded" }, ({ toolResponse }) => ({ text: textOf(toolResponse), isError: isClaudeToolFailure(toolResponse), details: undefined }))
    .exhaustive();

/** A finished call. `restore` puts back an output Claude Code cut short, which takes reading the file it names. */
export function claudeChildResult(raw: unknown, restore: (payload: ClaudeToolPayload) => ClaudeToolPayload = (payload) => payload): DomainResult<PiChildResult, string> {
  const call = readCall(raw);
  if (!call.ok) return failure(call.error);
  const { tool, toolName, toolCallId, input } = call.value;
  const whole = restore(call.value.payload);
  const said = tool === "Bash" ? commandSaid(whole) : otherSaid(whole);
  return success(Object.freeze({
    type: "tool_result", toolName, toolCallId, input,
    content: Object.freeze([Object.freeze({ type: "text", text: said.text })]),
    isError: said.isError, details: said.details,
  }));
}
