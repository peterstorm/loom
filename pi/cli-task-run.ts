/** What `pi/cli-worker.ts` hands the program that runs a task (types, and one rule over them). */

import { WORK_ALLOWS, type CliStep } from "../engine/src/core/cli-backend";
import type { CliRequest } from "../engine/src/core/cli-worker-request";
import type { CliLimits } from "./cli-process";
import type { DialogsUntil } from "./question-desk";

type RunnableRequest = Exclude<CliRequest, { kind: "refused" }>;
/** A task whose every call Loom's extension judges (`pi/cli-child.ts`). */
type JudgedRequest = Extract<CliRequest, { kind: "judged" }>;

/** A request that may run, with what a backend needs to run it. */
export type CliTaskRun<Request extends RunnableRequest = RunnableRequest> = Readonly<{
  request: Request;
  model: string;
  effort: string;
  systemPrompt: string;
  task: string;
  cwd: string;
  limits: CliLimits;
  signal: AbortSignal | undefined;
  /** How the program can ask the user; undefined when nobody can be asked. */
  dialogs: DialogsUntil | undefined;
  onStep: (step: CliStep) => void;
}>;
export type JudgedTaskRun = CliTaskRun<JudgedRequest>;
/** A task done by reading, of which only the answer comes back. */
export type AnsweringTaskRun = CliTaskRun<Exclude<RunnableRequest, JudgedRequest>>;

/** What an Agent on either program is told of the tool it asks the user with. */
export const QUESTION_NOTE = "it shows your questions to the user and gives you the answers, however long they take. Ask with it alone, since nobody reads your text while you work.";

/** Whether the task holds a permission to write that is good for one run. Its retry is a new task. */
export const isGrantSpent = (request: RunnableRequest): boolean => request.kind === "judged" && WORK_ALLOWS[request.work].writes;
