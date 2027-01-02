/**
 * The port through which Pi's `subagent` launcher reaches the CLI backends.
 *
 * The launcher asks on the shared event bus and Loom answers with the port
 * itself, in the same call. Everything about these backends (who may use them,
 * whether they are signed in, how they are run) stays on this side, so the
 * launcher holds no second copy that could drift. Without Loom in the session
 * nobody answers, and the launcher passes the backends over.
 */

import { CLI_BACKENDS, isCliBackend, type CliBackend } from "../engine/src/core/cli-backend";
import { cliMachineObstacle } from "../engine/src/core/cli-machine";
import { cliRequestOf, usualCliWork, type CliPlace, type CliTask } from "../engine/src/core/cli-worker-request";
import { isRecord } from "../engine/src/core/plain-record";
import type { CliWorkerResult } from "../engine/src/core/worker-result";
import { isCliSignedIn } from "../engine/src/utils/cli-login";
import { observeCliMachine } from "../engine/src/utils/cli-machine";
import { runCliWorker, type CliWorkerRequest } from "./cli-worker";
import type { PiSubagentLaunchEventBus } from "./emission-launch-bridge";

export const LOOM_CLI_WORKER_CHANNEL = "loom:cli-worker:v1";

export type CliWorkerPort = Readonly<{
  /** Whether the backend is installed and signed in. */
  signedIn: (provider: string) => boolean;
  /** Why the backend cannot do this task there, or null when it can. A launcher that names no place gets the answer that holds for every one. */
  refusal: (task: CliTask, place?: CliPlace) => string | null;
  /** Why the backend can never do what this Agent is there for, or null when it can, with the best place for it. */
  usualRefusal: (agent: Omit<CliTask, "task">, backend: CliBackend) => string | null;
  /** Always resolves; a failure is a result. */
  run: (request: CliWorkerRequest) => Promise<CliWorkerResult>;
}>;

/** Why the backend at `place` cannot do `task` on this machine now, or null when it can. Said before the route is chosen: a run that writes and finds out has spent its permission. */
export function cliTaskRefusal(task: CliTask, place: CliPlace | null): string | null {
  const request = cliRequestOf(task, place);
  if (request.kind === "refused") return request.reason;
  const work = request.kind === "judged" ? request.work : "answer";
  const machine = observeCliMachine(process.env);
  const obstacles = (place === null ? CLI_BACKENDS : [place.backend]).map((backend) => cliMachineObstacle(work, backend, machine));
  return obstacles.includes(null) ? null : obstacles.join("; ");
}

/** Why `backend` cannot do what `agent` is there for on this machine now, or null when it can. */
export function usualCliTaskRefusal(agent: Omit<CliTask, "task">, backend: CliBackend): string | null {
  const usual = usualCliWork(agent, backend);
  if (usual.kind === "refused") return usual.reason;
  return cliMachineObstacle(usual.work, backend, observeCliMachine(process.env));
}

const PORT: CliWorkerPort = Object.freeze({
  signedIn: (provider) => isCliBackend(provider) && isCliSignedIn(provider, process.env),
  refusal: (task, place) => cliTaskRefusal(task, place ?? null),
  usualRefusal: usualCliTaskRefusal,
  run: (request) => runCliWorker(request),
});

const isConnect = (value: unknown): value is Readonly<{ respond: (port: CliWorkerPort) => void }> =>
  isRecord(value) && value.kind === "connect" && typeof value.respond === "function";

/** Answer every launcher that connects. Without an event bus there is no launcher to answer. */
export function registerCliWorkerPort(events: PiSubagentLaunchEventBus | undefined): void {
  events?.on(LOOM_CLI_WORKER_CHANNEL, (raw) => {
    if (isConnect(raw)) raw.respond(PORT);
  });
}
