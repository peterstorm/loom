/**
 * The engine store (ADR-0115): where a pinned TaskGraph's engine lives.
 *
 * Population pins a TaskGraph to the content-addressed revision of the engine
 * that populated it (`engine-revision-pin.ts`). The plugin path is a moving
 * checkout, so a pin alone only refuses the writes of a moved engine; it
 * cannot run the pinned one. The store keeps one materialized copy of the
 * Loom package per revision, `<store>/<64 hex>`, and the CLI's launcher runs
 * the copy a graph is pinned to. A pull in the checkout then reaches only new
 * orchestrations and those that adopt.
 *
 * Pure: the store's location from the environment, its layout, the launch
 * choice, and which entries a retirement pass removes.
 */

import type { DomainResult } from "./orchestration-contract";
import { isEngineRevision } from "./engine-revision-pin";
import type { EngineRevision } from "../types";

export type { EngineRevision };

const freeze = Object.freeze;

/** Names the store's directory, or `off` to run the plugin checkout for every graph. */
export const ENGINE_STORE_VARIABLE = "LOOM_ENGINE_STORE";
export const ENGINE_STORE_OFF = "off";

/**
 * The package root whose `cli.ts` an invocation entered, which the launcher
 * publishes before it loads the engine it chose. A materialized copy prints
 * its adoption command against it: adopting moves a graph to the engine the
 * command is invoked from, which is the plugin checkout, never the copy.
 */
export const ENGINE_LAUNCHER_ROOT_VARIABLE = "LOOM_ENGINE_LAUNCHER_ROOT";

/** The file a complete materialization holds, naming its revision. It is written last. */
export const ENGINE_MATERIALIZATION_MARKER = ".loom-engine-revision";

/** A copy no launch used for this long is removed by the next materialization. */
export const ENGINE_RETENTION_MS = 14 * 24 * 60 * 60_000;
/** A staging directory this old belongs to a materialization that died. */
export const ENGINE_STAGING_ABANDON_MS = 60 * 60_000;
/** A launch refreshes its copy's last use at most this often. */
export const ENGINE_USE_REFRESH_MS = 60 * 60_000;

/** The store, or `off`. */
export type EngineStore = Readonly<{ kind: "off" }> | Readonly<{ kind: "at"; root: string }>;

const isAbsolute = (path: string): boolean => path.startsWith("/");
const withoutTrailingSlash = (path: string): string => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/**
 * The store `env` names: `LOOM_ENGINE_STORE` (an absolute path, or `off`),
 * else `$XDG_CACHE_HOME/loom/engines` when that is absolute, else
 * `<home>/.cache/loom/engines`. A relative path names no one directory, so
 * it is refused rather than resolved against whatever the cwd is.
 */
export function engineStoreFrom(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): DomainResult<EngineStore, string> {
  const named = env[ENGINE_STORE_VARIABLE];
  if (named !== undefined && named !== "") {
    if (named === ENGINE_STORE_OFF) return { ok: true, value: freeze({ kind: "off" as const }) };
    return isAbsolute(named)
      ? { ok: true, value: freeze({ kind: "at" as const, root: withoutTrailingSlash(named) }) }
      : { ok: false, error: `${ENGINE_STORE_VARIABLE}=${JSON.stringify(named)} is neither an absolute path nor ${ENGINE_STORE_OFF}` };
  }
  const cache = env.XDG_CACHE_HOME;
  if (cache !== undefined && isAbsolute(cache)) {
    return { ok: true, value: freeze({ kind: "at" as const, root: `${withoutTrailingSlash(cache)}/loom/engines` }) };
  }
  return isAbsolute(home)
    ? { ok: true, value: freeze({ kind: "at" as const, root: `${withoutTrailingSlash(home)}/.cache/loom/engines` }) }
    : { ok: false, error: `the home directory ${JSON.stringify(home)} is not absolute, so the engine store has no location` };
}

/** The 64 hex digits of a revision: its directory name in the store. */
export const revisionDirectoryName = (revision: EngineRevision): string => revision.slice("sha256:".length);

/** Where `revision`'s copy of the Loom package lives in the store at `storeRoot`. */
export const materializedEngineRoot = (storeRoot: string, revision: EngineRevision): string =>
  `${storeRoot}/${revisionDirectoryName(revision)}`;

/** The marker's bytes for `revision`. */
export const materializationMarkerText = (revision: EngineRevision): string => `${revision}\n`;

/** Whether a marker's text names `revision`: the copy beside it is complete and is that revision. */
export const markerNames = (text: string, revision: EngineRevision): boolean => text.trim() === revision;

/** What the launcher reads of a TaskGraph: none governs the invocation, or the revision it is pinned to, if any. */
export type LaunchPin =
  | Readonly<{ kind: "no-graph" }>
  | Readonly<{ kind: "unpinned" }>
  | Readonly<{ kind: "pinned"; revision: EngineRevision }>;

const UNPINNED: LaunchPin = freeze({ kind: "unpinned" as const });
export const NO_GRAPH: LaunchPin = freeze({ kind: "no-graph" as const });

