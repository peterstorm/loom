/**
 * Lets Loom's Pi extension judge the tool calls of a CLI program (imperative
 * shell over `core/cli-child-dialect.ts` and `core/cli-child-record.ts`). ADR-0184.
 *
 * The program runs `pi/cli-child-hook.mjs` before and after each call. That asks this
 * process over a socket in a folder only this user can open. Calls are judged one
 * at a time, as Pi prepares them: some rules read what the call before recorded.
 */

import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { match } from "ts-pattern";
import type { AskedPermission, ChildDialect, EndedCall, HookAnswer, PiChildCall, PiChildResult } from "../engine/src/core/cli-child-dialect";
import { EMPTY_CHILD_RECORD, isUnjudged, mayWrite, unexpectedResult, withFault, withJudgement, withResult, type ChildRecord } from "../engine/src/core/cli-child-record";
import type { DomainResult } from "../engine/src/core/orchestration-contract/identity";
import { quoteShellArgument } from "../engine/src/core/shell-quoting";
import { describeCause } from "../engine/src/utils/describe-cause";

/** Who decides about the calls: Loom's extension in Pi's own runner (`pi/cli-child-session.ts`), or a test. */
export type ChildJudge = Readonly<{
  /** Why the call may not run, or null when it may. */
  before: (call: PiChildCall) => Promise<string | null>;
  /** The result as a Pi child would have been given it. */
  after: (result: PiChildResult) => Promise<PiChildResult>;
}>;

export type CliChildBridge = Readonly<{
  /** The command each hook of the program runs. */
  hookCommand: string;
  record: () => ChildRecord;
  close: () => Promise<void>;
}>;

const HOOK = fileURLToPath(new URL("./cli-child-hook.mjs", import.meta.url));
/** How long a call may be judged; an edit is linted and type-checked in it. */
const JUDGE_SECONDS = 300;
/** The program's own limit on a hook. It lets a call pass, or breaks off, when that ends, so it is longer. */
export const HOOK_SECONDS = JUDGE_SECONDS + 60;

/**
 * Not started where the child writes: there bun would run what a configuration
 * file of the child names inside this program. A hook that cannot even start ends
 * with 2, which `claude` takes for a refusal; `agy` takes it for no answer, and
 * runs nothing it was not told to.
 */
export const childHookCommand = (socketPath: string, waitMs: number = JUDGE_SECONDS * 1000): string =>
  `cd / && ${[process.execPath, HOOK, socketPath, String(waitMs)].map(quoteShellArgument).join(" ")} || exit 2`;

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

type Judging = Readonly<{ record: () => ChildRecord; answer: (payload: unknown) => Promise<HookAnswer> }>;

/** Answers each hook from `judge`, one at a time, and keeps the record of the calls. */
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

  const answerOne = async (payload: unknown): Promise<HookAnswer> => {
    const report = dialect.read(payload);
    return match(report)
      .with({ kind: "before" }, ({ call }) => before(call))
      .with({ kind: "permission" }, ({ asked }) => permission(asked))
      .with({ kind: "after" }, ({ ended }) => after(ended))
      .with({ kind: "unknown" }, ({ reason }) => dialect.refuse(reason))
      .exhaustive();
  };

  let turn: Promise<unknown> = Promise.resolve();
  const answer = (payload: unknown): Promise<HookAnswer> => {
    const mine = turn.then(() => answerOne(payload)).catch((cause: unknown) => dialect.refuse(`Loom failed to judge this call: ${describeCause(cause)}`));
    turn = mine;
    return mine;
  };
  return Object.freeze({ record: () => record, answer });
}

/** `directory` takes the socket. */
export async function openCliChildBridge(judge: ChildJudge, dialect: ChildDialect, directory: string): Promise<CliChildBridge> {
  const { record, answer } = judging(judge, dialect);
  const server = createServer((request, response) => {
    void bodyOf(request).then(answer, (cause: unknown) => dialect.refuse(`the hook payload cannot be read: ${describeCause(cause)}`))
      .then((said) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said)));
  });
  const socketPath = join(directory, "judge");
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(socketPath, resolve); });
  return Object.freeze({
    hookCommand: childHookCommand(socketPath),
    record,
    // Only a run that was broken off still has a call being judged, and it has no time to wait for it.
    close: async () => {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  });
}
