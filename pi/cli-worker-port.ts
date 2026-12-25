/**
 * The port through which Pi's `subagent` launcher reaches the CLI backends.
 *
 * The launcher asks on the shared event bus and Loom answers with the port
 * itself, in the same call. Everything about these backends (who may use them,
 * whether they are signed in, how they are run) stays on this side, so the
 * launcher holds no second copy that could drift. Without Loom in the session
 * nobody answers, and the launcher passes the backends over.
 */

import { isCliBackend } from "../engine/src/core/cli-backend";
import { cliRequestOf, type CliPlace, type CliTask } from "../engine/src/core/cli-worker-request";
import { isRecord } from "../engine/src/core/plain-record";
import type { CliWorkerResult } from "../engine/src/core/worker-result";
import { isCliSignedIn, programPath } from "../engine/src/utils/cli-login";
import { runCliWorker, type CliWorkerRequest } from "./cli-worker";
import type { PiSubagentLaunchEventBus } from "./emission-launch-bridge";

export const LOOM_CLI_WORKER_CHANNEL = "loom:cli-worker:v1";

export type CliWorkerPort = Readonly<{
  /** Whether the backend is installed and signed in. */
  signedIn: (provider: string) => boolean;
  /** Why the backend cannot do this task there, or null when it can. A launcher that names no place gets the answer that holds for every one. */
  refusal: (task: CliTask, place?: CliPlace) => string | null;
  /** Always resolves; a failure is a result. */
  run: (request: CliWorkerRequest) => Promise<CliWorkerResult>;
}>;

const PORT: CliWorkerPort = Object.freeze({
  signedIn: (provider) => isCliBackend(provider) && isCliSignedIn(provider, process.env),
  refusal: (task, place) => {
    const request = cliRequestOf(task, place ?? null);
    if (request.kind === "refused") return request.reason;
    // Said before the route is chosen: a run that finds out has spent the attempt.
    return request.kind === "implementer" && programPath("bun", process.env) === null ? "judging what claude writes needs bun, and there is none in PATH" : null;
  },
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
