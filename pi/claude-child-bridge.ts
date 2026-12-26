/**
 * Lets Loom's Pi extension judge the tool calls of a `claude` (imperative shell
 * over `core/claude-child-tools.ts` and `core/claude-child-record.ts`). ADR-0184.
 *
 * `claude` runs `pi/claude-hook.mjs` before and after each call. That asks this
 * process over a socket in a folder only this user can open. Calls are judged one
 * at a time, as Pi prepares them: some rules read what the call before recorded.
 */

import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EMPTY_CHILD_RECORD, isUnjudged, toldEnd, unexpectedResult, withFault, withJudgement, withResult, type ChildRecord } from "../engine/src/core/claude-child-record";
import {
  claudeChildCall,
  claudeChildResult,
  claudeResultAnswer,
  refusingHook,
  SILENT_HOOK,
  type ClaudeHookAnswer,
  type PiChildCall,
  type PiChildResult,
} from "../engine/src/core/claude-child-tools";
import { isRecord } from "../engine/src/core/plain-record";
import { quoteShellArgument } from "../engine/src/core/shell-quoting";
import { restoreSpilledOutput } from "../engine/src/handlers/post-tool-use/record-evidence";
import { describeCause } from "../engine/src/utils/describe-cause";

/** Who decides about the calls: Loom's extension in Pi's own runner (`pi/claude-child-session.ts`), or a test. */
export type ChildJudge = Readonly<{
  /** Why the call may not run, or null when it may. */
  before: (call: PiChildCall) => Promise<string | null>;
  /** The result as a Pi child would have been given it. */
  after: (result: PiChildResult) => Promise<PiChildResult>;
}>;

export type ClaudeChildBridge = Readonly<{
  /** The hooks, as `claude --settings` takes them. */
  settings: UnknownSettings;
  record: () => ChildRecord;
  close: () => Promise<void>;
}>;
type UnknownSettings = Readonly<Record<string, unknown>>;

const HOOK = fileURLToPath(new URL("./claude-hook.mjs", import.meta.url));
/** How long a call may be judged; an edit is linted and type-checked in it. `claude` lets a call pass when its own limit ends, so that is longer. */
const JUDGE_SECONDS = 300;
const CLAUDE_HOOK_SECONDS = JUDGE_SECONDS + 60;

export function claudeHookSettings(socketPath: string, waitMs: number = JUDGE_SECONDS * 1000): UnknownSettings {
  // Not started where the child writes: there bun would run what a configuration file of the child names inside this program. And one that
  // cannot even start ends with a code `claude` does not take for a refusal.
  const command = `cd / && ${[process.execPath, HOOK, socketPath, String(waitMs)].map(quoteShellArgument).join(" ")} || exit 2`;
  const everyCall = Object.freeze([Object.freeze({ hooks: Object.freeze([Object.freeze({ type: "command", command, timeout: CLAUDE_HOOK_SECONDS })]) })]);
  return Object.freeze({ hooks: Object.freeze({ PreToolUse: everyCall, PostToolUse: everyCall, PostToolUseFailure: everyCall }) });
}

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type EndEvent = "PostToolUse" | "PostToolUseFailure";

/** What the hook was told the call came to. */
function toldIn(event: EndEvent, payload: unknown): string {
  const { error, tool_response: response } = isRecord(payload) ? payload : {};
  return event === "PostToolUseFailure" ? toldEnd(true, error) : toldEnd(false, response);
}

type Judging = Readonly<{ record: () => ChildRecord; answer: (payload: unknown) => Promise<ClaudeHookAnswer> }>;

/** Answers each hook from `judge`, one at a time, and keeps the record of the calls, which are to run in `root`. */
function judging(judge: ChildJudge, root: string): Judging {
  let record = EMPTY_CHILD_RECORD;

  /** A report that cannot be true. The run no longer counts, whatever comes after. */
  const fault = (reason: string): ClaudeHookAnswer => {
    record = withFault(record, reason);
    return refusingHook(reason);
  };

  const before = async (payload: unknown): Promise<ClaudeHookAnswer> => {
    const call = claudeChildCall(payload, root);
    if (!call.ok) return refusingHook(call.error);
    if (!isUnjudged(record, call.value)) return fault("this call was judged already");
    const refusal = await judge.before(call.value);
    record = withJudgement(record, call.value, refusal);
    return refusal === null ? SILENT_HOOK : refusingHook(refusal);
  };

  const after = async (event: EndEvent, payload: unknown): Promise<ClaudeHookAnswer> => {
    const result = claudeChildResult(payload, restoreSpilledOutput);
    if (!result.ok) return fault(result.error);
    // Asked before the extension hears of it: a result nobody was waiting for must leave no evidence.
    const unexpected = unexpectedResult(record, result.value);
    if (unexpected !== null) return fault(unexpected);
    const judged = await judge.after(result.value);
    record = withResult(record, judged, toldIn(event, payload));
    return claudeResultAnswer(event, result.value, judged);
  };

  const answerOne = async (payload: unknown): Promise<ClaudeHookAnswer> => {
    const event = isRecord(payload) ? payload.hook_event_name : undefined;
    if (event === "PreToolUse") return before(payload);
    if (event === "PostToolUse" || event === "PostToolUseFailure") return after(event, payload);
    return refusingHook(`Loom knows no hook event ${String(event)}`);
  };

  let turn: Promise<unknown> = Promise.resolve();
  const answer = (payload: unknown): Promise<ClaudeHookAnswer> => {
    const mine = turn.then(() => answerOne(payload)).catch((cause: unknown) => refusingHook(`Loom failed to judge this call: ${describeCause(cause)}`));
    turn = mine;
    return mine;
  };
  return Object.freeze({ record: () => record, answer });
}

/** `directory` takes the socket; the calls are to run in `root`. */
export async function openClaudeChildBridge(judge: ChildJudge, { directory, root }: Readonly<{ directory: string; root: string }>): Promise<ClaudeChildBridge> {
  const { record, answer } = judging(judge, root);
  const server = createServer((request, response) => {
    void bodyOf(request).then(answer, (cause: unknown) => refusingHook(`the hook payload cannot be read: ${describeCause(cause)}`))
      .then((said) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said)));
  });
  const socketPath = join(directory, "judge");
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(socketPath, resolve); });
  return Object.freeze({
    settings: claudeHookSettings(socketPath),
    record,
    // Only a run that was broken off still has a call being judged, and it has no time to wait for it.
    close: async () => {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  });
}
