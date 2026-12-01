/**
 * The hook boundary's half of loom#245: every engine-revision refusal a hook
 * raised becomes a note for the orchestrating model.
 *
 * The CLI runs each handler inside a refusal scope
 * (`collectEngineRevisionRefusals`) and, on a harness hook route, hands this
 * module what the scope collected, whether the handler returned or threw.
 * The refusals become `EngineRevisionRefusalNote`s on the stop-check note
 * channel, one note per Agent (or the orchestrator), the latest winning, so
 * the orchestrator's next Task/Agent result names both revisions and the
 * recovery. A helper's refusal needs none: its caller reads the refusal on
 * the helper's own stderr.
 *
 * Total: a note that cannot be kept is returned as a fault for stderr, and so
 * is any fault while keeping one, so the CLI's exit code is never at stake.
 */

import type { EngineRevision, EngineStore } from "./core/engine-store";
import { materializedEngineRoot } from "./core/engine-store";
import type { EngineRevisionRefusalNote, PinnedEngineObservation } from "./core/engine-revision-refusal-note";
import type { DomainResult } from "./core/orchestration-contract";
import type { EngineRevisionRefusal } from "./engine-revision-refusal";
import { engineStore, isMaterialized } from "./engine-store-observation";
import { publishEngineRevisionRefusalNote } from "./stop-check-note-sidecar";

/** The harness identity a hook's stdin carries, as far as the note needs it. */
type HookIdentity = Readonly<{ sessionId: string; agentId: string | null }>;

function hookIdentity(stdin: string): HookIdentity | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdin) as unknown;
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { session_id: sessionId, agent_id: agentId } = raw as Readonly<Record<string, unknown>>;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  return Object.freeze({ sessionId, agentId: typeof agentId === "string" && agentId !== "" ? agentId : null });
}

/** What the store holds of the pinned engine, observed now. */
export function observePinnedEngine(store: DomainResult<EngineStore, string>, pinned: EngineRevision): PinnedEngineObservation {
  if (!store.ok) return Object.freeze({ kind: "unknown", reason: store.error });
  if (store.value.kind === "off") return Object.freeze({ kind: "store-off" });
  const root = materializedEngineRoot(store.value.root, pinned);
  return Object.freeze({ kind: isMaterialized(root, pinned) ? "present" : "absent", root });
}

/**
 * Keep a note per refusal for the orchestrator of the hook's session, and
 * return what could not be kept. Notes are keyed by Agent, so of several
 * refusals for one Agent the latest is the one that waits. A stdin with no
 * session id names no orchestrator to tell.
 */
export function publishEngineRevisionRefusalNotes(input: Readonly<{
  hook: string;
  stdin: string;
  refusals: readonly EngineRevisionRefusal[];
  store: DomainResult<EngineStore, string>;
  directory?: string;
}>): readonly string[] {
  if (input.refusals.length === 0) return [];
  const identity = hookIdentity(input.stdin);
  if (identity === null) {
    return [`[loom] ${input.hook} was refused for its engine revision, but its input names no session, so the orchestrator was not told`];
  }
  return input.refusals.flatMap(({ statePath, mismatch }) => {
    const note: EngineRevisionRefusalNote = Object.freeze({
      kind: "engine-revision-refused",
      hook: input.hook,
      agentId: identity.agentId,
      statePath,
      mismatch,
      pinnedEngine: observePinnedEngine(input.store, mismatch.pinned),
    });
    const published = publishEngineRevisionRefusalNote(identity.sessionId, note, input.directory);
    return published.ok ? [] : [`[loom] the engine-revision refusal note for the orchestrator was not kept: ${published.reason}`];
  });
}

/**
 * The CLI's call: note `refusals`, which the hook `hook` raised, against the
 * store this process's environment names. Never throws: a fault while noting
 * (naming the store, publishing) is returned for stderr like a note that
 * could not be kept.
 */
export function noteEngineRevisionRefusals(
  hook: string,
  stdin: string,
  refusals: readonly EngineRevisionRefusal[],
  store: () => DomainResult<EngineStore, string> = engineStore,
): readonly string[] {
  if (refusals.length === 0) return [];
  try {
    return publishEngineRevisionRefusalNotes({ hook, stdin, refusals, store: store() });
  } catch (error) {
    return [`[loom] ${hook} was refused for its engine revision, but the orchestrator could not be told: ${error instanceof Error ? error.message : String(error)}`];
  }
}
