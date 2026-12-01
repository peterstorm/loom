/**
 * The engine-revision refusals this process raised (loom#245).
 *
 * The State File's write boundary (`StateManager`) is the one place a graph
 * is refused for its engine pin, and it throws. Handlers between it and the
 * hook boundary turn that throw into a message, a block, or a fail-open
 * system message, so the refusal's identity does not survive to the
 * boundary as a value. The write boundary therefore records each refusal
 * here as data, and the CLI's hook boundary takes them once the handler
 * returned and leaves the orchestrator a note for each.
 *
 * Process-scoped shell state with one writer and one reader, kept as an
 * append-and-take record so a process that refuses twice reports twice.
 */

import type { EngineRevisionMismatch } from "./core/engine-revision-pin";

/** One refused write: the graph and the two revisions. */
export type EngineRevisionRefusal = Readonly<{ statePath: string; mismatch: EngineRevisionMismatch }>;

const refused: EngineRevisionRefusal[] = [];

/** Record one refusal, as the write boundary raises it. */
export function recordEngineRevisionRefusal(refusal: EngineRevisionRefusal): void {
  refused.push(Object.freeze(refusal));
}

/** Every refusal recorded since the last take, oldest first; the record is empty afterwards. */
export function takeEngineRevisionRefusals(): readonly EngineRevisionRefusal[] {
  return Object.freeze(refused.splice(0));
}
