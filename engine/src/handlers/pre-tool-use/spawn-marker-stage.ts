/**
 * One spawn-marker stage's answer for a Claude Code spawn's prompt: the
 * value both marker stages (`implementation-brief-marker.ts`,
 * `review-request-marker.ts`) return and the one composition
 * (`spawn-markers.ts`) folds. A leaf, so the stages and the composition share
 * it without depending on each other.
 *
 *  - `no-marker`: the prompt carries none of this stage's marker;
 *  - `expanded`: the engine-composed text that replaces the marker;
 *  - `refused`: the operator text of a marker that cannot expand, which blocks.
 */

export type SpawnMarkerStage =
  | Readonly<{ kind: "no-marker" }>
  | Readonly<{ kind: "expanded"; prompt: string }>
  | Readonly<{ kind: "refused"; message: string }>;

export const NO_SPAWN_MARKER: SpawnMarkerStage = Object.freeze({ kind: "no-marker" });

export const expandedPrompt = (prompt: string): SpawnMarkerStage => Object.freeze({ kind: "expanded", prompt });

export const refusedSpawn = (message: string): SpawnMarkerStage => Object.freeze({ kind: "refused", message });
