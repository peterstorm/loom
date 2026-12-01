/**
 * The engine store's writer (ADR-0115): materialize the running Loom package
 * under its revision, so the launcher can run it for every TaskGraph pinned
 * to that revision after the plugin checkout has moved on.
 *
 * Population and adoption call it right after they pin a graph to the
 * running engine. It copies the package, except Git metadata and the
 * package's own harness state, into a staging directory in the store; links
 * every `node_modules` file into it (copying where a link cannot be made);
 * proves the copy's runtime revision is the pinned one; writes the marker
 * last; and publishes the whole directory with one rename. A copy is never
 * visible half-made, a concurrent materialization of the same revision
 * yields the one that won, and one already present is reused.
 *
 * Each materialization also retires the store: copies no launch used within
 * the retention window, and staging directories a dead materialization left.
 *
 * Total: every fault is a `failed` outcome naming its cause; the graph's pin
 * stands, and its hooks run the plugin checkout until a later adoption
 * materializes the engine.
 */

import { randomUUID } from "node:crypto";
import { match } from "ts-pattern";
import {
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  ENGINE_MATERIALIZATION_MARKER,
  materializationMarkerText,
  materializedEngineRoot,
  retiredStoreEntries,
  revisionDirectoryName,
  stagingDirectoryName,
  type EngineRevision,
  type EngineStore,
  type StoreEntry,
} from "./core/engine-store";
import type { DomainResult } from "./core/orchestration-contract";
import { engineStore, isMaterialized } from "./engine-launch";
import { captureLoomRuntimeIdentity } from "./runtime-compatibility";

/** What one materialization did. */
export type EngineMaterialization =
  | Readonly<{ kind: "store-off" }>
  | Readonly<{ kind: "store-unnamed"; reason: string }>
  | Readonly<{ kind: "present"; root: string; retired: readonly string[] }>
  | Readonly<{ kind: "materialized"; root: string; retired: readonly string[] }>
  | Readonly<{ kind: "failed"; root: string; reason: string }>;

/** Top-level package entries that are not the engine: Git metadata and the package's own harness state. */
const SKIPPED_TOP_LEVEL: ReadonlySet<string> = new Set([".git", ".claude", ".loom", ".pi"]);
const NODE_MODULES = "node_modules";

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

