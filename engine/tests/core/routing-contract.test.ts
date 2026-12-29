/**
 * The routing decisions Loom and Pi's `subagent` launcher must both make. The
 * launcher keeps its own resolver and runs a copy of these cases
 * (`pi/extensions/model-routing/routing-contract.json` in the dotfiles
 * repository): change both copies together.
 */
import { describe, expect, it } from "vitest";
import contract from "../fixtures/routing-contract.json";
import { NO_BACKEND_OBSERVATION, type BackendOutage } from "../../src/core/backend-availability";
import { issuedCliRefusal } from "../../src/core/cli-backend";
import { resolveAgentPolicy, workKindOf } from "../../src/core/model-profiles";
import { parseSessionBackends, NO_SESSION_BACKENDS, type SessionBackends } from "../../src/core/session-backends";
import {
  parseModelRef,
  parseModelRoutingConfig,
  resolveAgentLaunchBinding,
  type ModelRoutingConfig,
  type ServedModels,
} from "../../src/core/model-routing";
import type { ModelRef } from "../../src/core/model-reference";
import { READY_MACHINE } from "../fixtures/agy-test-env";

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

/** What the launcher is told of an Agent by its definition, and Loom knows from its catalog. */
const expectCatalogEntry = (agent: string, profile: string, work: string): void => {
  const catalog = resolveAgentPolicy(agent);
  if (!catalog.ok) throw new Error(catalog.error.message);
  expect({ profile: catalog.value.profile, work: workKindOf(catalog.value) }).toEqual({ profile, work });
};

/** A case's choice as it stands in the session variable; null is none made. */
const sessionOf = (choice: object | null): SessionBackends => {
  if (choice === null) return NO_SESSION_BACKENDS;
  const session = parseSessionBackends(JSON.stringify(choice));
  expect(session).not.toBe(NO_SESSION_BACKENDS);
  return session;
};

describe("the routing contract shared with Pi's subagent launcher", () => {
  const config = policyOf(contract.policy);

  it.each(contract.cases)("$name", ({ parent, agent, profile, work, route }) => {
    expectCatalogEntry(agent, profile, work);
    const launch = resolveAgentLaunchBinding(agent, {
      config, parentRef: ref(parent), served: servedModels(contract.served), backends: { ...NO_BACKEND_OBSERVATION, machine: READY_MACHINE },
    });
    if (!launch.ok) throw new Error(launch.error.message);
    expect(`${launch.value.effective.provider}/${launch.value.effective.model}`).toBe(route);
  });

  describe("firstAvailable", () => {
    const fallback = policyOf(contract.fallback.policy);

    it.each(contract.fallback.cases)("$name", ({ parent, agent, profile, work, served, logins, outages, session, cliRefusal, route, skipped }) => {
      expectCatalogEntry(agent, profile, work);
      // Loom knows the refusal itself; the launcher is given it.
      expect(issuedCliRefusal(agent) === null).toBe(cliRefusal === null);
      const launch = resolveAgentLaunchBinding(agent, {
        config: fallback,
        parentRef: ref(parent),
        served: servedModels(served),
        backends: { logins: present<boolean>(logins), outages: present<BackendOutage>(outages), session: sessionOf(session), machine: READY_MACHINE },
      });
      expect(launch.ok
        ? { route: `${launch.value.effective.provider}/${launch.value.effective.model}` }
        : { skipped: launch.error.kind === "no-backend-available" ? launch.error.skipped.map(({ entry }) => entry) : launch.error.kind },
      ).toEqual(route === undefined ? { skipped } : { route });
    });

    it.each(contract.invalidTargets)("refuses $name", ({ targets }) => {
      expect(parseModelRoutingConfig({ ...contract.fallback.policy, targets, rules: [] }).ok).toBe(false);
    });

    it.each(contract.validPolicies)("takes a policy with $name", ({ policy }) => {
      expect(parseModelRoutingConfig(policy)).toMatchObject({ ok: true });
    });

    it.each(contract.invalidPolicies)("refuses a policy with $name", ({ policy }) => {
      expect(parseModelRoutingConfig(policy).ok).toBe(false);
    });

    it("lets a target be named parent while no list gives that word a meaning", () => {
      const targets = { parent: { model: "a/b", thinkingLevel: "high" } };
      expect(parseModelRoutingConfig({ ...contract.fallback.policy, targets, rules: [] }).ok).toBe(true);
    });
  });
});
