/**
 * The routing decisions Loom and Pi's `subagent` launcher must both make. The
 * launcher keeps its own resolver and runs a copy of these cases
 * (`pi/extensions/model-routing/routing-contract.json` in the dotfiles
 * repository): change both copies together.
 */
import { describe, expect, it } from "vitest";
import contract from "../fixtures/routing-contract.json";
import { resolveAgentProfile } from "../../src/core/model-profiles";
import { parseModelRef, parseModelRoutingConfig, resolveAgentLaunchBinding, type ModelRef } from "../../src/core/model-routing";

const ref = (raw: string): ModelRef => {
  const parsed = parseModelRef(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};

describe("the routing contract shared with Pi's subagent launcher", () => {
  const config = parseModelRoutingConfig(contract.policy);
  if (!config.ok) throw new Error(config.error.message);
  const served = { "desktop-vllm": { kind: "served" as const, ref: ref(`desktop-vllm/${contract.served["desktop-vllm"]}`) } };

  it.each(contract.cases)("$name", ({ parent, agent, profile, route }) => {
    const catalog = resolveAgentProfile(agent);
    expect(catalog.ok && catalog.value.id).toBe(profile);
    const launch = resolveAgentLaunchBinding(agent, { config: config.value, parentRef: ref(parent), served });
    if (!launch.ok) throw new Error(launch.error.message);
    expect(`${launch.value.effective.provider}/${launch.value.effective.model}`).toBe(route);
  });
});
