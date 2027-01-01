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
import { WORK_ALLOWS, type JudgedWork } from "./cli-backend";
import { addedTo, bashSaid, CLI_QUESTION_TOOL, onFile, QUESTION_TOOL, SILENT_HOOK, toldEnd, type AskedPermission, type ChildDialect, type ChildEnds, type ChildTurn, type EndedCall, type HookAnswer, type PiChildAct, type PiChildCall, type PiChildResult, type Returned, type Said } from "./cli-child-dialect";
import { claudeBashOutcome, claudeToolResult, isClaudeToolFailure, type ClaudeToolPayload } from "./harness-tool-call";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "./plain-record";

/** The tools of a judged `claude` that are its own: each has a tool of Pi that the extension knows. */
export const CLAUDE_CHILD_TOOLS = Object.freeze(["Read", "Grep", "Glob", "Edit", "Write", "Bash"] as const);

/** The server that gives `claude` the tool to ask the user with, which has none without a terminal. */
export const CLAUDE_QUESTION_SERVER = "loom";
/** What `claude` calls that server's tool. */
export const CLAUDE_QUESTION_TOOL = `mcp__${CLAUDE_QUESTION_SERVER}__${CLI_QUESTION_TOOL}` as const;
export type ClaudeChildTool = (typeof CLAUDE_CHILD_TOOLS)[number] | typeof CLAUDE_QUESTION_TOOL;

/** The tools of its own that it is given for its work. */
export function claudeToolsFor(work: JudgedWork): readonly (typeof CLAUDE_CHILD_TOOLS)[number][] {
  const { writes, commands } = WORK_ALLOWS[work];
  return CLAUDE_CHILD_TOOLS.filter((tool) => tool === "Bash" ? commands : writes || (tool !== "Edit" && tool !== "Write"));
}

const isChildTool = (name: string): name is ClaudeChildTool => name === CLAUDE_QUESTION_TOOL || (CLAUDE_CHILD_TOOLS as readonly string[]).includes(name);

const named = (toolName: string, input: UnknownRecord): DomainResult<PiChildAct, string> => success(Object.freeze({ toolName, input: Object.freeze(input) }));

/** The call's input as Pi's tool takes it, or why it is none that can be judged. */
function piInputOf(tool: ClaudeChildTool, input: UnknownRecord): DomainResult<PiChildAct, string> {
  const onItsFile = (toolName: string, rest: UnknownRecord): DomainResult<PiChildAct, string> =>
    typeof input.file_path === "string" && input.file_path !== "" ? onFile(toolName, input.file_path, rest) : failure(`${tool} names no file`);
  return match(tool)
    .with("Read", () => onItsFile("read", { offset: input.offset, limit: input.limit }))
    .with("Write", () => onItsFile("write", { content: input.content }))
    .with("Edit", () => onItsFile("edit", { edits: [{ oldText: input.old_string, newText: input.new_string }] }))
    .with("Grep", () => named("grep", { pattern: input.pattern, path: input.path }))
    .with("Glob", () => named("find", { pattern: input.pattern, path: input.path }))
    .with(CLAUDE_QUESTION_TOOL, () => named(QUESTION_TOOL, { questions: input.questions }))
    .with("Bash", () => {
      if (typeof input.command !== "string") return failure("Bash names no command");
      // Nothing would tell how such a command ended.
      if (input.run_in_background === true) return failure("a command in the background cannot be judged: run it in the foreground");
      return named("bash", { command: input.command });
    })
    .exhaustive();
}

type ReadAct = PiChildAct & Readonly<{ tool: ClaudeChildTool }>;

/** What every payload says of the call. */
function readAct({ tool_name: tool, tool_input: input }: UnknownRecord): DomainResult<ReadAct, string> {
  if (typeof tool !== "string" || !isChildTool(tool)) return failure(`${typeof tool === "string" ? tool : "a tool without a name"} is not among the tools of this child`);
  if (!isRecord(input)) return failure(`the ${tool} call has no input`);
  const act = piInputOf(tool, input);
  return act.ok ? success(Object.freeze({ ...act.value, tool })) : failure(act.error);
}

type ReadCall = ReadAct & Readonly<{ toolCallId: string; payload: ClaudeToolPayload }>;

