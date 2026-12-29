/**
 * Pi spawn-input parsing: the untrusted `subagent` tool input, parsed into one
 * exact single/parallel/chain batch and classified as Loom-owned or external
 * before Loom applies any model policy to it.
 *
 * This is a boundary parser over the Pi tool schema, so it changes when that
 * schema changes — not when the model catalog does. It consumes only the
 * catalog's agent-name parser and namespace rule (`model-profiles.ts`).
 *
 * Refusals carry their failure class in `PolicyError.kind`: a payload that is
 * not one well-formed batch is `malformed-spawn-input`; a well-formed batch
 * naming an unknown Agent in the Loom namespace or a known one under any
 * namespace (Pi launches bare names), mixing Loom-owned with external Agents, or (for `parsePiSpawnItems`) carrying no Loom Agent is `unknown-agent`.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import {
  isLoomNamespacedAgent,
  parseAgentName,
  piAgentNameRefusal,
  type LoomAgentName,
  type PolicyError,
  type PolicyResult,
} from "./model-profiles";
import { isRecord } from "./plain-record";

const success = <T>(value: T): PolicyResult<T> => Object.freeze({ ok: true, value });
const failure = <T>(error: PolicyError): PolicyResult<T> =>
  Object.freeze({ ok: false, error: Object.freeze(error) });

export type PiSpawnItem = Readonly<{ agent: LoomAgentName; task: string }>;
export type ExternalPiSpawnItem = Readonly<{ agent: string; task: string }>;
export type ClassifiedPiSpawnBatch =
  | Readonly<{ kind: "loom-owned"; items: readonly PiSpawnItem[] }>
  | Readonly<{ kind: "external"; items: readonly ExternalPiSpawnItem[] }>;

const malformed = <T>(message: string): PolicyResult<T> => failure({ kind: "malformed-spawn-input", message });

/** A Pi `subagent` input's populated spawn mode, as a read view
 *  (`selectPiSpawnMode`): the record it was selected from, and each entry Pi
 *  dispatches with the address that entry was selected at. */
export type PiSpawnMode = Readonly<{
  kind: PiSpawnModeKind;
  input: Readonly<Record<string, unknown>>;
  entries: readonly PiSpawnEntry[];
}>;
export type PiSpawnModeKind = "single" | "parallel" | "chain";

declare const piSpawnEntryAddressBrand: unique symbol;

/** Where one dispatched entry sits: its mode and its position in that mode.
 *  Only `selectPiSpawnMode` mints one, so an address always names an entry a
 *  selection saw; `livePiSpawnEntry` resolves it against the live payload. */
export type PiSpawnEntryAddress = Readonly<{ mode: PiSpawnModeKind; index: number }> & {
  readonly [piSpawnEntryAddressBrand]: true;
};

/** One dispatched entry: its address and its raw value, unparsed. */
export type PiSpawnEntry = Readonly<{ address: PiSpawnEntryAddress; value: unknown }>;

/** The populated mode and the payload's own entry list for it, or `null`. */
type LiveSelection = Readonly<{ kind: PiSpawnModeKind; input: Record<string, unknown>; entries: readonly unknown[] }>;

function selectLive(raw: unknown): LiveSelection | null {
  if (!isRecord(raw)) return null;
  const modes: LiveSelection[] = [];
  if (
    typeof raw.agent === "string" && raw.agent.trim() !== "" &&
    typeof raw.task === "string" && raw.task.trim() !== ""
  ) {
    modes.push({ kind: "single", input: raw, entries: [raw] });
  }
  if (Array.isArray(raw.tasks) && raw.tasks.length > 0) modes.push({ kind: "parallel", input: raw, entries: raw.tasks });
  if (Array.isArray(raw.chain) && raw.chain.length > 0) modes.push({ kind: "chain", input: raw, entries: raw.chain });
  return modes.length === 1 ? modes[0]! : null;
}

/**
 * The one spawn mode a Pi `subagent` input populates: `single` (a non-blank
 * top-level `agent` and `task`; its one entry is the input itself),
 * `parallel` (a non-empty `tasks`) or `chain` (a non-empty `chain`). Pi
 * dispatches exactly that mode, so every reader of a batch (the parse below,
 * the graph observation, the marker expansions, the task writer and the
 * launch slot) addresses its items through this one selection, and none can
 * address items Pi does not dispatch.
 *
 * A vacuous form is not a mode: models echo the tool schema's optional fields
 * empty (`task: ""`, `tasks: []`) beside a populated mode, and that echo
 * neither counts as a second mode nor hides the populated one. `null` means
 * the input is not an object, or populates no mode or several; the parse
 * refuses those.
 *
 * The result is a read view, frozen whatever the mode: its entry list is a
 * fresh array, never the payload's own. The entry values are the payload's
 * objects, shared for reading; the one way to write the payload Pi dispatches
 * is `livePiSpawnEntry`, through an address this selection minted.
 */
