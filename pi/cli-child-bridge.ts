/**
 * Lets Loom's Pi extension judge the tool calls of a CLI program (imperative
 * shell over `core/cli-child-dialect.ts` and `core/cli-child-record.ts`). ADR-0184.
 *
 * The program runs `pi/cli-child-hook.mjs` before and after each call, and one that
 * asks before it ends runs `pi/cli-child-end-hook.mjs` then (ADR-0216). Both ask this
 * process over a socket in a folder only this user can open. Calls are judged one
 * at a time, as Pi prepares them: some rules read what the call before recorded. An
 * end waits its turn among them, so it is judged over every call before it.
 */

import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { match } from "ts-pattern";
import { STOP_HOOK_BUDGET_MS } from "../engine/src/core/affected-stop-check-types";
import { SILENT_HOOK, type AskedPermission, type ChildDialect, type EndedCall, type EndVerdict, type HookAnswer, type PiChildCall, type PiChildResult } from "../engine/src/core/cli-child-dialect";
import { EMPTY_CHILD_RECORD, isUnjudged, judgedMessages, mayWrite, unexpectedResult, withFault, withJudgement, withResult, type ChildRecord, type PiChildMessage } from "../engine/src/core/cli-child-record";
import type { DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { quoteShellArgument } from "../engine/src/core/shell-quoting";
import { describeCause } from "../engine/src/utils/describe-cause";

/** Who decides about the child: Loom's extension in Pi's own runner (`pi/cli-child-session.ts`), or a test. */
export type ChildJudge = Readonly<{
  /** Why the call may not run, or null when it may. */
  before: (call: PiChildCall) => Promise<string | null>;
  /** The result as a Pi child would have been given it. */
  after: (result: PiChildResult) => Promise<PiChildResult>;
  /** Whether the child may end, over every call it was judged for (`judgedMessages`). */
  mayEnd: (calls: readonly PiChildMessage[]) => Promise<EndVerdict>;
}>;

/** The command a program's hooks run for its calls. Without an answer it refuses. Made only by `childHookCommand`. */
export type CallHookCommand = string & { readonly __brand: "CallHookCommand" };
/** The command a program's hook runs before it ends. Without an answer it lets go. Made only by `childEndCommand`. */
export type EndHookCommand = string & { readonly __brand: "EndHookCommand" };

export type CliChildBridge = Readonly<{
  hookCommand: CallHookCommand;
  endCommand: EndHookCommand;
  record: () => ChildRecord;
  close: () => Promise<void>;
}>;

const programAt = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const HOOK = programAt("./cli-child-hook.mjs");
const END_HOOK = programAt("./cli-child-end-hook.mjs");
/** How long a call may be judged; an edit is linted and type-checked in it. */
const JUDGE_SECONDS = 300;
/** The program's own limit on a hook. It lets a call pass, or breaks off, when that ends, so it is longer. */
export const HOOK_SECONDS = JUDGE_SECONDS + 60;
/** How long an end may be judged: longer than the stop checks take, which stop themselves. */
const END_JUDGE_SECONDS = STOP_HOOK_BUDGET_MS / 1000 + 60;
/** The program's own limit on the hook before its end. */
export const END_HOOK_SECONDS = END_JUDGE_SECONDS + 60;

/** Runs `program` from `/`: where the child writes, bun would run what a configuration file of the child names. */
const fromRoot = (program: string, socketPath: string, waitMs: number): string =>
  `cd / && ${[process.execPath, program, socketPath, String(waitMs)].map(quoteShellArgument).join(" ")}`;

/**
 * A hook that cannot even start ends with 2, which `claude` takes for a refusal;
 * `agy` takes it for no answer, and runs nothing it was not told to.
 */
export const childHookCommand = (socketPath: string, waitMs: number = JUDGE_SECONDS * 1000): CallHookCommand =>
  `${fromRoot(HOOK, socketPath, waitMs)} || exit 2` as CallHookCommand;

/** Ends with 2 only when the hook itself did, and else with 0, also when it cannot even start. */
export const childEndCommand = (socketPath: string, waitMs: number = END_JUDGE_SECONDS * 1000): EndHookCommand =>
  `${fromRoot(END_HOOK, socketPath, waitMs)}; [ $? -ne 2 ] || exit 2` as EndHookCommand;

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Judging = Readonly<{ record: () => ChildRecord; answer: (payload: unknown) => Promise<HookAnswer> }>;

/** Runs each work it is given once the one before is over, whatever that came to. */
function inTurn(): <T>(work: () => Promise<T>) => Promise<T> {
  let turn: Promise<unknown> = Promise.resolve();
  return (work) => {
    const mine = turn.then(work);
    // unread-failure: whoever asked for the work before hears how it failed.
    turn = mine.catch(() => undefined);
    return mine;
  };
}

/** Answers each hook of a call from `judge` and keeps the record of the calls. */
function judging(judge: ChildJudge, dialect: ChildDialect): Judging {
  let record = EMPTY_CHILD_RECORD;

  const before = async (call: DomainResult<PiChildCall, string>): Promise<HookAnswer> => {
    if (!call.ok) return dialect.refuse(call.error);
    if (!isUnjudged(record, call.value)) {
      // A report that cannot be true: the run no longer counts, whatever comes after.
      record = withFault(record, "this call was judged already");
      return dialect.refuse("this call was judged already");
    }
    const refusal = await judge.before(call.value);
    record = withJudgement(record, call.value, refusal);
    return refusal === null ? dialect.allow : dialect.refuse(refusal);
  };

  const permission = (asked: DomainResult<AskedPermission, string>): HookAnswer =>
    asked.ok ? asked.value.answer(mayWrite(record, asked.value.act)) : dialect.refuse(asked.error);

  const after = async (ended: DomainResult<EndedCall, string>): Promise<HookAnswer> => {
    // Asked before the extension hears of it: a result nobody was waiting for must leave no evidence.
    const fault = ended.ok ? unexpectedResult(record, ended.value.result) : ended.error;
    if (!ended.ok || fault !== null) {
      record = withFault(record, fault ?? "a report made no sense");
      return dialect.reject(fault ?? "a report made no sense");
    }
    const judged = await judge.after(ended.value.result);
    const { answer, told } = ended.value.answer(judged);
    record = withResult(record, judged, told);
    return answer;
  };

  const answer = async (payload: unknown): Promise<HookAnswer> => {
    const report = dialect.read(payload);
    return match(report)
      .with({ kind: "before" }, ({ call }) => before(call))
      .with({ kind: "permission" }, ({ asked }) => permission(asked))
      .with({ kind: "after" }, ({ ended }) => after(ended))
      .with({ kind: "unknown" }, ({ reason }) => dialect.refuse(reason))
      .exhaustive();
  };

  return Object.freeze({ record: () => record, answer });
}

/** Lets the program end without a check, and tells the operator why there was none. */
function letGoUnchecked(reason: string): HookAnswer {
  process.stderr.write(`loom(cli child): this child may end unchecked, so its parent alone judges it: ${reason}\n`);
  return SILENT_HOOK;
}

/** Answers the hook before the end from `judge`. A run whose record has a fault counts for nothing, so nothing of it is worth a repair. */
async function answerEnd({ mayEnd }: ChildJudge, { ends }: ChildDialect, record: ChildRecord, payload: unknown): Promise<HookAnswer> {
  if (ends === null || !ends.isEnd(payload)) return letGoUnchecked("its hook asked for no end Loom knows");
  if (record.fault !== null) return letGoUnchecked(record.fault);
  const verdict = await mayEnd(judgedMessages(record));
  return verdict.kind === "hold" ? ends.hold(verdict.message) : SILENT_HOOK;
}

/** Works that may go on after whoever asked for them is gone. */
type Outstanding = Readonly<{
  add: <T>(work: Promise<T>) => Promise<T>;
  /** Waits until each is over, however that came out, or until the time is up. */
  over: (withinMs: number) => Promise<void>;
}>;

function outstandingWorks(): Outstanding {
  const works = new Set<Promise<unknown>>();
  return Object.freeze({
    add: (work) => {
      works.add(work);
      const over = (): void => { works.delete(work); };
      work.then(over, over);
      return work;
    },
    over: async (withinMs) => {
      const waiting = new AbortController();
      try {
        // unread-failure: the wait is broken off only by the lines below, once it is of no use.
        await Promise.race([Promise.allSettled(works), delay(withinMs, undefined, { signal: waiting.signal }).catch(() => undefined)]);
      } finally {
        // A timer that is left would keep this process alive until it runs out.
        waiting.abort();
      }
    },
  });
}

/** `directory` takes the socket. */
export async function openCliChildBridge(judge: ChildJudge, dialect: ChildDialect, directory: string): Promise<CliChildBridge> {
  const { record, answer } = judging(judge, dialect);
  const next = inTurn();
  const call = (request: IncomingMessage): Promise<HookAnswer> => bodyOf(request).then(
    (payload) => next(() => answer(payload)).catch((cause: unknown) => dialect.refuse(`Loom failed to judge this call: ${describeCause(cause)}`)),
    (cause: unknown) => dialect.refuse(`the hook payload cannot be read: ${describeCause(cause)}`),
  );
  const end = (request: IncomingMessage): Promise<HookAnswer> =>
    bodyOf(request).then((payload) => next(() => answerEnd(judge, dialect, record(), payload))).catch((cause: unknown) => letGoUnchecked(describeCause(cause)));

  const ends = outstandingWorks();
  const server = createServer((request, response) => {
    const answered = request.url === "/end" ? ends.add(end(request)) : call(request);
    void answered.then((said) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said)));
  });
  const socketPath = join(directory, "judge");
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(socketPath, resolve); });
  return Object.freeze({
    hookCommand: childHookCommand(socketPath),
    endCommand: childEndCommand(socketPath),
    record,
    // Only a run that was broken off still has a call being judged, and it has no time to wait for it.
    // The check of an end may run the project's tests: they would go on in the worktree without this process.
    close: async () => {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await ends.over(END_JUDGE_SECONDS * 1000);
    },
  });
}
