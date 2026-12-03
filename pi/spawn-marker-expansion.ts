/**
 * The marker-expansion stage of Pi's spawn preparation (loom#258).
 *
 * A spawn's task may be a marker the engine expands before any gate reads the
 * batch: `LOOM_REVIEW_REQUEST: <id>` (the text a run issued for a review
 * request) or `LOOM_IMPLEMENTATION_BRIEF: <task>` (an engine-rendered brief).
 * Each marker kind is one `MarkerExpander`; this stage runs them, in order,
 * over one selection of the batch (`selectPiSpawnMode`), and owns the two
 * rules every marker kind shares:
 *
 * - **All-or-nothing.** Every expander decides before anything is written: the
 *   first refusal or crash refuses the whole batch and the stage hands back no
 *   rewrite at all, so the shell never writes half a batch.
 * - **Attribution.** A refusal or crash names the guard of the expander that
 *   produced it, and every rewrite carries the guard of the expander that
 *   made it, so the shell attributes a failed write to its marker kind too.
 *
 * Each rewrite addresses its entry by the `PiSpawnEntryAddress` the selection
 * minted, never a bare number, so it can only be written where that selection
 * saw the entry (`livePiSpawnEntry`). Two expanders rewriting one entry is
 * refused: a task carries one marker, so that would be an expander bug, and
 * applying both would silently keep the last.
 *
 * Pure: the stage reads the batch and returns rewrites as data. Whatever
 * effects an expander's own ports perform, the stage writes nothing; the shell
 * applies the rewrites to Pi's live argument object (`prepareSpawnBatch`).
 */

import type { PiSpawnEntryAddress, PiSpawnMode } from "../engine/src/core/pi-spawn-input";
import { selectPiSpawnMode } from "../engine/src/core/pi-spawn-input";

/** One marker's replacement: the entry at `address` gets `task`. */
export type MarkerRewrite = Readonly<{ address: PiSpawnEntryAddress; task: string }>;

/** One expander's all-or-nothing answer over a batch: every rewrite its
 *  markers owe, or the refusal of the whole batch in its own words. */
export type MarkerExpansion =
  | Readonly<{ ok: true; rewrites: readonly MarkerRewrite[] }>
  | Readonly<{ ok: false; reason: string }>;

/** One marker kind: the guard its outcomes are attributed to, and its
 *  expansion over the batch's selected mode. */
export type MarkerExpander<G extends string> = Readonly<{
  guard: G;
  expand: (mode: PiSpawnMode) => MarkerExpansion | Promise<MarkerExpansion>;
}>;

export type GuardedMarkerRewrite<G extends string> = Readonly<{ guard: G; address: PiSpawnEntryAddress; task: string }>;

/**
 * The stage's answer: every rewrite, in expander order, or the first refusal
 * or crash with the guard of the expander that produced it. A crash is its own
 * arm, not a refusal, because the shell fails closed on it with the cause
 * rather than blocking with a reason.
 */
export type SpawnMarkerExpansion<G extends string> =
  | Readonly<{ ok: true; rewrites: readonly GuardedMarkerRewrite<G>[] }>
  | Readonly<{ ok: false; kind: "refused"; guard: G; reason: string }>
  | Readonly<{ ok: false; kind: "crashed"; guard: G; cause: unknown }>;

const sameEntry = (a: PiSpawnEntryAddress, b: PiSpawnEntryAddress): boolean => a.mode === b.mode && a.index === b.index;

const refusedBy = <G extends string>(guard: G, reason: string): SpawnMarkerExpansion<G> =>
  Object.freeze({ ok: false, kind: "refused", guard, reason });

export async function expandSpawnMarkers<G extends string>(
  raw: unknown,
  expanders: readonly MarkerExpander<G>[],
): Promise<SpawnMarkerExpansion<G>> {
  // No dispatchable mode: the admission's parse refuses the batch.
  const mode = selectPiSpawnMode(raw);
  if (mode === null) return Object.freeze({ ok: true, rewrites: Object.freeze([]) });
  const rewrites: GuardedMarkerRewrite<G>[] = [];
  for (const { guard, expand } of expanders) {
    let expansion: MarkerExpansion;
    try {
      expansion = await expand(mode);
    } catch (cause) {
      return Object.freeze({ ok: false, kind: "crashed" as const, guard, cause });
    }
    if (!expansion.ok) return refusedBy(guard, expansion.reason);
    for (const { address, task } of expansion.rewrites) {
      const earlier = rewrites.find((rewrite) => sameEntry(rewrite.address, address));
      if (earlier !== undefined) {
        return refusedBy(guard, `BLOCKED: spawn item ${address.index + 1} is rewritten by both ${earlier.guard} and ${guard}`);
      }
      rewrites.push(Object.freeze({ guard, address, task }));
    }
  }
  return Object.freeze({ ok: true, rewrites: Object.freeze(rewrites) });
}
