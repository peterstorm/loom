/**
 * The engine launcher's shell (ADR-0115).
 *
 * Every CLI invocation (each hook, each helper an orchestrator or Agent runs)
 * enters through `cli.ts`, which asks this module which engine to run before
 * loading any other engine module: a TaskGraph pinned to revision R runs the
 * copy of the Loom package the store holds for R, whatever the plugin
 * checkout holds now. It reads the governing graph's pin (the same graph the
 * engine resolves for a Claude Code invocation: `LOOM_STATE_PATH`, else the
 * nearest Claude Code State File from the working directory up to its
 * repository root) and the copy's completion marker, and nothing else.
 *
 * Total, by construction: any fault while choosing runs the invocation's own
 * engine, whose State File write boundary still refuses a graph pinned to
 * another revision, and now says so to the orchestrator (loom#245). A pinned
 * graph whose copy is missing runs its own engine and says that too. It
 * never runs a third engine.
 *
 * Imports only the pure core and node builtins: this module runs from the
 * moving checkout on every invocation, so it is kept small and stable.
 */

import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ENGINE_LAUNCHER_ROOT_VARIABLE,
  ENGINE_MATERIALIZATION_MARKER,
  ENGINE_USE_REFRESH_MS,
  engineStoreFrom,
  harnessOf,
  launchInvocationOf,
  launchPinOf,
  launchTarget,
  markerNames,
  type EngineRevision,
  type EngineStore,
  type OwnEngineReason,
} from "./core/engine-store";
import { canonicalTaskGraphPath } from "./core/engine-owned-paths";
import type { DomainResult } from "./core/orchestration-contract";

type Env = Readonly<Record<string, string | undefined>>;

/** The Claude Code State File, relative to the repository that owns it. */
const CLAUDE_TASK_GRAPH = canonicalTaskGraphPath(".claude");

/** The engine an invocation runs. */
export type EngineLaunch =
  | Readonly<{ kind: "own"; reason: OwnEngineReason | "no-graph" | "store-unnamed" }>
  | Readonly<{ kind: "materialized"; revision: EngineRevision; root: string }>
  /** The graph is pinned, but no complete copy of its revision exists: the invocation runs its own engine. */
  | Readonly<{ kind: "unmaterialized"; revision: EngineRevision; root: string }>;

/** The store `env` names, with the process's home directory. */
export const engineStore = (env: Env = process.env): DomainResult<EngineStore, string> => engineStoreFrom(env, homedir());

/**
 * The State File a Claude Code invocation in `cwd` governs, or null, found
 * the way the engine's `findTaskGraphPathFrom` finds it: an existing
 * `LOOM_STATE_PATH`, else the State File under `cwd`, else the one at the
 * root of the repository holding `cwd` (the nearest ancestor holding `.git`,
 * a directory or a linked worktree's file). Without spawning Git: this runs
 * on every invocation.
 */
export function launchTaskGraphPath(env: Env, cwd: string): string | null {
  const override = env.LOOM_STATE_PATH;
  if (override !== undefined && override !== "") {
    const path = resolve(cwd, override);
    return existsSync(path) ? path : null;
  }
  const here = join(resolve(cwd), CLAUDE_TASK_GRAPH);
  if (existsSync(here)) return here;
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) {
      const atRoot = join(directory, CLAUDE_TASK_GRAPH);
      return existsSync(atRoot) ? atRoot : null;
    }
    if (dirname(directory) === directory) return null;
  }
}

/** Whether `root` holds a complete copy of `revision`: its marker exists and names it. */
export function isMaterialized(root: string, revision: EngineRevision): boolean {
  try {
    return markerNames(readFileSync(join(root, ENGINE_MATERIALIZATION_MARKER), "utf8"), revision);
  } catch {
    return false;
  }
}

/**
 * Record that a launch used the copy at `root`, at most once per
 * `ENGINE_USE_REFRESH_MS`: the marker's mtime is the copy's last use, which
 * the store's retirement pass reads. Best effort: a failed refresh only
 * shortens the copy's life in the store.
 */
function refreshLastUse(root: string, nowMs: number): void {
  const marker = join(root, ENGINE_MATERIALIZATION_MARKER);
  try {
    if (nowMs - statSync(marker).mtimeMs < ENGINE_USE_REFRESH_MS) return;
    const now = new Date(nowMs);
    utimesSync(marker, now, now);
  } catch {
    // The copy still launches; only its retention clock did not move.
  }
}

/** The pin of the graph at `path`; an unreadable or unparseable graph launches its own engine. */
function readLaunchPin(path: string): ReturnType<typeof launchPinOf> {
  try {
    return launchPinOf(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return launchPinOf(null);
  }
}

/** Which engine the invocation `args` (argv after the script) runs. Total. */
export function resolveEngineLaunch(
  input: Readonly<{ env: Env; cwd: string; ownRoot: string; args: readonly string[]; nowMs?: number }>,
): EngineLaunch {
  const { env, cwd, ownRoot } = input;
  try {
    const harness = harnessOf(env);
    if (harness === "pi") return Object.freeze({ kind: "own" as const, reason: "pi" as const });
    const store = engineStore(env);
    if (!store.ok) return Object.freeze({ kind: "own" as const, reason: "store-unnamed" as const });
    if (store.value.kind === "off") return Object.freeze({ kind: "own" as const, reason: "store-off" as const });
    const invocation = launchInvocationOf(input.args);
    if (invocation === "adoption") return Object.freeze({ kind: "own" as const, reason: "adoption" as const });
    const statePath = launchTaskGraphPath(env, cwd);
    if (statePath === null) return Object.freeze({ kind: "own" as const, reason: "no-graph" as const });
    const target = launchTarget({ harness, store: store.value, invocation, pin: readLaunchPin(statePath), ownRoot });
    if (target.kind === "own") return Object.freeze({ kind: "own" as const, reason: target.reason });
    if (!isMaterialized(target.root, target.revision)) {
      return Object.freeze({ kind: "unmaterialized" as const, revision: target.revision, root: target.root });
    }
    refreshLastUse(target.root, input.nowMs ?? Date.now());
    return Object.freeze({ kind: "materialized" as const, revision: target.revision, root: target.root });
  } catch {
    return Object.freeze({ kind: "own" as const, reason: "no-graph" as const });
  }
}

export { ENGINE_LAUNCHER_ROOT_VARIABLE };

/** The routed CLI module of the package at `root`. */
export const cliMainModule = (root: string): string => join(root, "engine", "src", "cli-main.ts");

/** What the launcher tells the operator when a pinned graph has no copy to run. */
export function unmaterializedNotice(launch: Extract<EngineLaunch, { kind: "unmaterialized" }>): string {
  return `[loom] This TaskGraph is pinned to engine ${launch.revision}, but no materialized copy exists at ${launch.root}; ` +
    "running the plugin checkout, whose writes are refused unless it is that revision. " +
    "`helper orchestration adopt-engine-revision --reason \"<why>\"` re-pins the graph to the running engine and materializes it.";
}