/** What both kinds of payload say of the call itself. */
function readCall(raw: unknown): DomainResult<ReadCall, string> {
  if (!isRecord(raw)) return failure("the hook payload is no object");
  const act = readAct(raw);
  if (!act.ok) return failure(act.error);
  const { tool } = act.value;
  const { tool_use_id: toolCallId, cwd } = raw;
  if (typeof toolCallId !== "string" || toolCallId === "") return failure(`the ${tool} call has no id`);
  if (typeof cwd !== "string" || cwd === "") return failure(`the ${tool} call names no directory`);
  return success(Object.freeze({ ...act.value, toolCallId, payload: { ...raw, tool_name: tool, cwd } }));
}

/** A call about to run in `root`, or why it may not. Every guard and record reads a relative path against the root, so nothing may run elsewhere. */
export function claudeChildCall(raw: unknown, root: string): DomainResult<PiChildCall, string> {
  const call = readCall(raw);
  if (!call.ok) return failure(call.error);
  const { toolName, toolCallId, input, payload } = call.value;
  if (payload.cwd !== root) return failure(`claude works in ${payload.cwd} and not in ${root}`);
  return success(Object.freeze({ type: "tool_call", toolName, toolCallId, input }));
}

/** `claude` takes exit 2 for a refusal of a call that has not run or of its own end, and for the failure of a call that has. */
const refusingHook = (reason: string): HookAnswer => Object.freeze({ exit: 2, stdout: "", stderr: reason });

/** What the extension made of a result, for the model: Pi rewrites the result itself, `claude` can only be told beside it. */
function claudeResultAnswer(event: "PostToolUse" | "PostToolUseFailure", own: PiChildResult, judged: PiChildResult): HookAnswer {
  const added = addedTo(own, judged);
  if (judged.isError && !own.isError) return refusingHook(added || "Loom reports this call as failed");
  return added === "" ? SILENT_HOOK
    : Object.freeze({ exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: added } }), stderr: "" });
}

/** What a tool gave back, as text: a server's tool gives a list of its parts. */
const textOf = (response: unknown): string => {
  if (typeof response === "string") return response;
  return Array.isArray(response) ? textIn(response) : JSON.stringify(response) ?? "";
};

type CallSaid = ReturnType<typeof bashSaid>;

const commandSaid = (payload: ClaudeToolPayload): CallSaid => {
  const response = payload.tool_response;
  return bashSaid(claudeBashOutcome(claudeToolResult(payload)), "Claude Code", isRecord(response) && typeof response.stderr === "string" ? response.stderr : "");
};

const otherSaid = (payload: ClaudeToolPayload): CallSaid =>
  match(claudeToolResult(payload))
    .with({ kind: "failed" }, ({ error }) => ({ text: error, isError: true, details: undefined }))
    .with({ kind: "succeeded" }, ({ toolResponse }) => ({ text: textOf(toolResponse), isError: isClaudeToolFailure(toolResponse), details: undefined }))
    .exhaustive();

/** Puts back an output Claude Code cut short, which takes reading the file it names. */
type RestoreOutput = (payload: ClaudeToolPayload) => ClaudeToolPayload;

