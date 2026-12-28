/**
 * An Agent that interviews the user, on `claude` or `agy` (imperative shell).
 * ADR-0198. The run is that of any Agent that writes its phase's document
 * (`pi/cli-worker.ts`); what it asks goes to the same relay as the questions of a
 * Pi child, so the user sees the same dialogs.
 */

import { randomUUID } from "node:crypto";
import type { CliWorkerResult } from "../engine/src/core/worker-result";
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

export const runCliInterview = (request: Omit<CliWorkerRequest, "dialogs">, relay: DialogRelay): Promise<CliWorkerResult> =>
  runCliWorker({ ...request, dialogs: (signal) => dialogsOver(relay, signal) });
