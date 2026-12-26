/** What `pi/cli-worker.ts` hands the program that runs a task (types, and one rule over them). */

import { WORK_ALLOWS, type CliStep } from "../engine/src/core/cli-backend";
import type { CliRequest } from "../engine/src/core/cli-worker-request";
import type { CliLimits } from "./cli-process";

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
  onStep: (step: CliStep) => void;
}>;
export type JudgedTaskRun = CliTaskRun<JudgedRequest>;
/** A task done by reading, of which only the answer comes back. */
export type AnsweringTaskRun = CliTaskRun<Exclude<RunnableRequest, JudgedRequest>>;

/** Whether the task holds a permission to write that is good for one run. Its retry is a new task. */
export const isGrantSpent = (request: RunnableRequest): boolean => request.kind === "judged" && WORK_ALLOWS[request.work].writes;
