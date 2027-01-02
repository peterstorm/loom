/**
 * How many subagents a parent harness takes from one engine-issued batch at
 * once (loom#368, ADR-0156).
 *
 * A harness caps its subagents: Claude Code runs at most twenty at once, and
 * Pi's native subagent transport takes at most eight per call. A batch wider
 * than its parent's cap was learned by failure: the spawns past the cap failed
 * and were resent by hand. The engine knows the parent, so it sizes the batch
 * itself. A façade or panel batch is printed with its ordered **Spawn Chunks**,
 * each at most the parent's **Spawn Width**, and the parent sends one chunk at
 * a time. Implementation dispatch offers only the headroom the Wave's active
 * Tasks leave under the width; status offers the rest once they settle.
 *
 * A process that announces no harness gets the narrowest width any supported
 * harness accepts, so a batch sized for it fits every parent. Pure: the
 * parent is the shell's observation.
 */

import { nonEmpty, type NonEmpty } from "./orchestration-contract";
import type { EmissionParent } from "./spawn-emission-gate";

declare const SPAWN_WIDTH_BRAND: unique symbol;

/** The most subagents one parent harness takes from a batch at once: a positive whole number. */
export type SpawnWidth = number & { readonly [SPAWN_WIDTH_BRAND]: true };

/**
 * A width written in source. The invariant guard throws, as a constructor
 * may; only the literals in `SPAWN_WIDTH` and test fixtures reach it.
 */
export function spawnWidth(width: number): SpawnWidth {
  if (!Number.isSafeInteger(width) || width < 1) throw new Error(`a spawn width is a positive whole number, not ${width}`);
  return width as SpawnWidth;
}

/** Each announced harness's cap: Claude Code runs twenty subagents at once, Pi and Antigravity CLI take eight per batch. */
const ANNOUNCED_SPAWN_WIDTH: Readonly<Record<Exclude<EmissionParent["harness"], "unannounced">, SpawnWidth>> = Object.freeze({
  "claude-code": spawnWidth(20),
  "pi": spawnWidth(8),
  "agy": spawnWidth(8),
});

/**
 * Each parent harness's Spawn Width. An unannounced parent gets the narrowest
 * announced width, derived rather than restated, so it fits every harness
 * whichever cap changes.
 */
export const SPAWN_WIDTH: Readonly<Record<EmissionParent["harness"], SpawnWidth>> = Object.freeze({
  ...ANNOUNCED_SPAWN_WIDTH,
  "unannounced": spawnWidth(Math.min(...Object.values(ANNOUNCED_SPAWN_WIDTH))),
});

/** The Spawn Width of the harness parenting this invocation. */
export const spawnWidthOf = (parent: EmissionParent): SpawnWidth => SPAWN_WIDTH[parent.harness];

/**
 * `items` in order, cut into consecutive chunks of `width`: every chunk
 * non-empty and at most `width` long, only the last one shorter, and their
 * concatenation exactly `items`. No items, no chunks.
 */
export function spawnChunks<T>(items: readonly T[], width: SpawnWidth): readonly NonEmpty<T>[] {
  const chunks: NonEmpty<T>[] = [];
  for (let start = 0; start < items.length; start += width) {
    const chunk = nonEmpty(items.slice(start, start + width));
    // Never null (start < items.length); parsing it keeps NonEmpty without a cast.
    if (chunk !== null) chunks.push(chunk);
  }
  return Object.freeze(chunks);
}

/** What a printed spawn batch adds for its parent: the parent's Spawn Width and its request ids in Spawn Chunks. */
export type SpawnSizing<Id> = Readonly<{ spawnWidth: SpawnWidth; spawnChunks: readonly NonEmpty<Id>[] }>;

/** A spawn batch as printed to its parent: the batch itself, plus the sizing of its own requests. */
export type SizedSpawnBatch<Batch, Id> = Batch & SpawnSizing<Id>;

/**
 * `batch` as printed to `parent`, the one rule every engine-issued batch is
 * printed by: its requests' ids (`idOf`), in order, cut into Spawn Chunks of
 * the parent's Spawn Width. The chunks are taken from the batch's own
 * requests, so they can never describe another batch.
 */
export function sizedSpawnBatch<Batch extends Readonly<{ requests: readonly unknown[] }>, Id>(
  batch: Batch,
  idOf: (request: Batch["requests"][number]) => Id,
  parent: EmissionParent,
): SizedSpawnBatch<Batch, Id> {
  const width = spawnWidthOf(parent);
  return Object.freeze({ ...batch, spawnWidth: width, spawnChunks: spawnChunks(batch.requests.map(idOf), width) });
}

/**
 * How many more implementation Tasks a Wave may spawn while `activeCount` of
 * its Tasks still hold active implementation authority: the width they leave,
 * never negative.
 */
export const spawnHeadroom = (width: SpawnWidth, activeCount: number): number => Math.max(0, width - activeCount);
