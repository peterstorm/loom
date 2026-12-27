/**
 * The Run Directory half of a slot restart (ADR-0204): one immutable artifact
 * per fresh slot, `slot-restarts/<k>.json`, numbered in the order they were
 * recorded. The rules are `core/standalone-slot-restart.ts`.
 */
import { boundedThrownCause, type DomainResult } from "../core/orchestration-contract";
import { failure, success } from "../core/orchestration-contract/identity";
import { parseSlotRestart, type SlotRestart } from "../core/standalone-slot-restart";
import type { RunDirHandle } from "./run-directory-handle";

/** The most restarts one run records, over all its slots: every read of the run is bounded by it. */
const MAX_RUN_RESTARTS = 32;

const RECORD_MAX_BYTES = 65_536;
const recordPath = (ordinal: number): string => `slot-restarts/${ordinal}.json`;

/** The restarts the run records, first to last. A record that cannot be read is refused: without it the roster in force is unknown. */
export function readSlotRestarts(handle: Pick<RunDirHandle, "readArtifactBytes">): DomainResult<readonly SlotRestart[], string> {
  const restarts: SlotRestart[] = [];
  while (restarts.length < MAX_RUN_RESTARTS) {
    const path = recordPath(restarts.length + 1);
    const bytes = handle.readArtifactBytes(path, RECORD_MAX_BYTES);
    if (!bytes.ok) return failure(`${path} is unreadable: ${bytes.error.message}`);
    if (bytes.value === null) break;
    const restart = parsedRecord(bytes.value);
    if (!restart.ok) return failure(`${path} is unreadable: ${restart.error}`);
    restarts.push(restart.value);
  }
  return success(Object.freeze(restarts));
}

function parsedRecord(bytes: Uint8Array): DomainResult<SlotRestart, string> {
  try {
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parseSlotRestart(raw);
  } catch (thrown) {
    return failure(boundedThrownCause(thrown, "slot restart").message);
  }
}

/** Record `restart` after the run's others; the problem when it could not be kept, else null. */
export async function recordSlotRestart(
  handle: Pick<RunDirHandle, "readArtifactBytes" | "publishArtifactSet">,
  restart: SlotRestart,
): Promise<string | null> {
  const recorded = readSlotRestarts(handle);
  if (!recorded.ok) return recorded.error;
  if (recorded.value.length === MAX_RUN_RESTARTS) {
    return `this run has restarted ${MAX_RUN_RESTARTS} slots, the most one run allows; start a new review`;
  }
  const published = await handle.publishArtifactSet([{
    relativePath: recordPath(recorded.value.length + 1), bytes: [...Buffer.from(JSON.stringify(restart))],
  }]);
  return published.ok ? null : published.error.message;
}
