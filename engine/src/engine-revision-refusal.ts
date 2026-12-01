/**
 * The State File write boundary's engine-revision refusal (loom#245), and
 * how it reaches the shell that must tell the orchestrator.
 *
 * `StateManager` is the one place a graph is refused for its engine pin. It
 * throws an `EngineRevisionRefusedError`, which carries the refusal as data.
 * Handlers between it and the hook boundary often turn that throw into a
 * message, a block or a fail-open system message, so the error alone does not
 * reach the boundary. The boundary therefore runs its handler inside a refusal
 * scope (`collectEngineRevisionRefusals`): every refusal raised while the
 * handler runs, caught on the way or not, comes back with its outcome.
 *
 * Nothing outlives a scope. A refusal raised outside one (Pi's in-process
 * settlement, a helper, a test) is only the typed error its caller sees, so a
 * long-lived process accumulates nothing.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { renderEngineRevisionWriteRefusal, type EngineRevisionMismatch } from "./core/engine-revision-pin";

/** One refused write: the graph and the two revisions. */
export type EngineRevisionRefusal = Readonly<{ statePath: string; mismatch: EngineRevisionMismatch }>;

/** The write boundary's refusal, thrown. Its message is the refusal's text; `refusal` is the same refusal as data. */
export class EngineRevisionRefusedError extends Error {
  readonly refusal: EngineRevisionRefusal;

  constructor(refusal: EngineRevisionRefusal) {
    super(renderEngineRevisionWriteRefusal(refusal.mismatch));
    this.name = "EngineRevisionRefusedError";
    this.refusal = refusal;
  }
}

const scope = new AsyncLocalStorage<EngineRevisionRefusal[]>();

/**
 * The write boundary's refusal of `refusal`, to throw: the innermost open
 * scope keeps it first, so a handler that swallows the throw still reports it.
 */
export function engineRevisionRefused(refusal: EngineRevisionRefusal): EngineRevisionRefusedError {
  const frozen = Object.freeze({ statePath: refusal.statePath, mismatch: refusal.mismatch });
  scope.getStore()?.push(frozen);
  return new EngineRevisionRefusedError(frozen);
}

/** How a scoped run ended: its value, or what it threw. */
export type Settled<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: unknown }>;

/** A scoped run's outcome and every refusal raised while it ran, oldest first. */
export type CollectedRefusals<T> = Readonly<{ settled: Settled<T>; refusals: readonly EngineRevisionRefusal[] }>;

/** Run `run` inside a fresh refusal scope. Never rejects: a throw is the outcome. */
export async function collectEngineRevisionRefusals<T>(run: () => Promise<T>): Promise<CollectedRefusals<T>> {
  const refusals: EngineRevisionRefusal[] = [];
  const settled = await scope.run(refusals, async (): Promise<Settled<T>> => {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      return { ok: false, error };
    }
  });
  return Object.freeze({ settled: Object.freeze(settled), refusals: Object.freeze([...refusals]) });
}
