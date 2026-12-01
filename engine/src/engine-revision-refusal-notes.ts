/**
 * The hook boundary's half of loom#245: every engine-revision refusal a hook
 * raised becomes a note for the orchestrating model.
 *
 * The CLI calls this once its handler returned (or crashed) on a harness hook
 * route. Each refusal the State File's write boundary recorded in this
 * process becomes one `EngineRevisionRefusalNote` on the stop-check note
 * channel, keyed by the hook's Agent (or the orchestrator), so the
 * orchestrator's next Task/Agent result names both revisions and the
 * recovery. A helper's refusal needs none: its caller reads the refusal on
 * the helper's own stderr.
 *
 * Total: a note that cannot be kept is returned as a fault for stderr.
 */

import { materializedEngineRoot, type EngineRevision, type EngineStore } from "./core/engine-store";
import type { EngineRevisionRefusalNote, PinnedEngineObservation } from "./core/engine-revision-refusal-note";
import type { DomainResult } from "./core/orchestration-contract";
import { engineStore, isMaterialized } from "./engine-launch";
import { takeEngineRevisionRefusals, type EngineRevisionRefusal } from "./engine-revision-refusal-record";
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
 * Keep one note per refusal for the orchestrator of the hook's session, and
 * return what could not be kept. A stdin with no session id names no
 * orchestrator to tell.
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

/** The CLI's call: note every refusal this process recorded for the hook `hook`, against the process's store. */
export function noteRecordedEngineRevisionRefusals(hook: string, stdin: string): readonly string[] {
  return publishEngineRevisionRefusalNotes({ hook, stdin, refusals: takeEngineRevisionRefusals(), store: engineStore() });
}
