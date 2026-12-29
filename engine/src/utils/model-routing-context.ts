/**
 * Imperative shell for the model-routing policy: loads the `model-routing.json`
 * config, observes the parent session's model and probes the model each
 * served target this parent can reach is serving, then hands a typed
 * {@link PiRoutingContext} to the pure policy in `core/model-routing.ts`.
 *
 * Fail-closed: a config that is absent simply means one without rules (the
 * declared binding is used, unless the operator chose another with
 * `/backends`); a config that is present but malformed is an error the caller
 * surfaces, and it degrades to "no routing" — a broken policy never silently
 * authorizes inheriting a parent model. A served model that cannot
 * be determined is recorded in the context, and refuses every launch whose
 * deciding rule selects it.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  NO_RULES,
  parseModelRoutingConfig,
  providersToObserve,
  type ModelRoutingConfig,
  type PiRoutingContext,
} from "../core/model-routing";
import { modelRefOf, type ModelRef } from "../core/model-reference";
import { parseSessionBackends, SESSION_BACKENDS_VARIABLE } from "../core/session-backends";
import { piHomeAgentDirectory, resolvePiAgentDirectory } from "../core/pi-agent-directory";
import { observeBackends } from "./backend-observation";
import { describeCause } from "./describe-cause";
import { lstatOrNull } from "./path-presence";
import { LIVE_SERVED_PROBE_PORTS, observeServedModels, type ServedProbePorts } from "./served-model-probe";

/** The default Pi agent directory under the account's home directory. */
export function homeAgentDir(): string {
  return piHomeAgentDirectory(homedir());
}

/** The active Pi agent directory, by the one rule in `core/pi-agent-directory`. */
export function activeAgentDir(): string {
  return resolvePiAgentDirectory(process.env, homedir());
}

export type RoutingConfigLoad =
  | Readonly<{ ok: true; config: ModelRoutingConfig }>
  | Readonly<{ ok: false; error: string }>;

/**
 * Load and parse the routing config from the active agent dir, falling back to
 * the home agent dir; the `subagent` launcher does the same (ADR-0211).
 * Absent → a config without rules.
 * Present but malformed or unreadable → `{ ok: false, error }`, never a
 * fallback to the next candidate.
 */
export function loadModelRoutingConfig(dir: string = activeAgentDir(), homeDir: string = homeAgentDir()): RoutingConfigLoad {
  const candidates = [join(dir, "model-routing.json")];
  if (dir !== homeDir) candidates.push(join(homeDir, "model-routing.json"));
  for (const path of candidates) {
    let source: string;
    try {
      // A link to nothing is a config that was moved, and reading it says so.
      if (lstatOrNull(path) === null) continue;
      source = readFileSync(path, "utf-8");
    } catch (error) {
      return { ok: false, error: `cannot read routing config ${path}: ${describeCause(error)}` };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(source);
    } catch (error) {
      return { ok: false, error: `cannot parse routing config ${path}: ${describeCause(error)}` };
    }
    const parsed = parseModelRoutingConfig(raw);
    if (!parsed.ok) return { ok: false, error: `invalid routing config ${path}: ${parsed.error.message}` };
    return { ok: true, config: parsed.value };
  }
  return { ok: true, config: NO_RULES };
}

/** The parent session's model ref from `PI_PROVIDER`/`PI_MODEL`, or null. */
export function parentModelRefFromEnv(env: NodeJS.ProcessEnv = process.env): ModelRef | null {
  const provider = env.PI_PROVIDER;
  const model = env.PI_MODEL;
  if (typeof provider !== "string" || typeof model !== "string") return null;
  return modelRefOf(provider, model);
}

/**
 * The routing context for a parsed config and parent: the providers of the
 * served targets this parent can reach are probed once, here, with the
 * provider keys `models.json` in `agentDir` declares — so every launch
 * resolved from the context agrees on what each served target stands for. The
 * backends its lists and the session's choice may use are observed here once too.
 */
export function observeRoutingContext(
  config: ModelRoutingConfig | null,
  parentRef: ModelRef | null,
  agentDir: string,
  env: Readonly<Record<string, string | undefined>>,
  ports: ServedProbePorts,
): PiRoutingContext {
  const session = parseSessionBackends(env[SESSION_BACKENDS_VARIABLE]);
  const providers = providersToObserve(config, parentRef, session);
  return Object.freeze({
    config,
    parentRef,
    served: observeServedModels(providers.served, agentDir, env, ports),
    backends: observeBackends(providers.logins, agentDir, env, session),
  });
}

export type BuiltRoutingContext = Readonly<{
  context: PiRoutingContext;
  /** Non-null when a present config was malformed; the context degrades to no routing. */
  configError: string | null;
}>;

/**
 * Build the routing context a render/spawn decision uses. `parentOverride`
 * wins over the env (used by the renderer when the caller knows the parent
 * model explicitly). A malformed config degrades to no routing and reports
 * its error.
 */
export function buildPiRoutingContext(
  env: NodeJS.ProcessEnv = process.env,
  dir: string = activeAgentDir(),
  parentOverride: ModelRef | null = null,
  ports: ServedProbePorts = LIVE_SERVED_PROBE_PORTS,
): BuiltRoutingContext {
  const loaded = loadModelRoutingConfig(dir);
  const context = observeRoutingContext(
    loaded.ok ? loaded.config : null,
    parentOverride ?? parentModelRefFromEnv(env),
    dir,
    env,
    ports,
  );
  return Object.freeze({ context, configError: loaded.ok ? null : loaded.error });
}
