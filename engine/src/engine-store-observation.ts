/**
 * What the engine store holds, observed (ADR-0115): the one module that reads
 * a materialized copy's completion marker and keeps its last-use clock.
 *
 * A copy is complete exactly when its marker exists and names its revision.
 * The marker's mtime is the copy's last use: a launch refreshes it, at most
 * once per `ENGINE_USE_REFRESH_MS`, and so does a materialization that reuses
 * the copy; the store's retirement pass reads it. The launcher, the
 * materializer and the refusal notes all observe the store through here, so
 * the retention clock has one writer and one reader.
 *
 * Imports only the pure core and node builtins: the launcher loads it before
 * any other engine module.
 */

import { lstatSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_USE_REFRESH_MS,
  engineStoreFrom,
  markerNames,
  type EngineRevision,
  type EngineStore,
  type StoreEntry,
} from "./core/engine-store";
import type { DomainResult } from "./core/orchestration-contract";

/** The store `env` names, with the process's home directory. */
export const engineStore = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): DomainResult<EngineStore, string> => engineStoreFrom(env, homedir());

/** Whether `root` holds a complete copy of `revision`: its marker exists and names it. */
export function isMaterialized(root: string, revision: EngineRevision): boolean {
  try {
    return markerNames(readFileSync(join(root, ENGINE_MATERIALIZATION_MARKER), "utf8"), revision);
  } catch {
    return false;
  }
}

/**
 * Record that the copy at `root` was used at `nowMs`, at most once per
 * `ENGINE_USE_REFRESH_MS`. Best effort: a failed refresh only shortens the
 * copy's life in the store, and the copy is used all the same.
 */
export function refreshLastUse(root: string, nowMs: number): void {
  const marker = join(root, ENGINE_MATERIALIZATION_MARKER);
  try {
    if (nowMs - statSync(marker).mtimeMs < ENGINE_USE_REFRESH_MS) return;
    const now = new Date(nowMs);
    utimesSync(marker, now, now);
  } catch {
    // Only the retention clock did not move.
  }
}

/** The store's entries with their last use: a copy's marker mtime, else the entry's own. */
export function storeEntries(storeRoot: string): readonly StoreEntry[] {
  return readdirSync(storeRoot).flatMap((name): StoreEntry[] => {
    const path = join(storeRoot, name);
    try {
      return [Object.freeze({ name, lastUsedMs: lastUseOf(path) })];
    } catch {
      return []; // gone already: a concurrent retirement took it
    }
  });
}

/** One entry's last use. Throws when the entry itself is gone. */
function lastUseOf(path: string): number {
  try {
    return statSync(join(path, ENGINE_MATERIALIZATION_MARKER)).mtimeMs;
  } catch {
    return lstatSync(path).mtimeMs;
  }
}
