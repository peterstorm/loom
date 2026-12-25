/**
 * What a `claude` that runs as a Pi child did, put together from two witnesses
 * (functional core: no I/O). ADR-0184.
 *
 * The hooks tell which calls the extension judged and how they ended. The stream
 * tells which calls `claude` made. Neither is enough alone: `claude` goes on
 * without a hook that fails, and a command of the child could speak to the
 * process the hooks report to, also about a call that is still running. So a run
 * counts only when the two agree, down to what each call came to, and one report
 * nobody was waiting for spoils it for good.
 */

import { match } from "ts-pattern";
import type { PiChildCall, PiChildResult } from "./claude-child-tools";
import { claudeBashOutcome } from "./harness-tool-call";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord, type UnknownRecord } from "./plain-record";

/**
 * What `claude` says a call came to, as one value to compare: it says so twice,
 * to the hook and in the stream, and word for word the same (2.1.354, each tool).
 */
export const toldEnd = (failed: boolean, said: unknown): string => JSON.stringify([failed, said]);

/** How a call ended: what the extension made of it, and what the hook was told. */
type Ended = Readonly<{ result: PiChildResult; told: string }>;

/** One judged call. `ended` is null until the call has ended, and stays null for one `claude` itself refused. */
type JudgedCall =
  | Readonly<{ kind: "refused"; call: PiChildCall }>
  | Readonly<{ kind: "allowed"; call: PiChildCall; ended: Ended | null }>;

/** `fault` is the first report that cannot be true; from then on the run counts for nothing. */
export type ChildRecord = Readonly<{ calls: ReadonlyMap<string, JudgedCall>; fault: string | null }>;
export const EMPTY_CHILD_RECORD: ChildRecord = Object.freeze({ calls: new Map(), fault: null });

export const withFault = (record: ChildRecord, fault: string): ChildRecord => Object.freeze({ ...record, fault: record.fault ?? fault });

const withCall = (record: ChildRecord, judged: JudgedCall): ChildRecord =>
  Object.freeze({ ...record, calls: new Map(record.calls).set(judged.call.toolCallId, Object.freeze(judged)) });

/** Whether a call may be judged: each one is, once. */
export const isUnjudged = ({ calls }: ChildRecord, call: PiChildCall): boolean => !calls.has(call.toolCallId);

export const withJudgement = (record: ChildRecord, call: PiChildCall, refusal: string | null): ChildRecord =>
  withCall(record, refusal === null ? { kind: "allowed", call, ended: null } : { kind: "refused", call });

/** Why a result is not one of a call that was allowed and is still running, or null when it is. */
export function unexpectedResult(record: ChildRecord, { toolCallId, toolName, input }: PiChildResult): string | null {
  const judged = record.calls.get(toolCallId);
  if (judged?.kind !== "allowed") return `no ${toolName} call with this id was allowed`;
  if (judged.ended !== null) return `this ${toolName} call has ended already`;
  // One translation made both inputs, so equal ones are written alike.
  return judged.call.toolName === toolName && JSON.stringify(judged.call.input) === JSON.stringify(input) ? null : `this is not the ${judged.call.toolName} call that was allowed`;
}

/** `record` with how an allowed call ended; `unexpectedResult` has the say on which results may come here. */
export function withResult(record: ChildRecord, result: PiChildResult, told: string): ChildRecord {
  const judged = record.calls.get(result.toolCallId);
  return judged?.kind === "allowed" ? withCall(record, { ...judged, ended: Object.freeze({ result, told }) }) : record;
}

// ─── The stream ───────────────────────────────────────────────────────────

type Said = Readonly<{ kind: "text"; text: string }> | Readonly<{ kind: "call"; id: string; tool: string; input: UnknownRecord }>;
/** `text` is what the model reads, a long output cut short; `told` is what the hook must have been told. */
type Returned = Readonly<{ id: string; isError: boolean; text: string; told: string }>;

/** What one line of the stream adds to the conversation. */
export type ClaudeTurn =
  | Readonly<{ kind: "assistant"; said: readonly Said[] }>
  | Readonly<{ kind: "returned"; results: readonly Returned[] }>;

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

/** The result in `part`; `response` is the tool's own, which the line carries beside it. */
function returnedIn(part: UnknownRecord, response: unknown): readonly Returned[] {
  if (part.type !== "tool_result" || typeof part.tool_use_id !== "string") return [];
  const [isError, text] = [part.is_error === true, textIn(part.content)];
  return [Object.freeze({ id: part.tool_use_id, isError, text, told: toldEnd(isError, isError ? text : response) })];
}

