import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import advancePhaseHandler from "../../../src/handlers/subagent-stop/advance-phase";
import {
  DECOMPOSE_AWAITS_POPULATION,
  applyEligiblePhaseTransition,
  decidePhaseResult,
  notReadyDiagnostic,
  countMarkers,
  isPhaseResultEligible,
  observePhaseTransition,
  type PhaseTransitionResolution,
} from "../../../src/handlers/helpers/phase-end-judgement";
import { parseSpecArtifactDirectory } from "../../../src/core/phase-artifact-paths";
import { findFile } from "../../../src/utils/find-file";
import { PHASE_ORDER, SUBAGENT_DIR } from "../../../src/config";
import { CLARIFY_THRESHOLD } from "../../../src/core/phase-policy";
import { ARCH_PANEL_AGENTS, PHASE_AGENT_MAP } from "../../../src/core/agent-catalog-projections";
import { stripNamespace } from "../../../src/utils/strip-namespace";
import type { Phase, TaskGraph } from "../../../src/types";
import { StateManager } from "../../../src/state-manager";
import { readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { MISSING_DEPENDS_ON, finalAssistantText, handedBackText, singleTaskPayload } from "../../fixtures/decompose-capture";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import { decomposeReplyOf, renderDecomposeRetryBlock } from "../../../src/core/decompose-capture";
import type { JsonValue } from "../../../src/core/review-packet";
import { CANONICAL_SPEC, specWithMarkers } from "../../fixtures/spec-index-fixture";

/** Minimal TaskGraph for transition tests */
function mkState(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return {
    current_phase: "init",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: [],
    wave_gates: {},
    ...overrides,
  };
}

// ── countMarkers ──────────────────────────────────────────────────

describe("countMarkers", () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = canonicalTempDir("loom-cm-"); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it("counts NEEDS CLARIFICATION markers", () => {
    const f = join(tmpDir, "spec.md");
    writeFileSync(f, "FR-1\n[NEEDS CLARIFICATION] auth?\nFR-2\n[NEEDS CLARIFICATION] rate limit?\n[NEEDS CLARIFICATION] timeout?");
    expect(countMarkers(f, tmpDir)).toBe(3);
  });

  it("returns 0 for clean file", () => {
    const f = join(tmpDir, "spec.md");
    writeFileSync(f, "All clear.");
    expect(countMarkers(f, tmpDir)).toBe(0);
  });

  it("fails closed for a missing marker artifact", () => {
    expect(() => countMarkers(join(tmpDir, "nope.md"), tmpDir)).toThrow(/cannot read phase artifact/);
  });

  it("returns 0 for empty file", () => {
    const f = join(tmpDir, "e.md");
    writeFileSync(f, "");
    expect(countMarkers(f, tmpDir)).toBe(0);
  });
});

// ── findFile ──────────────────────────────────────────────────────

describe("findFile", () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = canonicalTempDir("loom-ff-"); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it("finds file in top directory", () => {
    writeFileSync(join(tmpDir, "brainstorm.md"), "x");
    expect(findFile(tmpDir, "brainstorm.md")).toBe(join(tmpDir, "brainstorm.md"));
  });

  it("finds file in nested directory", () => {
    const nested = join(tmpDir, "sub", "deep");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "spec.md"), "x");
    expect(findFile(tmpDir, "spec.md")).toBe(join(nested, "spec.md"));
  });

  it("returns null for missing file", () => {
    expect(findFile(tmpDir, "nope.md")).toBeNull();
  });

  it("returns null for missing directory", () => {
    expect(findFile(join(tmpDir, "nope"), "f.md")).toBeNull();
  });
});

// ── phase result eligibility ─────────────────────────────────────

describe("isPhaseResultEligible", () => {
  it("accepts every exact active-Phase completion and the initial brainstorm handoff", () => {
    for (const phase of PHASE_ORDER) {
      expect(isPhaseResultEligible(phase, phase)).toBe(true);
    }
    expect(isPhaseResultEligible("init", "brainstorm")).toBe(true);
  });

  it("rejects every other stale or future completion", () => {
    for (const currentPhase of PHASE_ORDER) {
      for (const completedPhase of PHASE_ORDER) {
        if (currentPhase === completedPhase ||
            (currentPhase === "init" && completedPhase === "brainstorm")) continue;
        expect(isPhaseResultEligible(currentPhase, completedPhase)).toBe(false);
      }
    }
  });
});

