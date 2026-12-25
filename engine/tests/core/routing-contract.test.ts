/**
 * The routing decisions Loom and Pi's `subagent` launcher must both make. The
 * launcher keeps its own resolver and runs a copy of these cases
 * (`pi/extensions/model-routing/routing-contract.json` in the dotfiles
 * repository): change both copies together.
 */
import { describe, expect, it } from "vitest";
import contract from "../fixtures/routing-contract.json";
import type { BackendOutage } from "../../src/core/backend-availability";
import { issuedCliRefusal } from "../../src/core/cli-backend";
import { resolveAgentProfile } from "../../src/core/model-profiles";
import {
  parseModelRef,
  parseModelRoutingConfig,
  resolveAgentLaunchBinding,
  type ModelRef,
  type ModelRoutingConfig,
  type ServedModels,
} from "../../src/core/model-routing";

const ref = (raw: string): ModelRef => {
  const parsed = parseModelRef(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

const policyOf = (raw: unknown): ModelRoutingConfig => {
  const parsed = parseModelRoutingConfig(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

/** What each provider serves in a case: a model id, or null for a server that does not answer. */
const servedModels = (served: Readonly<Record<string, string | null>>): ServedModels =>
  Object.fromEntries(Object.entries(served).map(([provider, model]) => [provider, model === null
    ? { kind: "unknown", cause: { kind: "unreachable", url: "http://h/v1/models", detail: "down" } }
    : { kind: "served", ref: ref(`${provider}/${model}`) }]));

/** A JSON import types a key only some cases hold as possibly undefined; the file itself holds none. */
const present = <T>(record: Readonly<Record<string, T | undefined>>): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(record).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]));

const expectCatalogProfile = (agent: string, profile: string): void => {
  const catalog = resolveAgentProfile(agent);
  expect(catalog.ok && catalog.value.id).toBe(profile);
};

describe("the routing contract shared with Pi's subagent launcher", () => {
  const config = policyOf(contract.policy);

  it.each(contract.cases)("$name", ({ parent, agent, profile, route }) => {
    expectCatalogProfile(agent, profile);
    const launch = resolveAgentLaunchBinding(agent, { config, parentRef: ref(parent), served: servedModels(contract.served) });
    if (!launch.ok) throw new Error(launch.error.message);
    expect(`${launch.value.effective.provider}/${launch.value.effective.model}`).toBe(route);
  });

  describe("firstAvailable", () => {
    const fallback = policyOf(contract.fallback.policy);

    it.each(contract.fallback.cases)("$name", ({ parent, agent, profile, served, logins, outages, session, cliRefusal, route, skipped }) => {
      expectCatalogProfile(agent, profile);
      // Loom knows the refusal itself; the launcher is given it.
      expect(issuedCliRefusal(agent) === null).toBe(cliRefusal === null);
      const launch = resolveAgentLaunchBinding(agent, {
        config: fallback,
        parentRef: ref(parent),
        served: servedModels(served),
        backends: { logins: present<boolean>(logins), outages: present<BackendOutage>(outages), session },
      });
      expect(launch.ok
        ? { route: `${launch.value.effective.provider}/${launch.value.effective.model}` }
        : { skipped: launch.error.kind === "no-backend-available" ? launch.error.skipped.map(({ entry }) => entry) : launch.error.kind },
      ).toEqual(route === undefined ? { skipped } : { route });
    });

    it.each(contract.invalidTargets)("refuses $name", ({ targets }) => {
      expect(parseModelRoutingConfig({ ...contract.fallback.policy, targets, rules: [] }).ok).toBe(false);
    });

    it("lets a target be named parent while no list gives that word a meaning", () => {
      const targets = { parent: { model: "a/b", thinkingLevel: "high" } };
      expect(parseModelRoutingConfig({ ...contract.fallback.policy, targets, rules: [] }).ok).toBe(true);
    });
  });
});
