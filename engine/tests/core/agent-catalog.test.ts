import { describe, expect, it } from "vitest";
import { AGENT_CATALOG, AGENT_POLICIES, type AgentKind } from "../../src/core/model-profiles";
import {
  agentsOfKind,
  ARCH_PANEL_AGENTS,
  IMPL_AGENTS,
  isImplementationAgent,
  isStandaloneReviewAgent,
  PHASE_AGENT_MAP,
  REVIEW_AGENTS,
  REVIEW_PANEL_AGENTS,
  REVIEW_SUB_AGENTS,
  BASE_WAVE_REVIEW_AGENTS,
  isWaveReviewRole,
  ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS,
  waveReviewRoster,
} from "../../src/core/agent-catalog-projections";
import { CONTRACT_SURFACE_ROLES } from "../../src/core/contract-surface-section";
import { OWNER_MAP_ROLES } from "../../src/core/owner-verification/owner-map";
import * as config from "../../src/config";
import { AGENT_REQUIRED_SKILLS } from "../../src/core/orchestration-contract";

/**
 * The Agent Catalog is the single identity source; everything an agent's name
 * used to mean in four separate tables is now a projection. These are golden
 * tests: they pin the exact memberships the pre-catalog literals declared, so
 * the derivation refactor is provably behavior-neutral, and any future catalog
 * edit shows up here as an explicit membership change rather than drift.
 */
describe("Agent Catalog projections match the pre-catalog memberships", () => {
  it("phase agents and their phases", () => {
    expect(PHASE_AGENT_MAP).toEqual(Object.assign(Object.create(null), {
      "brainstorm-agent": "brainstorm",
      "specify-agent": "specify",
      "clarify-agent": "clarify",
      "architecture-agent": "architecture",
      "plan-alignment-agent": "plan-alignment",
      "decompose-agent": "decompose",
    }));
  });

  it("architecture-panel agents", () => {
    expect([...ARCH_PANEL_AGENTS].sort()).toEqual(
      ["arch-designer-agent", "arch-interviewer-agent", "arch-judge-agent"],
    );
  });

  it("implementation agents", () => {
    expect([...IMPL_AGENTS].sort()).toEqual([
      "adr-writer-agent", "code-implementer-agent", "distill-agent", "frontend-agent", "java-test-agent",
      "security-agent", "ts-test-agent",
    ]);
    // ADR-0068: the Distill Task's agent is an implementation agent with the
    // implementation profile and the distill skill, pinned by value.
    expect(AGENT_CATALOG["distill-agent"]).toMatchObject({
      kind: { kind: "impl" }, profile: "implementation", requiredSkill: "distill",
    });
    expect(isImplementationAgent("distill-agent")).toBe(true);
    expect(isImplementationAgent("code-implementer-agent")).toBe(true);
    expect(isImplementationAgent("code-implementer")).toBe(true);
    expect(isImplementationAgent("code-reviewer")).toBe(false);
  });

  it("finding-producing reviewers", () => {
    expect([...REVIEW_SUB_AGENTS].sort()).toEqual([
      "architecture-tech-lead", "code-reviewer", "code-simplifier", "comment-analyzer",
      "pr-test-analyzer", "silent-failure-hunter", "type-design-analyzer",
    ]);
  });

  it("review agents add exactly the spec-check invoker", () => {
    const extra = [...REVIEW_AGENTS].filter((agent) => !REVIEW_SUB_AGENTS.has(agent));
    expect(extra).toEqual(["spec-check-invoker"]);
  });

  it("refutation-panel verifiers", () => {
    expect([...REVIEW_PANEL_AGENTS]).toEqual(["review-verifier-agent"]);
    expect(isStandaloneReviewAgent("code-reviewer")).toBe(true);
    expect(isStandaloneReviewAgent("review-verifier-agent")).toBe(true);
    expect(isStandaloneReviewAgent("code-implementer-agent")).toBe(false);
  });

  it("required skills are the catalog's requiredSkill column", () => {
    for (const { agent, requiredSkill } of AGENT_POLICIES) {
      expect(AGENT_REQUIRED_SKILLS[agent], agent).toBe(requiredSkill);
    }
  });

  // Golden values, not just cross-file consistency: an internally-consistent
  // rename of a reviewer's skill would pass every projection test while
  // silently changing which skill Pi's spawn gate demands.
  it("pins the reviewer/utility skill pairings by value", () => {
    expect(AGENT_CATALOG["architecture-tech-lead"].requiredSkill).toBe("deepen");
    expect(AGENT_CATALOG["code-simplifier"].requiredSkill).toBe("distill");
    expect(AGENT_CATALOG["spec-check-invoker"].requiredSkill).toBe("spec-check");
    expect(AGENT_CATALOG["deepen-agent"].requiredSkill).toBe("deepen");
  });
});

