/**
 * The note an engine-revision refusal leaves for the orchestrating model
 * (loom#245).
 *
 * The State File's write boundary refuses to persist a graph pinned to another
 * engine revision (`engine-revision-pin.ts`). Inside a hook that refusal
 * reaches only the operator's terminal: a refused SubagentStop settles nothing
 * and the orchestrator's next Agent result looks like any other. So the hook
 * boundary turns every refusal into this note, and it rides the stop-check
 * note channel (#121) to the orchestrator's next Task/Agent result, naming
 * both revisions and the exact recovery.
 *
 * Pure: the value, its parse from a sidecar's bytes, the rule that retires a
 * note once its graph moved, and the rendering.
 */

import { match } from "ts-pattern";
import { isEngineRevision, type EngineRevisionMismatch } from "./engine-revision-pin";
import { ENGINE_LAUNCHER_ROOT_VARIABLE } from "./engine-store";
import type { LoomPackageRootRefusal } from "./loom-cli-command";
import type { DomainResult } from "./orchestration-contract/identity";
import type { EngineRevision } from "../types";

/** What the refusing hook knew of the pinned engine's materialized copy (ADR-0115). */
export type PinnedEngineObservation =
  /** Engine materialization is switched off: hooks run the plugin checkout. */
  | Readonly<{ kind: "store-off" }>
  /** No copy of the pinned engine exists, so the hook ran the plugin checkout. */
  | Readonly<{ kind: "absent"; root: string }>
  /** A copy exists, yet this hook ran another engine (Pi, or another graph's launch). */
  | Readonly<{ kind: "present"; root: string }>
  /** The store could not be named (an invalid `LOOM_ENGINE_STORE`). */
  | Readonly<{ kind: "unknown"; reason: string }>;

export type EngineRevisionRefusalNote = Readonly<{
  kind: "engine-revision-refused";
  /** The refused hook route, `<hook-type>/<handler>`. */
  hook: string;
  /** The Agent the hook ran for, or null for the orchestrator's own hook. */
  agentId: string | null;
  statePath: string;
  mismatch: EngineRevisionMismatch;
  pinnedEngine: PinnedEngineObservation;
}>;

type Fields = Readonly<Record<string, unknown>>;

const isFields = (raw: unknown): raw is Fields => typeof raw === "object" && raw !== null && !Array.isArray(raw);
const nonEmpty = (raw: unknown): raw is string => typeof raw === "string" && raw !== "";

function parsePinnedEngine(raw: unknown): PinnedEngineObservation | null {
  if (!isFields(raw)) return null;
  return match(raw.kind)
    .with("store-off", () => Object.freeze({ kind: "store-off" as const }))
    .with("absent", "present", (kind) => (nonEmpty(raw.root) ? Object.freeze({ kind, root: raw.root }) : null))
    .with("unknown", () => (nonEmpty(raw.reason) ? Object.freeze({ kind: "unknown" as const, reason: raw.reason }) : null))
    .otherwise(() => null);
}

/** A sidecar's JSON as a refusal note, or null when it is not one. */
export function parseEngineRevisionRefusalNote(raw: unknown): EngineRevisionRefusalNote | null {
  if (!isFields(raw) || raw.kind !== "engine-revision-refused") return null;
  const { hook, agentId, statePath, mismatch } = raw;
  if (!nonEmpty(hook) || !nonEmpty(statePath) || !(agentId === null || nonEmpty(agentId)) || !isFields(mismatch)) return null;
  const { pinned, running } = mismatch;
  // Equal revisions are no mismatch: no refusal ever wrote one.
  if (!isEngineRevision(pinned) || !isEngineRevision(running) || pinned === running) return null;
  const pinnedEngine = parsePinnedEngine(raw.pinnedEngine);
  if (pinnedEngine === null) return null;
  return Object.freeze({
    kind: "engine-revision-refused",
    hook,
    agentId,
    statePath,
    mismatch: Object.freeze({ pinned, running }),
    pinnedEngine,
  });
}

