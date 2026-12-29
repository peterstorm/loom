/**
 * Runs one subagent task on a CLI backend (imperative shell). The request is
 * judged again here, by the rule the launcher asked before it chose the backend
 * (`core/cli-worker-request.ts`), so no caller can start work that needs a Pi
 * child, or a worktree it does not have. A failure of any kind is a result, never
 * a throw. A backend throws only when it cannot do the task here at all, so
 * another one may, unless the task holds a grant that is good for one run.
 */

import { cliEffort, type CliBackend, type CliStep } from "../engine/src/core/cli-backend";
import { cliRequestOf, type CliTask } from "../engine/src/core/cli-worker-request";
import { abortedCliWorkerResult, cliWorkerResult, type CliWorkerResult } from "../engine/src/core/worker-result";
import { describeCause } from "../engine/src/utils/describe-cause";
import { runAgyTask } from "./agy-task";
import { runClaudeTask } from "./claude-task";
import { CLI_CHILD_LIMITS } from "./cli-child";
import { CLI_LIMITS, type CliLimits } from "./cli-process";
import { isGrantSpent, type CliTaskRun } from "./cli-task-run";
import type { DialogsUntil } from "./question-desk";

export type CliWorkerRequest = CliTask & Readonly<{
  backend: CliBackend;
  model: string;
  thinking: string | undefined;
  systemPrompt: string;
  cwd: string;
  signal: AbortSignal | undefined;
  /** The dialogs of the session that starts the task; without them an Agent that asks the user is refused. */
  dialogs?: DialogsUntil;
  onStep: (step: CliStep) => void;
}>;

const RUNNERS: Readonly<Record<CliBackend, (run: CliTaskRun) => Promise<CliWorkerResult>>> = Object.freeze({
  agy: runAgyTask,
  claude: runClaudeTask,
});

/** `onStep`, which only shows the parent's user what happens, so that its failure never ends the run. */
const advisory = (onStep: (step: CliStep) => void) => (step: CliStep): void => {
  try {
    onStep(step);
  } catch {
    // The answer still counts when a step could not be shown.
  }
};

/** How long a run may take: one whose calls are judged does a Pi child's work, and gets its time. */
export const defaultLimits = (request: CliTaskRun["request"], backend: CliBackend): CliLimits => request.kind === "judged" ? CLI_CHILD_LIMITS[backend] : CLI_LIMITS;

export async function runCliWorker(
  { backend, agent, tools, task, model, thinking, systemPrompt, cwd, signal, dialogs, onStep }: CliWorkerRequest,
  limits?: CliLimits,
): Promise<CliWorkerResult> {
  const failed = (error: string, backendFailed: CliWorkerResult["backendFailed"]): CliWorkerResult =>
    cliWorkerResult({ backend, end: { kind: "failed", outcome: "failed", error }, model, backendFailed });
  const request = cliRequestOf({ agent, tools, task }, { backend, cwd, hasUser: dialogs !== undefined });
  if (request.kind === "refused") return failed(`${backend} cannot run this task: ${request.reason}`, false);
  if (signal?.aborted) return abortedCliWorkerResult(backend, model);
  let ranCommand = false;
  const passOn = advisory(onStep);
  const watch = (step: CliStep): void => {
    ranCommand ||= step.name === "bash";
    passOn(step);
  };
  // As for a Pi child, a judged task goes to no other backend once a command may have changed something, or its write grant is spent.
  const mayStartOver = (): boolean => request.kind !== "judged" || (!ranCommand && !isGrantSpent(request));
  try {
    const result = await RUNNERS[backend]({ request, model, effort: cliEffort(backend, thinking), systemPrompt, task, cwd, limits: limits ?? defaultLimits(request, backend), signal, dialogs, onStep: watch });
    return Object.freeze({ ...result, backendFailed: mayStartOver() ? result.backendFailed : false });
  } catch (cause) {
    // What breaks around the program breaks with every model of it.
    return failed(describeCause(cause), mayStartOver() ? "backend" : false);
  }
}