const isWithin = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}${sep}`);

/** Link one dependency file into the copy; a file on another device, or past its link limit, is copied. */
function linkOrCopy(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EMLINK") throw error;
    copyFileSync(source, target);
  }
}

/** Copy the tree at `source` to `target` (absent): directories made, files copied or linked, symlinks kept as they read. */
function copyTree(source: string, target: string, depth: number, insideNodeModules: boolean): void {
  mkdirSync(target, { mode: 0o755 });
  for (const name of readdirSync(source)) {
    if (depth === 0 && SKIPPED_TOP_LEVEL.has(name)) continue;
    const from = join(source, name);
    const to = join(target, name);
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (stat.isDirectory()) copyTree(from, to, depth + 1, insideNodeModules || name === NODE_MODULES);
    else if (stat.isFile()) (insideNodeModules ? linkOrCopy : copyFileSync)(from, to);
    // Sockets, FIFOs and devices are not package content.
  }
}

/** The store's entries with their last use: a copy's marker mtime, else the directory's own. */
function storeEntries(storeRoot: string): readonly StoreEntry[] {
  return readdirSync(storeRoot).flatMap((name): StoreEntry[] => {
    const path = join(storeRoot, name);
    try {
      const marker = join(path, ENGINE_MATERIALIZATION_MARKER);
      const lastUsedMs = (() => {
        try {
          return statSync(marker).mtimeMs;
        } catch {
          return lstatSync(path).mtimeMs;
        }
      })();
      return [Object.freeze({ name, lastUsedMs })];
    } catch {
      return []; // gone already: a concurrent retirement took it
    }
  });
}

/** Remove what the retirement policy names, keeping `keep`. Best effort: what fails stays for the next pass. */
function retire(storeRoot: string, keep: string, nowMs: number): readonly string[] {
  try {
    const retired = retiredStoreEntries(storeEntries(storeRoot), nowMs, new Set([keep]));
    return retired.filter((name) => {
      try {
        rmSync(join(storeRoot, name), { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/** Refresh a reused copy's last use, as a launch does. Best effort. */
function touchMarker(root: string, nowMs: number): void {
  try {
    const now = new Date(nowMs);
    utimesSync(join(root, ENGINE_MATERIALIZATION_MARKER), now, now);
  } catch {
    // Only the retention clock did not move.
  }
}

/**
 * Make the copy of the package at `packageRoot` for `revision` in `store`,
 * or reuse the one there. `revision` is the running engine's own: the copy
 * is proved against it before it is published.
 */
export function materializeEngine(input: Readonly<{
  packageRoot: string;
  revision: EngineRevision;
  store: DomainResult<EngineStore, string>;
  nowMs?: number;
}>): EngineMaterialization {
  const nowMs = input.nowMs ?? Date.now();
  if (!input.store.ok) return Object.freeze({ kind: "store-unnamed" as const, reason: input.store.error });
  if (input.store.value.kind === "off") return Object.freeze({ kind: "store-off" as const });
  const storeRoot = input.store.value.root;
  const root = materializedEngineRoot(storeRoot, input.revision);
  const failed = (reason: string): EngineMaterialization => Object.freeze({ kind: "failed" as const, root, reason });
  const retireOthers = (): readonly string[] => retire(storeRoot, revisionDirectoryName(input.revision), nowMs);

  if (isMaterialized(root, input.revision)) {
    touchMarker(root, nowMs);
    return Object.freeze({ kind: "present" as const, root, retired: retireOthers() });
  }

  let staged: string | null = null;
  try {
    mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
    const packageRoot = realpathSync(input.packageRoot);
    const canonicalStore = realpathSync(storeRoot);
    if (isWithin(canonicalStore, packageRoot)) {
      return failed(`the engine store ${storeRoot} lies inside the package ${packageRoot}, which it would copy into itself`);
    }
    if (isWithin(packageRoot, canonicalStore)) {
      return failed(`the package ${packageRoot} lies inside the engine store ${storeRoot}`);
    }
    staged = join(storeRoot, stagingDirectoryName(input.revision, process.pid, randomUUID()));
    copyTree(packageRoot, staged, 0, false);
    const copied = captureLoomRuntimeIdentity(staged).revision;
    if (copied !== input.revision) {
      return failed(`the package changed while it was copied: the copy is ${copied}, not ${input.revision}`);
    }
    writeFileSync(join(staged, ENGINE_MATERIALIZATION_MARKER), materializationMarkerText(input.revision), { flag: "wx", mode: 0o444 });
    try {
      renameSync(staged, root);
      staged = null;
    } catch (error) {
      const code = errnoCode(error);
      if ((code === "EEXIST" || code === "ENOTEMPTY") && isMaterialized(root, input.revision)) {
        return Object.freeze({ kind: "present" as const, root, retired: retireOthers() });
      }
      throw error;
    }
    return Object.freeze({ kind: "materialized" as const, root, retired: retireOthers() });
  } catch (error) {
    return failed(describe(error));
  } finally {
    if (staged !== null) rmSync(staged, { recursive: true, force: true });
  }
}

/** How population and adoption materialize the engine they pinned a graph to. */
export type MaterializePinnedEngine = (revision: EngineRevision) => EngineMaterialization;

/** Production: the running package, into the store this process's environment names. */
export const materializeRunningEngine = (packageRoot: string): MaterializePinnedEngine => (revision) =>
  materializeEngine({ packageRoot, revision, store: engineStore() });

/** The line population and adoption print about the copy their graph's hooks run. */
export const materializationNotice = (outcome: EngineMaterialization, revision: EngineRevision): string =>
  match(outcome)
    .with({ kind: "store-off" }, () =>
      "Engine materialization is off (LOOM_ENGINE_STORE=off): this TaskGraph's hooks run the plugin checkout, " +
      "and its writes are refused once the checkout moves.")
    .with({ kind: "store-unnamed" }, ({ reason }) =>
      `Engine ${revision} was NOT materialized (${reason}): this TaskGraph's hooks run the plugin checkout ` +
      "until the store is named and the graph adopts its engine again.")
    .with({ kind: "present" }, { kind: "materialized" }, ({ root, retired }) =>
      `Engine ${revision} is materialized at ${root}: this TaskGraph's hooks run it until the graph adopts another revision.` +
      (retired.length === 0 ? "" : ` Retired ${retired.length} unused store entr${retired.length === 1 ? "y" : "ies"}.`))
    .with({ kind: "failed" }, ({ root, reason }) =>
      `Engine ${revision} was NOT materialized at ${root} (${reason}): this TaskGraph's hooks run the plugin checkout, ` +
      "and its writes are refused once the checkout moves. `helper orchestration adopt-engine-revision --reason \"<why>\"` retries.")
    .exhaustive();
