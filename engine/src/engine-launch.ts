/**
 * The engine launcher's shell (ADR-0115).
 *
 * Every CLI invocation (each hook, each helper an orchestrator or Agent runs)
 * enters through `cli.ts`, which asks this module which engine to run before
 * loading any other engine module: a TaskGraph pinned to revision R runs the
 * copy of the Loom package the store holds for R, whatever the plugin
 * checkout holds now. The choice is `launchTarget` (pure). This shell reads
 * what the choice needs and nothing else: the governing graph's pin, found
 * by the engine's own State File rule (`locateStateFile`: `LOOM_STATE_PATH`
 * alone when it is set; in an attempt's worktree the State File its record
 * names, ADR-0167; else the canonical path under the working directory, or at
 * the root of the repository holding it, the nearest ancestor with `.git`), and
 * whether the store holds a complete copy.
 *
 * Total, by construction: a fault while choosing is its own outcome,
 * `launch-fault`, which carries its cause for `cli.ts` to print and runs the
 * invocation's own engine. That engine's State File write boundary still
 * refuses a graph pinned to another revision, and the refusal reaches the
 * orchestrator as a note (loom#245). A pinned graph whose copy is missing
 * runs its own engine and says so too. It never runs a third engine.
 *
 * Imports only the pure core, the store observation, the attempt's graph
 * location and node builtins: this
 * module runs from the moving checkout on every invocation, so it is kept
 * small and stable.
 */

import { accessSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  ENGINE_LAUNCHER_ROOT_VARIABLE,
  NO_GRAPH,
  harnessOf,
  launchInvocationOf,
  launchPinOf,
  launchTarget,
  type EngineRevision,
  type LaunchPin,
  type OwnEngineReason,
} from "./core/engine-store";
import { success } from "./core/orchestration-contract/identity";
import { attemptStateFile } from "./attempt-graph-location";
import { locateStateFile, type StateFileProbes } from "./core/state-file-location";
import { engineStore, isMaterialized, refreshLastUse } from "./engine-store-observation";

type Env = Readonly<Record<string, string | undefined>>;

/** The engine an invocation runs. */
export type EngineLaunch =
  | Readonly<{ kind: "own"; reason: OwnEngineReason }>
  /** Choosing failed: the invocation runs its own engine, and `cli.ts` prints the cause. */
  | Readonly<{ kind: "own"; reason: "launch-fault"; cause: string }>
  | Readonly<{ kind: "materialized"; revision: EngineRevision; root: string }>
  /** The graph is pinned, but no complete copy of its revision exists: the invocation runs its own engine. */
  | Readonly<{ kind: "unmaterialized"; revision: EngineRevision; root: string }>;

const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/** Presence as the engine judges it: only ENOENT is absence, so an unreadable State File is never skipped for another. */
function mayExist(path: string): boolean {
  try {
    accessSync(path);
    return true;
  } catch (error) {
    return errnoCode(error) !== "ENOENT";
  }
}

/** The nearest ancestor of `directory` holding `.git` (a directory, or a linked worktree's file). */
function nearestGitRoot(directory: string): string | null {
  for (let current = resolve(directory); ; current = dirname(current)) {
    if (mayExist(join(current, ".git"))) return current;
    if (dirname(current) === current) return null;
  }
}

/** The launcher's probes: no Git process, since this runs on every invocation. */
const LAUNCH_PROBES: StateFileProbes<Error> = Object.freeze({
  isPresent: mayExist,
  attemptStateFileOf: attemptStateFile,
  repositoryRootOf: (directory: string) => success(nearestGitRoot(directory)),
});

/**
 * The State File a Claude Code invocation in `cwd` governs, or null: the
 * engine's rule (`locateStateFile`) over the launcher's probes. The launcher
 * walks `cwd` as given while Git answers the root physically, so through a
 * symlinked ancestor the two may spell the path differently, but they name
 * the same file. `cli.ts` passes `process.cwd()`, which is already physical.
 * Throws when an attempt's graph cannot be named; `resolveEngineLaunch` makes
 * that a `launch-fault`.
 */
export function launchTaskGraphPath(env: Env, cwd: string): string | null {
  const located = locateStateFile(cwd, env, "claude", LAUNCH_PROBES);
  if (!located.ok) throw located.error;
  return located.value;
}

/** The pin of the graph at `path`; an unreadable or unparseable graph launches its own engine. */
function readLaunchPin(path: string): LaunchPin {
  try {
    return launchPinOf(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return launchPinOf(null);
  }
}

/**
 * Which engine the invocation `args` (argv after the script) runs. Total:
 * even the working directory is read inside the choice, so a cwd that is gone
 * is a `launch-fault` too.
 */
export function resolveEngineLaunch(
  input: Readonly<{ env: Env; cwd: () => string; ownRoot: string; args: readonly string[]; nowMs?: number }>,
): EngineLaunch {
  const { env } = input;
  try {
    const target = launchTarget({
      harness: harnessOf(env),
      store: engineStore(env),
      invocation: launchInvocationOf(input.args),
      pin: () => {
        const statePath = launchTaskGraphPath(env, input.cwd());
        return statePath === null ? NO_GRAPH : readLaunchPin(statePath);
      },
      ownRoot: input.ownRoot,
    });
    if (target.kind === "own") return target;
    if (!isMaterialized(target.root, target.revision)) {
      return Object.freeze({ kind: "unmaterialized" as const, revision: target.revision, root: target.root });
    }
    refreshLastUse(target.root, input.nowMs ?? Date.now());
    return Object.freeze({ kind: "materialized" as const, revision: target.revision, root: target.root });
  } catch (error) {
    return Object.freeze({ kind: "own" as const, reason: "launch-fault" as const, cause: error instanceof Error ? error.message : String(error) });
  }
}

export { ENGINE_LAUNCHER_ROOT_VARIABLE };

/** The routed CLI module of the package at `root`. */
export const cliMainModule = (root: string): string => join(root, "engine", "src", "cli-main.ts");

/** What the launcher tells the operator about the engine it chose, or null when there is nothing to say. */
export function launchNotice(launch: EngineLaunch): string | null {
  switch (launch.kind) {
    case "materialized":
      return null;
    case "unmaterialized":
      return `[loom] This TaskGraph is pinned to engine ${launch.revision}, but no materialized copy exists at ${launch.root}; ` +
        "running the plugin checkout, whose writes are refused unless it is that revision. " +
        "`helper orchestration adopt-engine-revision --reason \"<why>\"` re-pins the graph to the running engine and materializes it.";
    case "own":
      return launch.reason === "launch-fault"
        ? `[loom] The engine this invocation's TaskGraph is pinned to could not be chosen (${launch.cause}); ` +
          "running the plugin checkout, whose writes are refused unless it is the pinned revision."
        : null;
    default:
      return assertNever(launch);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}
