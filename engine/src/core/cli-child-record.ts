/**
 * What a CLI program that runs as a Pi child did, put together from two witnesses
 * (functional core: no I/O). ADR-0184.
 *
 * The hooks tell which calls the extension judged and how they ended. The stream
 * tells which calls the program made. Neither is enough alone: a program goes on
 * without a hook that fails, and a command of the child could speak to the
 * process the hooks report to, also about a call that is still running. So a run
 * counts only when the two agree, down to what each call came to, and one report
 * nobody was waiting for spoils it for good.
 */

import type { CliBackend, JudgedWork } from "./cli-backend";
import { type ChildTurn, type PiChildAct, type PiChildCall, type PiChildResult, type Returned, type Said } from "./cli-child-dialect";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import type { UnknownRecord } from "./plain-record";

/** How a call ended: what the extension made of it, and what the stream has to say of it. */
type Ended = Readonly<{ result: PiChildResult; told: string }>;

/** One judged call. `ended` is null until the call has ended, and stays null for one the program itself refused. */
type JudgedCall =
  | Readonly<{ kind: "refused"; call: PiChildCall; reason: string }>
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
  withCall(record, refusal === null ? { kind: "allowed", call, ended: null } : { kind: "refused", call, reason: refusal });

/** Why a result is not one of a call that was allowed and is still running, or null when it is. */
export function unexpectedResult(record: ChildRecord, { toolCallId, toolName, input }: PiChildResult): string | null {
  const judged = record.calls.get(toolCallId);
  if (judged?.kind !== "allowed") return `no ${toolName} call with this id was allowed`;
  if (judged.ended !== null) return `this ${toolName} call has ended already`;
  // One translation made both inputs, so equal ones are written alike.
  return judged.call.toolName === toolName && JSON.stringify(judged.call.input) === JSON.stringify(input) ? null : `this is not the ${judged.call.toolName} call that was allowed`;
}

/**
 * Whether the program may write past a rule of its own: only what Loom allowed and
 * what has not ended yet. No other call is given more than the program gives it by itself.
 */
export const mayWrite = ({ calls }: ChildRecord, { toolName, input }: PiChildAct): boolean =>
  (toolName === "edit" || toolName === "write") && [...calls.values()].some((judged) =>
    judged.kind === "allowed" && judged.ended === null && judged.call.toolName === toolName && JSON.stringify(judged.call.input) === JSON.stringify(input));

/** `record` with how an allowed call ended; `unexpectedResult` has the say on which results may come here. */
export function withResult(record: ChildRecord, result: PiChildResult, told: string): ChildRecord {
  const judged = record.calls.get(result.toolCallId);
  return judged?.kind === "allowed" ? withCall(record, { ...judged, ended: Object.freeze({ result, told }) }) : record;
}

// ─── The messages ─────────────────────────────────────────────────────────

type MessagePart = Readonly<{ type: "text"; text: string }> | Readonly<{ type: "toolCall"; id: string; name: string; arguments: UnknownRecord }>;

/** A message in the shape a Pi child hands its parent. */
export type PiChildMessage =
  | Readonly<{ role: "assistant"; content: readonly MessagePart[] }>
  | Readonly<{ role: "toolResult"; toolCallId: string; toolName: string; content: PiChildResult["content"]; isError: boolean }>;

const callPart = ({ toolName, toolCallId, input }: PiChildCall): MessagePart =>
  Object.freeze({ type: "toolCall", id: toolCallId, name: toolName, arguments: input });

const saidBy = (content: readonly MessagePart[]): PiChildMessage => Object.freeze({ role: "assistant", content: Object.freeze(content) });

const resultMessage = ({ toolCallId, toolName }: Pick<PiChildCall, "toolCallId" | "toolName">, content: PiChildResult["content"], isError: boolean): PiChildMessage =>
  Object.freeze({ role: "toolResult", toolCallId, toolName, content, isError });

/** A call nobody judged. It is kept under its own name, so that a file it names is still seen; Pi's Bash always has a command. */
const unjudgedPart = ({ id, tool, input }: Extract<Said, { kind: "call" }>): MessagePart =>
  Object.freeze({ type: "toolCall", id, name: tool, arguments: tool === "Bash" && typeof input.command !== "string" ? { ...input, command: "" } : input });

