/**
 * Where the questions of a CLI program reach the user (imperative shell). ADR-0198.
 *
 * The program gets a server of ours with one tool (`pi/question-server.mjs`),
 * which passes each call over a socket in the run's own folder. The desk at the
 * other end belongs to the Pi session that started the run, and opens that
 * session's dialogs. It also counts how long the program waited for the user,
 * since no limit on a run may count that time.
 */

import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { quoteShellArgument } from "../engine/src/core/shell-quoting";
import { describeCause } from "../engine/src/utils/describe-cause";
import { answerText, askUser, parseUserQuestions, QUESTION_TOOL_DESCRIPTION, UserQuestionsSchema, type QuestionDialogs } from "./user-questions";

const SERVER = fileURLToPath(new URL("./question-server.mjs", import.meta.url));
const socketIn = (directory: string): string => join(directory, "ask");

/** How long a program is told to wait for one answer: a week, since it needs some limit and the user has none. */
export const USER_MAY_TAKE_SECONDS = 7 * 24 * 3_600;

/** How often the server says that it still waits: a program may give up on a tool that is silent for long. */
const PROGRESS_MS = 20_000;

/** What the program reads as the tool's result. */
type DeskReply = Readonly<{ text: string; isError: boolean }>;

/** The dialogs of the session, which close when `signal` says so. */
export type DialogsUntil = (signal: AbortSignal) => QuestionDialogs;

export type QuestionDesk = Readonly<{
  /** How long the program has waited for the user so far, in milliseconds. */
  waitedMs: () => number;
  /** Closes the desk, and an open dialog with it. */
  close: () => Promise<void>;
}>;

/** Counts the time during which at least one question is open. */
function waitingClock(): Readonly<{ begin: () => void; end: () => void; elapsed: () => number }> {
  let [open, since, before] = [0, 0, 0];
  const elapsed = (): number => before + (open === 0 ? 0 : performance.now() - since);
  return Object.freeze({
    begin: () => { if (open === 0) since = performance.now(); open += 1; },
    end: () => { before = elapsed(); since = performance.now(); open -= 1; },
    elapsed,
  });
}

async function questionsIn(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function replyTo(raw: unknown, dialogs: QuestionDialogs): Promise<DeskReply> {
  const questions = parseUserQuestions(raw);
  const answers = questions.ok ? await askUser(questions.value, dialogs) : questions;
  return answers.ok ? { text: answerText(answers.value), isError: false } : { text: answers.error, isError: true };
}

/** Opens the desk for the run whose own folder is `directory`, until `signal`. It asks one call at a time: there is one user. */
export async function openQuestionDesk(directory: string, dialogsUntil: DialogsUntil, signal?: AbortSignal): Promise<QuestionDesk> {
  const clock = waitingClock();
  let turn: Promise<unknown> = Promise.resolve();
  const server = createServer((request, response) => {
    // When the program gives up on its call or ends, and when the desk closes: then nobody would read the answer.
    const gone = new AbortController();
    response.once("close", () => gone.abort());
    const until = signal === undefined ? gone.signal : AbortSignal.any([gone.signal, signal]);
    const answer = async (): Promise<DeskReply> => {
      const raw = await questionsIn(request);
      until.throwIfAborted();
      return replyTo(raw, dialogsUntil(until));
    };
    clock.begin();
    turn = turn.then(answer)
      .catch((cause: unknown): DeskReply => ({ text: `The user could not be asked: ${describeCause(cause)}`, isError: true }))
      .then((reply) => { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply)); })
      .finally(clock.end);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(socketIn(directory), resolve); });
  return Object.freeze({
    waitedMs: clock.elapsed,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  });
}

/** How a program starts a server of ours. */
export type ServerCommand = Readonly<{ command: string; args: readonly string[] }>;

/**
 * The server through which a program in the run of `directory` asks at that desk,
 * with one tool called `toolName`. Not started where the program works: bun would
 * run what a configuration file there names.
 */
export function questionServer(directory: string, toolName: string, progressMs = PROGRESS_MS): ServerCommand {
  const toolFile = join(directory, "question-tool.json");
  writeFileSync(toolFile, JSON.stringify({ name: toolName, description: QUESTION_TOOL_DESCRIPTION, inputSchema: UserQuestionsSchema }));
  return Object.freeze({ command: "sh", args: Object.freeze(["-c", `cd / && exec ${[process.execPath, SERVER, socketIn(directory), toolFile, String(progressMs)].map(quoteShellArgument).join(" ")}`]) });
}
