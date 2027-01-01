/**
 * Optional operator model-routing overrides for native Antigravity CLI (`agy`)
 * Loom sessions (ADR-0233).
 *
 * Layered strictly over the catalog default (`model-profiles.ts`):
 *   agents[agent] -> profiles[profile] -> work[workKind] -> all -> catalog default
 *
 * Pure module: no I/O. `utils/agy-model-routing.ts` reads the optional file
 * (`LOOM_AGY_MODEL_ROUTING` or `~/.gemini/config/loom-model-routing.json`) and
 * passes its text here.
 */

import { assertUniqueJsonKeys } from "./jsonc-text";
import {
  AGY_MODEL_CATALOG,
  isAgyModelDisplayName,
  isWorkKind,
  lowerModelProfile,
  parseAgentName,
  parseLlmProfileId,
  resolveAgentPolicy,
  resolveModelProfile,
  workKindOf,
  type AgyBinding,
  type AgyModelDisplayName,
  type LlmProfileId,
  type LoomAgentName,
  type WorkKind,
} from "./model-profiles";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import { isRecord } from "./plain-record";

/** Default relative path under `$HOME` for `agy` model-routing overrides. */
export const AGY_MODEL_ROUTING_RELATIVE_PATH = ".gemini/config/loom-model-routing.json";
/** Environment variable overriding the `agy` model-routing config file path. */
export const AGY_MODEL_ROUTING_ENV = "LOOM_AGY_MODEL_ROUTING";

export type AgyModelRoutingConfig = Readonly<{
  all: AgyModelDisplayName | null;
  work: Readonly<Partial<Record<WorkKind, AgyModelDisplayName>>>;
  profiles: Readonly<Partial<Record<LlmProfileId, AgyModelDisplayName>>>;
  agents: Readonly<Partial<Record<LoomAgentName, AgyModelDisplayName>>>;
}>;

export const EMPTY_AGY_MODEL_ROUTING: AgyModelRoutingConfig = Object.freeze({
  all: null,
  work: Object.freeze({}),
  profiles: Object.freeze({}),
  agents: Object.freeze({}),
});

const ALLOWED_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "all", "work", "profiles", "agents"]);

function parseModelValue(raw: unknown, label: string): DomainResult<AgyModelDisplayName, string> {
  if (!isAgyModelDisplayName(raw)) {
    return failure(`${label} must be a valid agy model display name (e.g. "Gemini Neon (High)"); received ${JSON.stringify(raw)}`);
  }
  return success(raw);
}

function parseModelMap<K extends string>(
  raw: unknown,
  field: string,
  parseKey: (key: string) => DomainResult<K, string>,
): DomainResult<Readonly<Partial<Record<K, AgyModelDisplayName>>>, string> {
  if (raw === undefined) return success(Object.freeze({}));
  if (!isRecord(raw)) return failure(`${field} must be a JSON object`);
  const out: Partial<Record<K, AgyModelDisplayName>> = {};
  for (const [key, value] of Object.entries(raw)) {
    const parsedKey = parseKey(key);
    if (!parsedKey.ok) return failure(`${field}.${key}: ${parsedKey.error}`);
    const parsedModel = parseModelValue(value, `${field}.${key}`);
    if (!parsedModel.ok) return parsedModel;
    out[parsedKey.value] = parsedModel.value;
  }
  return success(Object.freeze(out));
}

/** Parse the text of one `loom-model-routing.json` file strictly; empty text yields no overrides. */
export function parseAgyModelRoutingConfig(text: string): DomainResult<AgyModelRoutingConfig, string> {
  if (text.trim() === "") return success(EMPTY_AGY_MODEL_ROUTING);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failure("invalid JSON");
  }
  const unique = assertUniqueJsonKeys(text);
  if (!unique.ok) return unique;
  if (!isRecord(parsed)) return failure("root value must be a JSON object");
  const extra = Object.keys(parsed).filter((key) => !ALLOWED_KEYS.has(key));
  if (extra.length > 0) return failure(`unrecognized top-level key(s): ${extra.join(", ")}`);
  if (parsed.schemaVersion !== 1) return failure("schemaVersion must be 1");

  let all: AgyModelDisplayName | null = null;
  if (parsed.all !== undefined) {
    const parsedAll = parseModelValue(parsed.all, "all");
    if (!parsedAll.ok) return parsedAll;
    all = parsedAll.value;
  }
  const work = parseModelMap<WorkKind>(parsed.work, "work", (key) =>
    isWorkKind(key) ? success(key) : failure(`unknown work kind ${JSON.stringify(key)}`),
  );
  if (!work.ok) return work;
  const profiles = parseModelMap<LlmProfileId>(parsed.profiles, "profiles", (key) => {
    const p = parseLlmProfileId(key);
    return p.ok ? success(p.value) : failure(p.error.message);
  });
  if (!profiles.ok) return profiles;
  const agents = parseModelMap<LoomAgentName>(parsed.agents, "agents", (key) => {
    const a = parseAgentName(key);
    return a.ok && a.value === key ? success(a.value) : failure(`unknown Loom agent ${JSON.stringify(key)}`);
  });
  if (!agents.ok) return agents;

  return success(Object.freeze({ all, work: work.value, profiles: profiles.value, agents: agents.value }));
}

/** Resolve the effective `agy` binding for a Loom agent under optional operator overrides. */
export function resolveEffectiveAgyBinding(
  agent: unknown,
  config: AgyModelRoutingConfig = EMPTY_AGY_MODEL_ROUTING,
): DomainResult<AgyBinding, string> {
  const policy = resolveAgentPolicy(agent);
  if (!policy.ok) return failure(policy.error.message);
  const profile = resolveModelProfile(policy.value.profile);
  if (!profile.ok) return failure(profile.error.message);
  const override =
    config.agents[policy.value.agent] ??
    config.profiles[policy.value.profile] ??
    config.work[workKindOf(policy.value)] ??
    config.all;
  if (override === null || override === undefined) {
    return success(lowerModelProfile(profile.value, "agy"));
  }
  return success(Object.freeze({
    harness: "agy" as const,
    model: override,
    modelId: AGY_MODEL_CATALOG[override],
  }));
}