describe("applyEligiblePhaseTransition", () => {
  it("returns the identical aggregate when a concurrent completion already advanced the Phase", () => {
    const state = mkState({ current_phase: "architecture" });

    const stale = applyEligiblePhaseTransition(
      state,
      "specify",
      { nextPhase: "architecture", artifact: ".claude/specs/feature/spec.md" },
      "2026-08-31T00:00:00.000Z",
    );

    expect(stale).toBe(state);
  });

  it("immutably applies an eligible transition", () => {
    const state = mkState({ current_phase: "specify" });

    const next = applyEligiblePhaseTransition(
      state,
      "specify",
      { nextPhase: "architecture", artifact: ".claude/specs/feature/spec.md", skipClarify: true },
      "2026-08-31T00:00:00.000Z",
    );

    expect(next).not.toBe(state);
    expect(state.current_phase).toBe("specify");
    expect(next).toMatchObject({
      current_phase: "architecture",
      phase_artifacts: { specify: ".claude/specs/feature/spec.md" },
      skipped_phases: ["clarify"],
      updated_at: "2026-08-31T00:00:00.000Z",
    });
  });

  it("promotes an architecture fallback to current Plan authority atomically", () => {
    const missing = ".claude/plans/missing.md";
    const selected = ".claude/plans/2026-09-22-selected.md";
    const state = mkState({ current_phase: "architecture", plan_file: missing });

    const next = applyEligiblePhaseTransition(
      state,
      "architecture",
      { nextPhase: "plan-alignment", artifact: selected },
      "2026-09-22T00:00:00.000Z",
    );

    expect(state.plan_file).toBe(missing);
    expect(next).toMatchObject({
      current_phase: "plan-alignment",
      plan_file: selected,
      phase_artifacts: { architecture: selected },
    });
  });
});

describe("decidePhaseResult — the one policy both SubagentStop shells apply", () => {
  it.each<readonly [string, PhaseTransitionResolution, ReturnType<typeof decidePhaseResult>]>([
    [
      "a ready transition advances",
      { kind: "ready", nextPhase: "specify", artifact: "brainstorm.md" },
      { kind: "advance", transition: { kind: "ready", nextPhase: "specify", artifact: "brainstorm.md" } },
    ],
    [
      "a not-ready transition refuses the result",
      { kind: "not-ready", reason: "brainstorm.md was not found" },
      { kind: "refuse", reason: "brainstorm.md was not found" },
    ],
    [
      "a defective artifact refuses the result, as one its agent can repair",
      { kind: "defective", reason: "INV1: missing '**Tier:**'" },
      { kind: "refuse-artifact", reason: "INV1: missing '**Tier:**'" },
    ],
    [
      "a decompose result awaiting population is only a note",
      { kind: "awaits-population", reason: DECOMPOSE_AWAITS_POPULATION },
      { kind: "note", reason: DECOMPOSE_AWAITS_POPULATION },
    ],
  ])("%s", (_name, resolution, decision) => {
    expect(decidePhaseResult(resolution)).toEqual(decision);
  });

  it("words a refusal once, for whichever subject each shell names", () => {
    expect(notReadyDiagnostic("brainstorm", "brainstorm.md was not found"))
      .toBe("brainstorm completed but phase transition is not ready: brainstorm.md was not found");
    expect(notReadyDiagnostic("specify-agent", "no readable spec.md"))
      .toBe("specify-agent completed but phase transition is not ready: no readable spec.md");
  });
});

// ── phase transitions (production parse-and-observe) ─────────────────────────────────────────────

/**
 * The retired cwd-defaulted compatibility shell's parse-and-observe sequence,
 * bound to an EXPLICIT project boundary: production callers pass the root
 * derived from the TaskGraph's own location, so the tests drive exactly that
 * path instead of any ambient-cwd spelling.
 */
const makeTransitionResolver = (baseDir: () => string) =>
  (completedPhase: Phase, state: TaskGraph): PhaseTransitionResolution => {
    const parsedSpecDir = parseSpecArtifactDirectory(state.spec_dir);
    return parsedSpecDir.ok
      ? observePhaseTransition(completedPhase, state, parsedSpecDir.value, baseDir(), { kind: "not-observed" }).resolution
      : { kind: "not-ready", reason: parsedSpecDir.message };
  };