/** One line of the stream as a turn, or null for a line that is none (or is no JSON object). */
export function parseClaudeTurn(line: string): ClaudeTurn | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !isRecord(raw.message)) return null;
  const parts = records(raw.message.content);
  return match(raw.type)
    .returnType<ClaudeTurn | null>()
    .with("assistant", () => Object.freeze({ kind: "assistant", said: Object.freeze(parts.flatMap(saidIn)) }))
    .with("user", () => Object.freeze({ kind: "returned", results: Object.freeze(parts.flatMap((part) => returnedIn(part, raw.tool_use_result))) }))
    .otherwise(() => null);
}

// ─── The messages ─────────────────────────────────────────────────────────

type MessagePart = Readonly<{ type: "text"; text: string }> | Readonly<{ type: "toolCall"; id: string; name: string; arguments: UnknownRecord }>;

/** A message in the shape a Pi child hands its parent. */
export type PiChildMessage =
  | Readonly<{ role: "assistant"; content: readonly MessagePart[] }>
  | Readonly<{ role: "toolResult"; toolCallId: string; toolName: string; content: PiChildResult["content"]; isError: boolean }>;

const callPart = ({ toolName, toolCallId, input }: PiChildCall): MessagePart =>
  Object.freeze({ type: "toolCall", id: toolCallId, name: toolName, arguments: input });

/** A call nobody judged. It is kept under its own name, so that a file it names is still seen; Pi's Bash always has a command. */
const unjudgedPart = ({ id, tool, input }: Extract<Said, { kind: "call" }>): MessagePart =>
  Object.freeze({ type: "toolCall", id, name: tool, arguments: tool === "Bash" && typeof input.command !== "string" ? { ...input, command: "" } : input });

/** Whether a call ran, going by its result alone. A failed command says how it ended; any other failed tool changed nothing. */
const hasRun = (tool: string, { isError, text }: Returned): boolean =>
  !isError || (tool === "Bash" && claudeBashOutcome({ kind: "failed", error: text, interrupted: false }).kind !== "exit-unknown");

/** The result settlement reads for one call: the hook's when there is one, since the stream does not hold a long output whole. */
function resultOf(judged: JudgedCall | undefined, tool: string, returned: Returned): DomainResult<PiChildMessage, string> {
  const { id, text, told } = returned;
  if (judged?.kind === "allowed" && judged.ended !== null) {
    if (told !== judged.ended.told) return failure(`what a ${tool} call came to was reported to Loom otherwise than claude says`);
    const { toolName, content, isError } = judged.ended.result;
    return success(Object.freeze({ role: "toolResult", toolCallId: id, toolName, content, isError }));
  }
  if (hasRun(tool, returned)) {
    if (judged === undefined) return failure(`a ${tool} call ran that Loom did not judge`);
    return failure(judged.kind === "refused" ? `a ${tool} call ran that Loom had refused` : `how a ${tool} call ended was not reported to Loom`);
  }
  return success(Object.freeze({
    role: "toolResult", toolCallId: id, toolName: judged?.call.toolName ?? tool,
    content: Object.freeze([Object.freeze({ type: "text", text })]), isError: true,
  }));
}

/** The run as Pi messages, or why the two witnesses do not agree on it. */
export function childMessages(turns: readonly ClaudeTurn[], { calls, fault }: ChildRecord): DomainResult<readonly PiChildMessage[], string> {
  if (fault !== null) return failure(fault);
  const messages: PiChildMessage[] = [];
  const made = new Map<string, string>();
  for (const turn of turns) {
    if (turn.kind === "assistant") {
      const content = turn.said.map((part): MessagePart => {
        if (part.kind === "text") return Object.freeze({ type: "text", text: part.text });
        made.set(part.id, part.tool);
        const judged = calls.get(part.id);
        return judged === undefined ? unjudgedPart(part) : callPart(judged.call);
      });
      if (content.length > 0) messages.push(Object.freeze({ role: "assistant", content: Object.freeze(content) }));
      continue;
    }
    for (const returned of turn.results) {
      const result = resultOf(calls.get(returned.id), made.get(returned.id) ?? "unnamed", returned);
      if (!result.ok) return failure(result.error);
      messages.push(result.value);
    }
  }
  const unmade = [...calls.values()].find(({ call }) => !made.has(call.toolCallId));
  return unmade === undefined
    ? success(Object.freeze(messages))
    : failure(`a ${unmade.call.toolName} call was reported to Loom that claude never made`);
}