/**
 * The pin of a State File's parsed JSON. Self-hosted, absent and malformed
 * pins all launch the running engine: a self-hosted graph is the engine
 * package itself, and a malformed one is refused, visibly, by that engine's
 * own State File parser.
 */
export function launchPinOf(graph: unknown): LaunchPin {
  if (typeof graph !== "object" || graph === null) return UNPINNED;
  const pin = (graph as { engine_revision?: unknown }).engine_revision;
  if (typeof pin !== "object" || pin === null) return UNPINNED;
  const { kind, revision } = pin as { kind?: unknown; revision?: unknown };
  return kind === "pinned" && isEngineRevision(revision) ? freeze({ kind: "pinned" as const, revision }) : UNPINNED;
}

/**
 * What an invocation asks for, as far as the launch choice cares: adopting
 * an engine revision, or anything else.
 */
export type LaunchInvocation = "adoption" | "ordinary";

/** The invocation `args` (argv after the script) name. */
export const launchInvocationOf = (args: readonly string[]): LaunchInvocation =>
  args[0] === "helper" && args[1] === "orchestration" && args[2] === "adopt-engine-revision" ? "adoption" : "ordinary";

/** Why an invocation runs the engine it was started from. */
export type OwnEngineReason =
  | "pi"
  | "store-unnamed"
  | "store-off"
  | "adoption"
  | "no-graph"
  | "unpinned"
  | "is-pinned-copy";

/** Which engine an invocation runs: its own, or the copy of the revision its graph is pinned to. */
export type LaunchTarget =
  | Readonly<{ kind: "own"; reason: OwnEngineReason }>
  | Readonly<{ kind: "pinned"; revision: EngineRevision; root: string }>;

const own = (reason: OwnEngineReason): LaunchTarget => freeze({ kind: "own" as const, reason });

/**
 * The launch choice, every reason in one place. Pi runs the engine its
 * extension loaded in process (its CLI handshake binds the package root), so
 * it is never redirected. A store that cannot be named, or is switched off,
 * runs the invocation's own engine. An adoption moves the graph to the engine
 * it was invoked from, so it runs that one. With no governing graph or no pin
 * the invocation runs its own engine; so does the pinned copy itself.
 * Otherwise it runs the pinned copy, if the shell finds it materialized.
 *
 * `pin` is read only once every reason before it has passed, so Pi, a store
 * that is unnamed or off, and an adoption never read a State File.
 */
export function launchTarget(input: Readonly<{
  harness: "claude" | "pi";
  store: DomainResult<EngineStore, string>;
  invocation: LaunchInvocation;
  pin: () => LaunchPin;
  ownRoot: string;
}>): LaunchTarget {
  if (input.harness === "pi") return own("pi");
  if (!input.store.ok) return own("store-unnamed");
  const store = input.store.value;
  if (store.kind === "off") return own("store-off");
  if (input.invocation === "adoption") return own("adoption");
  const pin = input.pin();
  switch (pin.kind) {
    case "no-graph":
      return own("no-graph");
    case "unpinned":
      return own("unpinned");
    case "pinned": {
      const root = materializedEngineRoot(store.root, pin.revision);
      return root === input.ownRoot ? own("is-pinned-copy") : freeze({ kind: "pinned" as const, revision: pin.revision, root });
    }
    default:
      return assertNever(pin);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}

/** The harness `env` belongs to, by the same signals the engine's config reads. */
export const harnessOf = (env: Readonly<Record<string, string | undefined>>): "claude" | "pi" =>
  env.PI_CODING_AGENT || env.PI_CODING_AGENT_DIR ? "pi" : "claude";

/** A staging directory's name: never a revision's, so a launch can never select it. */
export const stagingDirectoryName = (revision: EngineRevision, pid: number, nonce: string): string =>
  `.staging-${revisionDirectoryName(revision)}-${pid}-${nonce}`;

const REVISION_DIRECTORY = /^[0-9a-f]{64}$/u;
const STAGING_DIRECTORY = /^\.staging-[0-9a-f]{64}-/u;

/** One store entry as the retirement pass sees it: its name and when it was last used. */
export type StoreEntry = Readonly<{ name: string; lastUsedMs: number }>;

/**
 * The entries a retirement pass removes: copies no launch used within
 * `ENGINE_RETENTION_MS`, except those in `keep`, and staging directories
 * older than `ENGINE_STAGING_ABANDON_MS`. Anything else in the store is not
 * Loom's to remove.
 */
export function retiredStoreEntries(
  entries: readonly StoreEntry[],
  nowMs: number,
  keep: ReadonlySet<string>,
): readonly string[] {
  return entries
    .filter(({ name, lastUsedMs }) =>
      (REVISION_DIRECTORY.test(name) && !keep.has(name) && nowMs - lastUsedMs > ENGINE_RETENTION_MS) ||
      (STAGING_DIRECTORY.test(name) && nowMs - lastUsedMs > ENGINE_STAGING_ABANDON_MS))
    .map(({ name }) => name);
}