describe("the wave review roster is a selection from the catalog", () => {
  // One import path per symbol: the projections have a single home, so no
  // core module can reach them through config's impure initialization and no
  // second roster object can exist. config re-exporting any of them again would
  // reopen both doors.
  it("config publishes none of the catalog projections", () => {
    for (const name of [
      "ARCH_PANEL_AGENTS", "IMPL_AGENTS", "isReviewAgent", "KNOWN_AGENTS", "PHASE_AGENT_MAP",
      "REVIEW_AGENTS", "REVIEW_PANEL_AGENTS", "REVIEW_SUB_AGENTS", "BASE_WAVE_REVIEW_AGENTS",
      "ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS", "waveReviewRoster", "isWaveReviewRole", "frozenSet",
    ]) expect(Object.keys(config), name).not.toContain(name);
  });

  it("keeps its index-binding order", () => {
    expect(BASE_WAVE_REVIEW_AGENTS).toEqual([
      "code-reviewer", "silent-failure-hunter", "pr-test-analyzer",
      "type-design-analyzer", "comment-analyzer",
    ]);
  });

  // FR-022 / ADR-0047: the architecture-lens roster appends the architecture
  // reviewer LAST, so every base reviewer keeps its index and slot identity.
  it("the architecture-lens roster is the base roster with architecture-tech-lead appended last", () => {
    expect(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS).toEqual([...BASE_WAVE_REVIEW_AGENTS, "architecture-tech-lead"]);
  });

  it.each([
    [{ ownerMap: false, contractSurface: false, testCoverage: "scope-holds-behaviour" }, BASE_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: false, testCoverage: "scope-holds-behaviour" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: false, contractSurface: true, testCoverage: "scope-holds-behaviour" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
    [{ ownerMap: true, contractSurface: true, testCoverage: "scope-holds-behaviour" }, ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS],
  ] as const)("waveReviewRoster(%j) is the architecture-lens roster exactly when some reason holds", (reasons, roster) => {
    expect(waveReviewRoster(reasons)).toBe(roster);
  });

  it("every owner-map role is issued on the architecture-lens roster, so no FR-022 role is dead", () => {
    for (const role of OWNER_MAP_ROLES) {
      expect(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS, role).toContain(role);
    }
  });

  it("every contract-surface role is issued on the architecture-lens roster, so no ADR-0069 role is dead", () => {
    expect([...CONTRACT_SURFACE_ROLES]).toEqual(["type-design-analyzer", "architecture-tech-lead"]);
    for (const role of CONTRACT_SURFACE_ROLES) {
      expect(ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS, role).toContain(role);
    }
  });

  it("selects only reviewer-kind agents", () => {
    for (const agent of ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS) {
      expect(AGENT_CATALOG[agent].kind.kind, agent).toBe("reviewer");
    }
  });

  it("isWaveReviewRole admits exactly the roles some Wave roster names", () => {
    for (const agent of ARCHITECTURE_LENS_WAVE_REVIEW_AGENTS) expect(isWaveReviewRole(agent), agent).toBe(true);
    for (const agent of ["spec-check-invoker", "code-simplifier", "review-verifier-agent", "code-implementer-agent"]) {
      expect(isWaveReviewRole(agent), agent).toBe(false);
    }
  });
});

describe("catalog totality", () => {
  it("every agent has exactly one kind and the kinds partition the catalog", () => {
    const kinds: readonly AgentKind["kind"][] =
      ["phase", "arch-panel", "impl", "reviewer", "spec-check", "review-verifier", "security-verdict", "utility"];
    const total = kinds.reduce((sum, k) => sum + agentsOfKind(k).length, 0);
    expect(total).toBe(AGENT_POLICIES.length);
  });
});