/** The pin a refused graph carries when its note is drained. */
export type PinAtDrain =
  | Readonly<{ kind: "pinned"; revision: EngineRevision }>
  /** Unpinned, self-hosted, or no graph at the path any more. */
  | Readonly<{ kind: "unpinned" }>
  /** The graph could not be read: keep the note, it may still hold. */
  | Readonly<{ kind: "unreadable" }>;

/**
 * The notes that still hold: a note whose graph is no longer pinned to the
 * revision it was refused for (adopted, archived, or never pinned) names a
 * recovery already made, so it is dropped. An unreadable graph keeps its note.
 */
export function heldEngineRevisionRefusals(
  notes: readonly EngineRevisionRefusalNote[],
  pinAt: (statePath: string) => PinAtDrain,
): readonly EngineRevisionRefusalNote[] {
  return notes.filter((note) => {
    const pin = pinAt(note.statePath);
    return pin.kind === "unreadable" || (pin.kind === "pinned" && pin.revision === note.mismatch.pinned);
  });
}

export const ENGINE_REVISION_REFUSAL_HEADING =
  "Loom refused to write the TaskGraph: these hooks ran another engine revision than the graph is pinned to, " +
  "so nothing they decided was recorded. Tell the user.";

const pinnedEngineSentence = (observation: PinnedEngineObservation): string =>
  match(observation)
    .with({ kind: "store-off" }, () => "Engine materialization is off (LOOM_ENGINE_STORE=off), so hooks run the plugin checkout.")
    .with({ kind: "absent" }, ({ root }) =>
      `No materialized copy of the pinned engine exists (${root}), so the hook ran the plugin checkout.`)
    .with({ kind: "present" }, ({ root }) =>
      `The pinned engine is materialized at ${root}, but this hook ran another engine: ` +
      "Pi runs the engine its extension loaded, and under Claude Code the launcher either could not load the copy " +
      "or found another State File from the hook's working directory (its stderr says which).")
    .with({ kind: "unknown" }, ({ reason }) =>
      `The engine store could not be named (${reason}), so the hook ran the plugin checkout.`)
    .exhaustive();

/** The adoption command of the package the invocation entered, or why that package cannot be named in one. */
export type AdoptionCommand = DomainResult<string, LoomPackageRootRefusal>;

/** The one recovery. An adoption moves the graph to the engine it is invoked from, so no other package's command stands in for one that cannot be spelled. */
const recoveryLines = (adoption: AdoptionCommand): readonly string[] => adoption.ok
  ? [
    "Recover, with the user's approval: restore the pinned engine, or continue on the running one with",
    `  ${adoption.value}`,
    "which re-pins the graph and materializes the running engine for its hooks. Then re-read `helper orchestration status`.",
  ]
  : [
    "Recover, with the user's approval: restore the pinned engine, or continue on the running one with " +
      "`helper orchestration adopt-engine-revision` of the Loom package this session's hooks enter, " +
      "which re-pins the graph and materializes that engine for its hooks. Then re-read `helper orchestration status`.",
    `Loom cannot print that command: ${adoption.error.message} (it is read from ${ENGINE_LAUNCHER_ROOT_VARIABLE}).`,
  ];

/**
 * One block for the orchestrating model: the heading, each refusal, then the
 * one recovery, spelled with `adoption`. Null when there is no note.
 */
export function renderEngineRevisionRefusals(notes: readonly EngineRevisionRefusalNote[], adoption: AdoptionCommand): string | null {
  if (notes.length === 0) return null;
  const items = notes.map(({ hook, agentId, statePath, mismatch, pinnedEngine }) =>
    `- ${hook}${agentId === null ? "" : ` (agent ${agentId})`}: ${statePath} is pinned to ${mismatch.pinned}; ` +
    `the hook ran ${mismatch.running}. ${pinnedEngineSentence(pinnedEngine)}`);
  return [
    ENGINE_REVISION_REFUSAL_HEADING,
    ...items,
    ...recoveryLines(adoption),
    "A refused SubagentStop settled nothing: its Task keeps its reservation, which the next dispatch reclaims as `unclaimed` " +
      "once its start window has passed and no implementation agent on the graph could still be serving it, " +
      "and the Task is dispatched again from its brief.",
  ].join("\n");
}