export function selectPiSpawnMode(raw: unknown): PiSpawnMode | null {
  const selection = selectLive(raw);
  if (selection === null) return null;
  const { kind, input, entries } = selection;
  return Object.freeze({
    kind,
    input,
    entries: Object.freeze(entries.map((value, index) => Object.freeze({
      address: Object.freeze({ mode: kind, index }) as PiSpawnEntryAddress,
      value,
    }))),
  });
}

/**
 * The live writer handle: the payload's own entry record at `address`, for a
 * shell to write in place (Pi dispatches whatever its argument object holds
 * after the extension returns). `null` when `raw` no longer selects the
 * address's mode, or holds no record at its index.
 */
export function livePiSpawnEntry(raw: unknown, address: PiSpawnEntryAddress): Record<string, unknown> | null {
  const selection = selectLive(raw);
  if (selection === null || selection.kind !== address.mode) return null;
  const entry = selection.entries[address.index];
  return isRecord(entry) ? entry : null;
}

function parseRawPiSpawnItems(raw: unknown): PolicyResult<readonly ExternalPiSpawnItem[]> {
  if (!isRecord(raw)) return malformed("Pi subagent input must be an object");
  // The item loop below rejects any entry whose agent/task is missing or blank.
  const mode = selectPiSpawnMode(raw);
  if (mode === null) {
    return malformed("Pi subagent input must provide exactly one non-empty single, parallel, or chain mode");
  }
  const items: ExternalPiSpawnItem[] = [];
  for (const { address: { index }, value: entry } of mode.entries) {
    if (
      !isRecord(entry) || typeof entry.agent !== "string" || entry.agent.trim() === "" ||
      typeof entry.task !== "string" || entry.task.trim() === ""
    ) {
      return malformed(`Pi subagent item ${index + 1} must contain a non-empty agent and task`);
    }
    items.push(Object.freeze({ agent: entry.agent, task: entry.task }));
  }
  return success(Object.freeze(items));
}

/**
 * Classify a structurally valid Pi batch before Loom applies its own policy.
 * Mixed ownership is rejected: passing only the external siblings through
 * would let one malformed/unknown item bypass an otherwise Loom-owned batch.
 */
export function classifyPiSpawnItems(raw: unknown): PolicyResult<ClassifiedPiSpawnBatch> {
  const parsed = parseRawPiSpawnItems(raw);
  if (!parsed.ok) return parsed;
  // Each item zipped once with its catalog resolution: the Loom-owned arm is
  // built from the resolved items themselves, so no index can disagree.
  const resolved = parsed.value.map((item) => ({ item, agent: parseAgentName(item.agent) }));
  const unknownOwned = resolved.find(({ item, agent }) => !agent.ok && isLoomNamespacedAgent(item.agent));
  if (unknownOwned !== undefined) {
    return failure({
      kind: "unknown-agent",
      message: `no Loom model policy for agent '${unknownOwned.item.agent}'`,
    });
  }
  const misnamed = new Set(parsed.value.flatMap(({ agent }) => piAgentNameRefusal(agent) ?? []));
  if (misnamed.size > 0) return failure({ kind: "unknown-agent", message: [...misnamed].join("; ") });
  const owned = resolved.flatMap(({ item, agent }): PiSpawnItem[] =>
    agent.ok ? [Object.freeze({ agent: agent.value, task: item.task })] : []);
  if (owned.length === 0) return success(Object.freeze({ kind: "external", items: parsed.value }));
  if (owned.length !== parsed.value.length) {
    return failure({
      kind: "unknown-agent",
      message: "Pi subagent batches must not mix Loom-owned and external agents",
    });
  }
  return success(Object.freeze({ kind: "loom-owned", items: Object.freeze(owned) }));
}

/** Parse an all-Loom Pi batch for callers that require Loom ownership. */
export function parsePiSpawnItems(raw: unknown): PolicyResult<readonly PiSpawnItem[]> {
  const classified = classifyPiSpawnItems(raw);
  if (!classified.ok) return classified;
  if (classified.value.kind === "external") {
    return failure({
      kind: "unknown-agent",
      message: `no Loom model policy for agent '${classified.value.items[0]?.agent ?? "<empty>"}'`,
    });
  }
  return success(classified.value.items);
}
