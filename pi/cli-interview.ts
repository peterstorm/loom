/**
 * An Agent that interviews the user, on `claude` or `agy` (imperative shell).
 * ADR-0198. The run is that of any Agent that writes its phase's document
 * (`pi/cli-worker.ts`); what it asks goes to the same relay as the questions of a
 * Pi child, so the user sees the same dialogs.
 */

import { randomUUID } from "node:crypto";
import type { CliWorkerResult } from "../engine/src/core/worker-result";
import { recordBackendOutage } from "../engine/src/utils/backend-observation";
import { describeCause } from "../engine/src/utils/describe-cause";
import { runCliWorker, type CliWorkerRequest } from "./cli-worker";
import type { ExtensionUiRequest, ExtensionUiResponse } from "./interactive-rpc";
import type { QuestionDialogs } from "./user-questions";

/** Shows a child's dialog in the parent's display; null is a request that has no answer. */
export type DialogRelay = (request: ExtensionUiRequest, signal: AbortSignal) => Promise<ExtensionUiResponse | null>;

const dialogsOver = (relay: DialogRelay, signal: AbortSignal): QuestionDialogs => {
  const valueOf = (response: ExtensionUiResponse | null): string | undefined => response !== null && "value" in response ? response.value : undefined;
  return Object.freeze({
    select: async (title, options) => valueOf(await relay({ kind: "select", id: randomUUID(), title, options }, signal)),
    input: async (title, placeholder) => valueOf(await relay({ kind: "input", id: randomUUID(), title, placeholder }, signal)),
  });
};

/**
 * Runs the interview, and records an outage it met in `agentDir`, as the launcher
 * does for its own children: the Agent's next start then goes to another backend.
 */
export async function runCliInterview(request: Omit<CliWorkerRequest, "dialogs">, relay: DialogRelay, agentDir: string): Promise<CliWorkerResult> {
  const result = await runCliWorker({ ...request, dialogs: (signal) => dialogsOver(relay, signal) });
  if (result.outage === null) return result;
  try {
    recordBackendOutage(agentDir, result.backend, result.outage);
  } catch (cause) {
    // The interview counts all the same; the next start may only meet the outage again.
    process.stderr.write(`loom(pi): the outage of ${result.backend} could not be recorded: ${describeCause(cause)}\n`);
  }
  return result;
}