describe("phase transitions", () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = canonicalTempDir("loom-rt-");
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const resolveTransition = makeTransitionResolver(() => tmpDir);

  // ── brainstorm ──

  it("brainstorm → specify when brainstorm.md exists", () => {
    const dir = join(tmpDir, ".claude", "specs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "brainstorm.md"), "ideas");

    const r = resolveTransition("brainstorm", mkState());
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("specify");
  });

  it("brainstorm reports the missing artifact", () => {
    expect(resolveTransition("brainstorm", mkState())).toEqual({
      kind: "not-ready",
      reason: expect.stringContaining("brainstorm.md was not found"),
    });
  });

  // ── specify ──

  it("specify → architecture when markers ≤ threshold (skip clarify)", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, specWithMarkers(CLARIFY_THRESHOLD));

    const r = resolveTransition("specify", mkState({ spec_file: specFile }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("architecture");
    expect(r!.skipClarify).toBe(true);
  });

  it("specify → clarify when markers > threshold", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, specWithMarkers(CLARIFY_THRESHOLD + 1));

    const r = resolveTransition("specify", mkState({ spec_file: specFile }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("clarify");
    expect(r!.skipClarify).toBeUndefined();
  });

  it("specify reports absent spec authority", () => {
    expect(resolveTransition("specify", mkState())).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("no readable spec.md"),
    });
  });

  it("specify reports a missing spec artifact", () => {
    expect(resolveTransition("specify", mkState({ spec_file: join(tmpDir, ".claude/specs/nope.md") }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("recorded spec_file"),
    });
  });

  it("surfaces an unreadable spec instead of advancing to clarify", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    symlinkSync(specFile, specFile);

    expect(() => resolveTransition("specify", mkState({ spec_file: specFile })))
      .toThrow(/cannot access phase artifact/);
  });

  it("refuses a project-local spec symlink whose target is outside the project", () => {
    const externalRoot = canonicalTempDir("loom-external-spec-");
    const externalSpec = join(externalRoot, "spec.md");
    const localSpec = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(externalSpec, "external authority");
    symlinkSync(externalSpec, localSpec);
    try {
      expect(() => resolveTransition("specify", mkState({ spec_file: localSpec })))
        .toThrow(/cannot access phase artifact/);
    } finally {
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });

  it("specify reports an out-of-scope spec artifact without falling back", () => {
    const f = join(tmpDir, "random.md");
    const fallback = join(tmpDir, ".claude", "specs", "fallback", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "fallback"), { recursive: true });
    writeFileSync(f, "corrupt authority");
    writeFileSync(fallback, "fallback must not hide corruption");
    expect(resolveTransition("specify", mkState({ spec_file: f }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("outside run spec_dir"),
    });
  });

  it("specify with exactly CLARIFY_THRESHOLD markers → architecture", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, specWithMarkers(CLARIFY_THRESHOLD));

    const r = resolveTransition("specify", mkState({ spec_file: specFile }));
    expect(r!.nextPhase).toBe("architecture");
  });

  it("specify with 0 markers → architecture (skip clarify)", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, CANONICAL_SPEC);

    const r = resolveTransition("specify", mkState({ spec_file: specFile }));
    expect(r!.nextPhase).toBe("architecture");
    expect(r!.skipClarify).toBe(true);
  });

  // ── clarify ──

  it("clarify → architecture when all markers resolved (0 remaining)", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, CANONICAL_SPEC);

    const r = resolveTransition("clarify", mkState({ spec_file: specFile }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("architecture");
  });

  it("clarify reports markers still remaining (even below trigger threshold)", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, specWithMarkers(CLARIFY_THRESHOLD));

    expect(resolveTransition("clarify", mkState({ spec_file: specFile }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("NEEDS CLARIFICATION marker(s) remain unresolved"),
    });
  });

  it("clarify reports markers above threshold", () => {
    const specFile = join(tmpDir, ".claude", "specs", "feat", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "feat"), { recursive: true });
    writeFileSync(specFile, specWithMarkers(CLARIFY_THRESHOLD + 1));

    expect(resolveTransition("clarify", mkState({ spec_file: specFile }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("NEEDS CLARIFICATION marker(s) remain unresolved"),
    });
  });

  it("clarify reports a missing spec artifact", () => {
    expect(resolveTransition("clarify", mkState())).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("no readable spec.md"),
    });
  });

  // ── architecture ──

  it("architecture → plan-alignment (normal flow, plan-alignment not skipped)", () => {
    const planFile = join(tmpDir, ".claude", "plans", "plan.md");
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(planFile, "plan");

    const r = resolveTransition("architecture", mkState({ plan_file: planFile }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("plan-alignment");
    expect(r!.artifact).toBe(planFile);
  });

  it("architecture → decompose when plan-alignment in skipped_phases", () => {
    const planFile = join(tmpDir, ".claude", "plans", "plan.md");
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(planFile, "plan");

    const r = resolveTransition("architecture", mkState({ plan_file: planFile, skipped_phases: ["plan-alignment"] }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("decompose");
    expect(r!.artifact).toBe(planFile);
  });

  it("architecture reports an out-of-scope plan", () => {
    const f = join(tmpDir, "plan.md");
    writeFileSync(f, "plan");
    expect(resolveTransition("architecture", mkState({ plan_file: f }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("is outside"),
    });
  });

  it("architecture reports a missing plan", () => {
    expect(resolveTransition("architecture", mkState())).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("no readable plan artifact"),
    });
  });

  it("surfaces an unreadable plan instead of treating it as missing", () => {
    const planFile = join(tmpDir, ".claude", "plans", "loop.md");
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    symlinkSync(planFile, planFile);

    expect(() => resolveTransition("architecture", mkState({ plan_file: planFile })))
      .toThrow(/cannot access phase artifact/);
  });

  it("refuses a Plan reached through a symlinked ancestor", () => {
    const externalRoot = canonicalTempDir("loom-external-plan-");
    writeFileSync(join(externalRoot, "plan.md"), "external authority");
    mkdirSync(join(tmpDir, ".claude"), { recursive: true });
    symlinkSync(externalRoot, join(tmpDir, ".claude", "plans"));
    try {
      expect(() => resolveTransition(
        "architecture",
        mkState({ plan_file: ".claude/plans/plan.md" }),
      )).toThrow(/cannot access phase artifact/);
    } finally {
      rmSync(externalRoot, { recursive: true, force: true });
    }
  });

  it("refuses a readable directory at the slug Plan path", () => {
    const specDir = ".claude/specs/2026-07-16-feature";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "plans", "2026-07-16-feature.md"), { recursive: true });

    expect(resolveTransition("architecture", mkState({ spec_dir: specDir, plan_file: null }))).toEqual({
      kind: "not-ready",
      reason: "no readable plan artifact is available inside .claude/plans " +
        "(expected .claude/plans/2026-07-16-feature.md, or a plan the architecture agent wrote)",
    });
  });

  it("adopts the slug Plan with no recorded plan_file", () => {
    const specDir = ".claude/specs/2026-07-16-feature";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "plans", "2026-07-16-feature.md"), "plan");

    expect(resolveTransition("architecture", mkState({ spec_dir: specDir, plan_file: null }))).toEqual({
      kind: "ready",
      nextPhase: "plan-alignment",
      artifact: ".claude/plans/2026-07-16-feature.md",
    });
  });

  // An architecture agent's first stop only handed back interview questions,
  // before any plan existed. The sole same-day plan on disk belonged to an
  // unrelated review, and adopting it advanced the phase and pinned it as
  // plan_file, which population then trusted over the decompose payload.
  it("never adopts another run's same-day Plan, so a stop before the plan exists does not advance", () => {
    const specDir = ".claude/specs/2026-07-16-feature";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "plans", "2026-07-16-pr99-remediation.md"), "someone else's plan");

    expect(resolveTransition("architecture", mkState({ spec_dir: specDir, plan_file: null }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("expected .claude/plans/2026-07-16-feature.md"),
    });
  });

  it("picks the slug Plan among other same-day Plans instead of refusing as ambiguous", () => {
    const specDir = ".claude/specs/2026-07-16-feature";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "plans", "2026-07-16-alpha.md"), "plan alpha");
    writeFileSync(join(tmpDir, ".claude", "plans", "2026-07-16-feature.md"), "this run's plan");

    expect(resolveTransition("architecture", mkState({ spec_dir: specDir, plan_file: null }))).toEqual({
      kind: "ready",
      nextPhase: "plan-alignment",
      artifact: ".claude/plans/2026-07-16-feature.md",
    });
  });

  // ── plan-alignment ──

  it("plan-alignment → decompose when gap report exists in spec_dir", () => {
    const specDir = ".claude/specs";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    const gapReport = join(tmpDir, specDir, "plan-alignment.md");
    writeFileSync(gapReport, "gap report");

    const r = resolveTransition("plan-alignment", mkState({ spec_dir: specDir }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("decompose");
    expect(r!.artifact).toBe(`${specDir}/plan-alignment.md`);
  });

  it("plan-alignment reports a missing gap report", () => {
    const specDir = ".claude/specs";
    mkdirSync(join(tmpDir, specDir), { recursive: true });

    expect(resolveTransition("plan-alignment", mkState({ spec_dir: specDir }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("plan-alignment.md was not found"),
    });
  });

  it("plan-alignment rejects an out-of-scope spec directory before discovery", () => {
    expect(resolveTransition("plan-alignment", mkState({ spec_dir: join(tmpDir, "nonexistent") }))).toMatchObject({
      kind: "not-ready",
      reason: expect.stringContaining("spec_dir"),
    });
  });

  it("plan-alignment → decompose using default spec_dir when spec_dir is null", () => {
    // Uses .claude/specs relative to cwd (tmpDir after chdir in beforeEach)
    const specDir = join(tmpDir, ".claude", "specs");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(join(specDir, "plan-alignment.md"), "gap");

    const r = resolveTransition("plan-alignment", mkState({ spec_dir: null }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("decompose");
  });

  it("plan-alignment → decompose when gap report in nested subdir of spec_dir", () => {
    const specDir = ".claude/specs";
    const nested = join(tmpDir, specDir, "feat");
    mkdirSync(nested, { recursive: true });
    const gapReport = join(nested, "plan-alignment.md");
    writeFileSync(gapReport, "nested gap");

    const r = resolveTransition("plan-alignment", mkState({ spec_dir: specDir }));
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("decompose");
    expect(r!.artifact).toBe(`${specDir}/feat/plan-alignment.md`);
  });

  // ── loop-back: architecture re-run routes to plan-alignment again ──

  it("loop-back: architecture re-completes after plan-alignment started → routes to plan-alignment", () => {
    // Simulate: user ran architecture, got to plan-alignment, then re-ran architecture
    // (orchestrator reset current_phase back to "architecture").
    // The architecture case should fire again and route to plan-alignment.
    const planFile = join(tmpDir, ".claude", "plans", "plan.md");
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(planFile, "updated plan");

    const state = mkState({
      plan_file: planFile,
      current_phase: "architecture", // reset by orchestrator
      skipped_phases: [],            // plan-alignment NOT skipped
    });

    const r = resolveTransition("architecture", state);
    expect(r).not.toBeNull();
    expect(r!.nextPhase).toBe("plan-alignment");
  });

  // ── decompose ──

  it("decompose awaits population instead of advancing to an empty execute (issue #50 Gap 1)", () => {
    expect(resolveTransition("decompose", mkState({ current_phase: "decompose" }))).toEqual({
      kind: "awaits-population",
      reason: DECOMPOSE_AWAITS_POPULATION,
    });
  });

  // ── terminal / no-op phases ──

  it("execute reports its terminal state", () => {
    expect(resolveTransition("execute", mkState())).toEqual({
      kind: "not-ready",
      reason: "execute is terminal and has no next phase",
    });
  });

  it("init reports that no completed transition exists", () => {
    expect(resolveTransition("init", mkState())).toEqual({
      kind: "not-ready",
      reason: "init has no completed phase transition",
    });
  });
});

// ── panel agents: advance-phase must ignore them (design constraint 2) ────────

describe("panel agents — advance-phase passthrough (never mutates phase)", () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = canonicalTempDir("loom-panel-");
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const resolveTransition = makeTransitionResolver(() => tmpDir);

  it("panel agents are not PHASE_AGENT_MAP members — handler short-circuits before the phase transition", () => {
    // advance-phase looks up `PHASE_AGENT_MAP[stripNamespace(agent_type)]`
    // and returns passthrough on undefined. Panel agents must miss this map, or
    // their SubagentStop would run the transition observer and could advance the phase.
    for (const agent of ARCH_PANEL_AGENTS) {
      expect(PHASE_AGENT_MAP[stripNamespace(agent)]).toBeUndefined();
      expect(PHASE_AGENT_MAP[stripNamespace(`loom:${agent}`)]).toBeUndefined();
    }
  });

  it("a stale same-day plan cannot advance the phase mid-panel even if a panel agent reached the architecture case", () => {
    // Design constraint 2's hazard: a stale same-day plan sits in .claude/plans/
    // while a designer or judge completes mid-panel. Two independent guards now
    // hold: panel agents miss PHASE_AGENT_MAP, and the architecture case adopts
    // only the run's own slug plan, never a same-day file.
    const specDir = ".claude/specs/2026-07-16-feat";
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "plans"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "plans", "2026-07-16-stale.md"), "stale plan");

    const state = mkState({ current_phase: "architecture", spec_dir: specDir, plan_file: null });

    expect(resolveTransition("architecture", state)).toMatchObject({ kind: "not-ready" });
    for (const agent of ARCH_PANEL_AGENTS) {
      expect(PHASE_AGENT_MAP[stripNamespace(agent)]).toBeUndefined();
    }
  });

  const withPhaseState = async (
    session: string,
    state: TaskGraph,
    run: () => Promise<void>,
  ): Promise<void> => {
    const statePath = join(tmpDir, `${session}.json`);
    const pointerPath = join(SUBAGENT_DIR, `${session}.task_graph`);
    writeFileSync(statePath, JSON.stringify(state));
    mkdirSync(SUBAGENT_DIR, { recursive: true });
    writeFileSync(pointerPath, statePath);
    try {
      await run();
    } finally {
      rmSync(pointerPath, { force: true });
    }
  };

  const mutateBeforeLockedUpdate = (
    session: string,
    mutateState: (state: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const originalUpdateAndReturn = StateManager.prototype.updateAndReturn;
    return vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementationOnce(async function (
      this: StateManager,
      mutate,
    ) {
      const path = join(tmpDir, `${session}.json`);
      const current = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify(mutateState(current)));
      return originalUpdateAndReturn.call(this, mutate);
    });
  };

  it("the REAL handler fails closed when a known phase agent has no TaskGraph authority", async () => {
    const result = await advancePhaseHandler(JSON.stringify({
      session_id: `missing-phase-${process.pid}-${Date.now()}`,
      agent_id: "phase-agent",
      agent_type: "brainstorm-agent",
    }), []);
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("session TaskGraph authority unavailable"),
    });
  });

  it("an explicitly empty transcript path remains eligible for filesystem artifact discovery", async () => {
    const session = `phase-empty-transcript-${process.pid}-${Date.now()}`;
    const artifactDir = join(tmpDir, ".claude", "specs");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, "brainstorm.md"), "ideas");
    await withPhaseState(session, mkState({ current_phase: "brainstorm" }), async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_type: "brainstorm-agent",
        agent_transcript_path: "",
      }), []);

      expect(result).toEqual({ kind: "passthrough" });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
        current_phase: "specify",
        phase_artifacts: { brainstorm: ".claude/specs/brainstorm.md" },
      });
    });
  });

  it("the REAL handler fails closed when a phase transcript cannot be read", async () => {
    const session = `phase-transcript-${process.pid}-${Date.now()}`;
    const unreadableTranscript = join(tmpDir, "transcript-directory.jsonl");
    mkdirSync(unreadableTranscript);
    await withPhaseState(session, mkState({ current_phase: "brainstorm" }), async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "phase-agent",
        agent_type: "brainstorm-agent",
        agent_transcript_path: unreadableTranscript,
      }), []);
      expect(result).toMatchObject({
        kind: "error",
        message: expect.stringContaining("failed to read or parse transcript"),
      });
    });
  });

  it("the REAL handler fails closed when phase artifact discovery fails", async () => {
    const session = `phase-artifact-${process.pid}-${Date.now()}`;
    const spec = join(tmpDir, ".claude", "specs", "loop.md");
    mkdirSync(join(tmpDir, ".claude", "specs"), { recursive: true });
    symlinkSync(spec, spec);
    await withPhaseState(session, mkState({ current_phase: "specify", spec_file: spec }), async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "phase-agent",
        agent_type: "specify-agent",
      }), []);
      expect(result).toMatchObject({
        kind: "error",
        message: expect.stringContaining("phase artifact discovery failed"),
      });
    });
  });

  it("the REAL handler refuses a future phase result without mutating protected state", async () => {
    const session = `phase-future-${process.pid}-${Date.now()}`;
    const initial = mkState({ current_phase: "brainstorm" });
    await withPhaseState(session, initial, async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "future-phase-agent",
        agent_type: "specify-agent",
      }), []);
      expect(result).toMatchObject({
        kind: "error",
        message: expect.stringMatching(/specify result cannot advance current phase brainstorm.*exact phase authority required/),
      });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toEqual(initial);
    });
  });

  it("the locked transition preserves a phase that advanced after the initial read", async () => {
    const session = `phase-race-${process.pid}-${Date.now()}`;
    const artifactDir = join(tmpDir, ".claude", "specs");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, "brainstorm.md"), "ideas");
    await withPhaseState(session, mkState({ current_phase: "brainstorm" }), async () => {
      const update = mutateBeforeLockedUpdate(session, (current) => ({ ...current, current_phase: "specify" }));
      try {
        const result = await advancePhaseHandler(JSON.stringify({
          session_id: session,
          agent_id: "racing-phase-agent",
          agent_type: "brainstorm-agent",
        }), []);
        expect(result).toMatchObject({
          kind: "passthrough",
          systemMessage: expect.stringContaining("already past"),
        });
        expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
          current_phase: "specify",
          phase_artifacts: {},
        });
      } finally {
        update.mockRestore();
      }
    });
  });

  it("rejects same-Phase artifact authority drift instead of reading under the locked commit", async () => {
    const session = `phase-authority-race-${process.pid}-${Date.now()}`;
    const initialSpec = join(tmpDir, ".claude", "specs", "initial", "spec.md");
    const lockedSpec = join(tmpDir, ".claude", "specs", "locked", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "initial"), { recursive: true });
    mkdirSync(join(tmpDir, ".claude", "specs", "locked"), { recursive: true });
    writeFileSync(initialSpec, CANONICAL_SPEC);
    writeFileSync(lockedSpec, specWithMarkers(CLARIFY_THRESHOLD + 1));
    await withPhaseState(
      session,
      mkState({ current_phase: "specify", spec_file: initialSpec }),
      async () => {
        const update = mutateBeforeLockedUpdate(session, (current) => ({ ...current, spec_file: lockedSpec }));
        try {
          const result = await advancePhaseHandler(JSON.stringify({
            session_id: session,
            agent_id: "racing-specify-agent",
            agent_type: "specify-agent",
          }), []);

          expect(result).toMatchObject({
            kind: "error",
            message: expect.stringContaining("authority changed after filesystem observation"),
          });
          expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
            current_phase: "specify",
            spec_file: lockedSpec,
            phase_artifacts: {},
            skipped_phases: [],
          });
        } finally {
          update.mockRestore();
        }
      },
    );
  });

  it("does not persist stale spec artifact authority after the locked Phase advances", async () => {
    const session = `phase-spec-artifact-race-${process.pid}-${Date.now()}`;
    const specFile = join(tmpDir, ".claude", "specs", "race", "spec.md");
    mkdirSync(join(tmpDir, ".claude", "specs", "race"), { recursive: true });
    writeFileSync(specFile, CANONICAL_SPEC);
    const initial = mkState({ current_phase: "specify", spec_file: specFile });
    await withPhaseState(session, initial, async () => {
      const update = mutateBeforeLockedUpdate(session, (current) => ({ ...current, current_phase: "architecture" }));
      try {
        const result = await advancePhaseHandler(JSON.stringify({
          session_id: session,
          agent_id: "racing-specify-agent",
          agent_type: "specify-agent",
        }), []);
        expect(result).toMatchObject({
          kind: "passthrough",
          systemMessage: expect.stringContaining("already past"),
        });
        expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
          current_phase: "architecture",
          spec_file: specFile,
          phase_artifacts: {},
        });
      } finally {
        update.mockRestore();
      }
    });
  });

  it("the REAL handler leaves the graph untouched in decompose when the decompose agent stops with no transcript (issue #50 Gap 1)", async () => {
    // The observed failure: the agent returned no output and its SubagentStop
    // advanced to execute with tasks: [] and wave_gates: {}. Only population may
    // leave decompose, and an answer that cannot be read is never captured
    // (ADR-0129), so population refuses until a re-spawned agent answers.
    const session = `phase-decompose-${process.pid}-${Date.now()}`;
    const initial = mkState({ current_phase: "decompose" });
    await withPhaseState(session, initial, async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "decompose-agent",
        agent_type: "loom:decompose-agent",
        agent_transcript_path: "",
      }), []);

      expect(result).toEqual({
        kind: "error",
        message: "advance-phase: decompose capture failed: the decompose agent's transcript is unavailable, so its answer cannot be captured",
      });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toEqual(initial);
    });
  });

  describe("the REAL handler captures the decompose agent's answer (ADR-0129, loom#328 B11)", () => {
    const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
    afterEach(() => {
      if (originalProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    });

    type StopOptions = Readonly<{ transcriptOf?: (text: string) => string; agentId?: string | null }>;

    /**
     * Stop the decompose agent whose last turn says `answer` (prose, or fields
     * over a Task), as a live final text unless `transcriptOf` says otherwise;
     * the result and the graph after.
     */
    const stopWith = async (answer: string | Readonly<Record<string, JsonValue>>, options: StopOptions = {}) => {
      const { transcriptOf = finalAssistantText, agentId = "a-decompose" } = options;
      execFileSync("git", ["init", "--quiet"], { cwd: tmpDir });
      process.env.CLAUDE_PROJECT_DIR = tmpDir;
      const plan = join(tmpDir, "plan.md");
      writeFileSync(plan, "# Plan\n\nNo models.\n");
      const payload = singleTaskPayload(plan, typeof answer === "string" ? {} : answer);
      const transcript = join(tmpDir, "decompose.jsonl");
      writeFileSync(transcript, transcriptOf(typeof answer === "string" ? answer : JSON.stringify(payload)));
      const session = `phase-decompose-capture-${process.pid}-${Date.now()}`;
      const holder: { result?: unknown; graph?: TaskGraph } = {};
      await withPhaseState(session, mkState({
        current_phase: "decompose", plan_file: plan, verification_manifest: preI6DefaultVerificationManifest(),
      }), async () => {
        holder.result = await advancePhaseHandler(JSON.stringify({
          session_id: session, ...(agentId === null ? {} : { agent_id: agentId }),
          agent_type: "loom:decompose-agent", agent_transcript_path: transcript,
        }), []);
        holder.graph = JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8")) as TaskGraph;
      });
      if (holder.graph === undefined) throw new Error("the stop must leave a graph");
      return { result: holder.result, graph: holder.graph, payload };
    };

    it("admits an answer meeting every obligation and records its digest, staying in decompose", async () => {
      const { result, graph, payload } = await stopWith({ depends_on: [] });
      expect(result).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("is admitted and captured") });
      expect(graph.current_phase).toBe("decompose");
      expect(graph.tasks).toEqual([]);
      expect(graph.decompose_capture).toEqual({
        kind: "admitted", payloadSha256: decomposeReplyOf(payload).digest, agentId: "a-decompose", attempt: 1,
      });
    });

    it("blocks the stop with every defect, so the same agent answers again", async () => {
      const { result, graph } = await stopWith({});
      const defects = [MISSING_DEPENDS_ON] as const;
      expect(result).toMatchObject({ kind: "block", message: expect.stringContaining(renderDecomposeRetryBlock(defects)) });
      expect(graph.decompose_capture).toEqual({
        kind: "refused", agentId: "a-decompose", attempt: 1, defects, planSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
    });

    it("settles a handed-back agent's defective answer as refused at once: a block cannot reach an agent that has ended", async () => {
      const { result, graph } = await stopWith({}, { transcriptOf: handedBackText });
      expect(result).toMatchObject({
        kind: "error",
        message: expect.stringContaining("Re-spawn decompose-agent with this block appended to its prompt verbatim"),
      });
      expect(graph.decompose_capture).toMatchObject({ kind: "refused", agentId: "a-decompose", attempt: 1, defects: [MISSING_DEPENDS_ON] });
    });

    it("admits a handed-back answer meeting every obligation", async () => {
      const { result, graph, payload } = await stopWith({ depends_on: [] }, { transcriptOf: handedBackText });
      expect(result).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("is admitted and captured") });
      expect(graph.decompose_capture).toMatchObject({ kind: "admitted", payloadSha256: decomposeReplyOf(payload).digest });
    });

    it.each([
      ["a missing", null, "got undefined"],
      ["an untrimmed", " a-decompose ", "got \" a-decompose \""],
    ])("captures nothing when the stop carries %s agent_id, naming why", async (_name, agentId, why) => {
      const { result, graph } = await stopWith({ depends_on: [] }, { agentId });
      expect(result).toEqual({
        kind: "error",
        message: expect.stringMatching(/^advance-phase: the decompose stop carries no usable agent_id \(.+\), so its answer cannot be captured$/u),
      });
      expect(result).toMatchObject({ message: expect.stringContaining(why) });
      expect(graph.decompose_capture).toBeUndefined();
    });

    it("blocks prose wrapped around the graph: the final message must be pure JSON", async () => {
      const { result, graph } = await stopWith("Here is the task graph:\n{}");
      expect(result).toMatchObject({ kind: "block", message: expect.stringContaining("the final message is not one JSON value") });
      expect(graph.decompose_capture).toMatchObject({ kind: "refused", attempt: 1 });
    });
  });

  it("the REAL handler reports a missing required artifact instead of silently passing through", async () => {
    const session = `phase-not-ready-${process.pid}-${Date.now()}`;
    await withPhaseState(session, mkState({ current_phase: "brainstorm" }), async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "phase-agent",
        agent_type: "brainstorm-agent",
      }), []);
      expect(result).toMatchObject({
        kind: "error",
        message: expect.stringMatching(/brainstorm.*brainstorm\.md was not found.*phase NOT advanced/),
      });
    });
  });

  it.each(["null", "42", "[]", JSON.stringify({ session_id: "smoke", agent_type: 7 })])(
    "the REAL handler rejects valid JSON outside the SubagentStop domain: %s",
    async (stdin) => {
      await expect(advancePhaseHandler(stdin, [])).resolves.toMatchObject({
        kind: "error",
        message: expect.stringContaining("invalid SubagentStop input"),
      });
    },
  );

  it("the REAL handler short-circuits a panel-agent SubagentStop to passthrough before any state access", async () => {
    // Drive the actual default-export handler, not just the map precondition. A
    // panel agent misses PHASE_AGENT_MAP, so the handler returns passthrough at
    // its first branch — before StateManager is ever consulted. It must never
    // throw and never advance, in both bare and `loom:`-namespaced forms. (The
    // full advance-vs-no-advance contract with real state on disk is exercised
    // end-to-end by scripts/smoke-panel-mode.sh, which spawns an isolated CLI
    // process; a same-process test cannot repoint the import-frozen state path.)
    for (const agent of ARCH_PANEL_AGENTS) {
      for (const name of [agent, `loom:${agent}`]) {
        const stdin = JSON.stringify({ session_id: "smoke", agent_type: name });
        await expect(advancePhaseHandler(stdin, [])).resolves.toEqual({ kind: "passthrough" });
      }
    }
  });
});