const asText = (text: string): PiChildResult["content"] => Object.freeze([Object.freeze({ type: "text", text })]);

/** How a judged call ended, as far as the hooks tell. */
const resultKnown = (judged: JudgedCall): readonly PiChildMessage[] => {
  if (judged.kind === "refused") return [resultMessage(judged.call, asText(judged.reason), true)];
  return judged.ended === null ? [] : [resultMessage(judged.call, judged.ended.result.content, judged.ended.result.isError)];
};

/**
 * What the end of a run is judged over before the program has ended: every judged
 * call, in the messages `childMessages` gives the parent of it. A refused one is among
 * them, as in a Pi child's own session, or the two would judge different files.
 * Only a call that never came to Loom is missing: the stream alone tells of it.
 */
export const judgedMessages = ({ calls }: ChildRecord): readonly PiChildMessage[] =>
  Object.freeze([...calls.values()].flatMap((judged) => [saidBy([callPart(judged.call)]), ...resultKnown(judged)]));

/**
 * The result settlement reads for one call. An implementer's output proves a test
 * run, so it is the hook's, which holds a long one whole. An Agent that reads proves
 * what its model was shown, and only the stream has that: the hook of `claude`
 * holds far more of a long output than the model got.
 */
function resultOf({ program, work }: JudgedRun, judged: JudgedCall | undefined, tool: string, { id, text, told, ran }: Returned): DomainResult<PiChildMessage, string> {
  if (judged?.kind === "allowed" && judged.ended !== null) {
    if (told !== judged.ended.told) return failure(`what a ${tool} call came to was reported to Loom otherwise than ${program} says`);
    const { content, isError } = judged.ended.result;
    return success(resultMessage(judged.call, work === "read" ? asText(text) : content, isError));
  }
  if (ran) {
    if (judged === undefined) return failure(`a ${tool} call ran that Loom did not judge`);
    return failure(judged.kind === "refused" ? `a ${tool} call ran that Loom had refused` : `how a ${tool} call ended was not reported to Loom`);
  }
  return success(resultMessage(judged?.call ?? { toolCallId: id, toolName: tool }, asText(text), true));
}

/** Which program ran, and for what. */
export type JudgedRun = Readonly<{ program: CliBackend; work: JudgedWork }>;

/** A finished run as Pi messages, or why the two witnesses do not agree on it. */
export function childMessages(run: JudgedRun, turns: readonly ChildTurn[], { calls, fault }: ChildRecord): DomainResult<readonly PiChildMessage[], string> {
  const { program } = run;
  if (fault !== null) return failure(fault);
  const messages: PiChildMessage[] = [];
  const made = new Map<string, string>();
  const returnedIds = new Set<string>();
  for (const turn of turns) {
    if (turn.kind === "assistant") {
      const content = turn.said.map((part): MessagePart => {
        if (part.kind === "text") return Object.freeze({ type: "text", text: part.text });
        made.set(part.id, part.tool);
        const judged = calls.get(part.id);
        return judged === undefined ? unjudgedPart(part) : callPart(judged.call);
      });
      if (content.length > 0) messages.push(saidBy(content));
      continue;
    }
    for (const returned of turn.results) {
      const result = resultOf(run, calls.get(returned.id), made.get(returned.id) ?? "unnamed", returned);
      if (!result.ok) return failure(result.error);
      messages.push(result.value);
      returnedIds.add(returned.id);
    }
  }
  const judged = [...calls.values()];
  const unmade = judged.find(({ call }) => !made.has(call.toolCallId));
  if (unmade !== undefined) return failure(`a ${unmade.call.toolName} call was reported to Loom that ${program} never made`);
  // One that nobody judged did not run: a program can say a call, lose its connection and ask the model again.
  const unended = judged.find(({ kind, call }) => kind === "allowed" && !returnedIds.has(call.toolCallId));
  return unended === undefined
    ? success(Object.freeze(messages))
    : failure(`${program} ended before a ${unended.call.toolName} call did, so nothing tells what that did`);
}
