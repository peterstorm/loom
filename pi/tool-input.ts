/**
 * Pi tool-call payload adapters.
 *
 * The readers the `tool_call` guards apply to Pi's raw tool input (one spawn
 * item and its cwd, a bash command; every write target is read by
 * `piWriteTargetPaths`, beside the Pi tool vocabulary in
 * `engine/src/core/harness-tool-call.ts`), the writers that replace a spawn
 * item's task in place, and the stable per-slot roster identity shared by the
 * spawn and result sides of a batch. Pi hands extensions the live argument
 * object it dispatches afterwards, so the writers mutate that object by
 * design, always through `livePiSpawnEntry`; everything else here only reads.
 */

import { resolve } from "node:path";
import type { AdmittedSpawnItem } from "../engine/src/core/spawn-admission";
import { livePiSpawnEntry, selectPiSpawnMode, type PiSpawnEntryAddress } from "../engine/src/core/pi-spawn-input";
import { isRecord } from "../engine/src/core/plain-record";
import { rosterAgentId } from "../engine/src/machine";
import type { AgentId } from "../engine/src/machine/evidence";

/** The live batch entry at `index` of the batch's selected mode
 *  (`selectPiSpawnMode`: `tasks`, `chain`, or a bare single entry), so the
 *  admission's slot and this read always name the same item. Returned by
 *  reference: callers such as `replacePiSpawnTask` write its `task` field in
 *  place. */
export function piSpawnItem(raw: Record<string, unknown>, index: number): Record<string, unknown> {
  const selected = selectPiSpawnMode(raw)?.entries[index];
  const entry = selected === undefined ? null : livePiSpawnEntry(raw, selected.address);
  if (entry === null) throw new Error(`missing Pi spawn item ${index}`);
  return entry;
}

export function piSpawnCwd(raw: unknown, index: number, defaultCwd: string): string {
  if (!isRecord(raw)) {
    throw new Error("Pi subagent input must be an object before cwd resolution");
  }
  const entry = piSpawnItem(raw, index);
  let cwd: string;
  if (typeof entry.cwd === "string") {
    cwd = entry.cwd;
  } else if (typeof raw.cwd === "string") {
    cwd = raw.cwd;
  } else {
    cwd = defaultCwd;
  }
  return resolve(defaultCwd, cwd);
}

/** The string command carried by a well-formed Pi bash call. Malformed
 * external input remains distinguishable so an armed state-file guard can fail
 * closed instead of treating input-shape drift as an allowed empty command. */
export function piBashCommand(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  const command = raw.command;
  return typeof command === "string" ? command : null;
}

/** Write `task` into the live entry the spawn's selection minted `address`
 *  for: the writer of the marker-expansion stage's rewrites, which name their
 *  entry by address, never by a bare slot. Throws when the payload no longer
 *  selects that entry. */
export function writePiSpawnTask(raw: unknown, address: PiSpawnEntryAddress, task: string): void {
  const entry = livePiSpawnEntry(raw, address);
  if (entry === null) throw new Error(`missing Pi ${address.mode} spawn item ${address.index}`);
  entry.task = task;
}

export function replacePiSpawnTask(raw: unknown, index: number, task: string): void {
  if (!isRecord(raw)) {
    throw new Error("Pi subagent input must be an object before write-grant injection");
  }
  piSpawnItem(raw, index).task = task;
}

/** Have the item at `index` start in `cwd`; the `cwd` it declared, undefined for none. Giving that back undoes it. */
export function replacePiSpawnCwd(raw: unknown, index: number, cwd: unknown): unknown {
  if (!isRecord(raw)) throw new Error("Pi subagent input must be an object before its cwd is replaced");
  const entry = piSpawnItem(raw, index);
  const declared = entry.cwd;
  if (cwd === undefined) delete entry.cwd;
  else entry.cwd = cwd;
  return declared;
}

/** Stable per-spawn roster identity shared by tool_call and tool_result.
 *  Task text is deliberately excluded: Pi substitutes `{previous}` in chain
 *  results, so it is not stable across the lifecycle. */
export const piSpawnRosterId = (
  toolCallId: unknown,
  index: number,
  agent: string,
) => rosterAgentId(JSON.stringify([
  typeof toolCallId === "string" ? toolCallId : "",
  index,
  agent,
]));

/**
 * One admitted Pi spawn item carried through the parent shell as a structural
 * value. The core admission has already paired the item, lifecycle guard, and
 * emission expectation; this adapter adds only the transport slot and stable
 * roster identity. Keeping that association intact prevents mixed batches
 * from granting or guarding one child with a sibling's positional metadata.
 */
export type PiSpawnLifecycleAssociation = Readonly<{
  slot: number;
  rosterId: AgentId;
  admission: AdmittedSpawnItem;
}>;

export function associatePiSpawnLifecycle(
  itemAdmissions: readonly AdmittedSpawnItem[],
  toolCallId: string,
): readonly PiSpawnLifecycleAssociation[] {
  return Object.freeze(itemAdmissions.map((admission, slot) => Object.freeze({
    slot,
    rosterId: piSpawnRosterId(toolCallId, slot, admission.item.agent),
    admission,
  })));
}