/** A finished call. */
export function claudeChildResult(raw: unknown, restore: RestoreOutput = (payload) => payload): DomainResult<PiChildResult, string> {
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

// ─── The stream ───────────────────────────────────────────────────────────

const records = (value: unknown): readonly UnknownRecord[] => {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  return items.filter(isRecord);
};

function saidIn(part: UnknownRecord): readonly Said[] {
  if (part.type === "text" && typeof part.text === "string") return [Object.freeze({ kind: "text", text: part.text })];
  if (part.type !== "tool_use" || typeof part.id !== "string" || typeof part.name !== "string") return [];
  return [Object.freeze({ kind: "call", id: part.id, tool: part.name, input: isRecord(part.input) ? part.input : {} })];
}

const textIn = (content: unknown): string =>
  typeof content === "string" ? content : records(content).flatMap((part) => typeof part.text === "string" ? [part.text] : []).join("\n");

/** Whether a call ran. A failed one that names an exit code is a command that did; any other that failed changed nothing. */
const hasRun = (isError: boolean, text: string): boolean =>
  !isError || claudeBashOutcome({ kind: "failed", error: text, interrupted: false }).kind !== "exit-unknown";

/** The result in `part`; `response` is the tool's own, which the line carries beside it. */
function returnedIn(part: UnknownRecord, response: unknown): readonly Returned[] {
  if (part.type !== "tool_result" || typeof part.tool_use_id !== "string") return [];
  const [isError, text] = [part.is_error === true, textIn(part.content)];
  return [Object.freeze({ id: part.tool_use_id, text, told: toldEnd(isError, isError ? text : response), ran: hasRun(isError, text) })];
}

/** One line of the stream as a turn, or null for a line that is none (or is no JSON object). */
export function parseClaudeTurn(line: string): ChildTurn | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !isRecord(raw.message)) return null;
  const parts = records(raw.message.content);
  return match(raw.type)
    .returnType<ChildTurn | null>()
    .with("assistant", () => Object.freeze({ kind: "assistant", said: Object.freeze(parts.flatMap(saidIn)) }))
    .with("user", () => Object.freeze({ kind: "returned", results: Object.freeze(parts.flatMap((part) => returnedIn(part, raw.tool_use_result))) }))
    .otherwise(() => null);
}


// ─── The dialect ──────────────────────────────────────────────────────────

/** `claude` reads a decision on a permission only from the output; exit 2 means nothing to it here. */
const permissionAnswer = (granted: boolean): HookAnswer => Object.freeze({
  exit: 0, stderr: "",
  stdout: JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PermissionRequest",
    decision: granted ? { behavior: "allow" } : { behavior: "deny", message: "Loom gives no permission beyond the writes it has allowed" },
  } }),
});

/** `claude` holds back a write below `.claude/`, where Loom's documents are, and asks for it. */
function askedIn(payload: UnknownRecord): DomainResult<AskedPermission, string> {
  const act = readAct(payload);
  return act.ok ? success(Object.freeze({ act: { toolName: act.value.toolName, input: act.value.input }, answer: permissionAnswer })) : failure(act.error);
}

/** A finished call, from either of the two events that end one. The stream repeats what the hook was told, whatever the hook answered. */
function endedIn(event: "PostToolUse" | "PostToolUseFailure", payload: UnknownRecord, restore: RestoreOutput): DomainResult<EndedCall, string> {
  const result = claudeChildResult(payload, restore);
  if (!result.ok) return failure(result.error);
  const own = result.value;
  const told = event === "PostToolUseFailure" ? toldEnd(true, payload.error) : toldEnd(false, payload.tool_response);
  return success(Object.freeze({ result: own, answer: (judged) => ({ answer: claudeResultAnswer(event, own, judged), told }) }));
}

/**
 * `claude` runs its Stop hook at every end of its turn. Exit 2 puts the end off, and the model reads
 * the reason as a user's text in the stream (seen with 2.1.354).
 */
const CLAUDE_ENDS: ChildEnds = Object.freeze({
  isEnd: (payload) => isRecord(payload) && payload.hook_event_name === "Stop",
  hold: refusingHook,
});

/** How `claude` speaks. Its calls are to run in `root`; `restore` puts back a long output. */
export const claudeDialect = (root: string, restore: RestoreOutput): ChildDialect => Object.freeze({
  program: "claude",
  read: (payload) => {
    const event = isRecord(payload) ? payload.hook_event_name : undefined;
    if (event === "PreToolUse") return { kind: "before", call: claudeChildCall(payload, root) };
    if (isRecord(payload) && event === "PermissionRequest") return { kind: "permission", asked: askedIn(payload) };
    if (isRecord(payload) && (event === "PostToolUse" || event === "PostToolUseFailure")) return { kind: "after", ended: endedIn(event, payload, restore) };
    return { kind: "unknown", reason: `Loom knows no hook event ${String(event)}` };
  },
  allow: SILENT_HOOK,
  refuse: refusingHook,
  reject: refusingHook,
  ends: CLAUDE_ENDS,
  turns: (stdout) => stdout.split("\n").map(parseClaudeTurn).filter((turn) => turn !== null),
});
