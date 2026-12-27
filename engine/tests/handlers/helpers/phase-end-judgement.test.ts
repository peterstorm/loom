/**
 * The one judgement of a phase end (ADR-0202), asked directly: what the agent's
 * writes and the recorded fields resolve to, over files in a temporary project.
 * What each harness does with the answer is `subagent-stop/phase-end-checks.test.ts`.
 */

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLARIFY_THRESHOLD } from "../../../src/core/phase-policy";
import { parseSpecArtifactDirectory } from "../../../src/core/phase-artifact-paths";
import { phaseArtifactExists, withinBoundary } from "../../../src/handlers/helpers/phase-artifact-check";
import {
  applyEligiblePhaseTransition,
  countMarkers,
  isPhaseResultEligible,
  observePhaseEnd,
  transitionAuthority,
  transitionAuthorityMatches,
  type PhaseEndObservation,
  type PhaseTransitionResolution,
} from "../../../src/handlers/helpers/phase-end-judgement";
import type { Phase, TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { CANONICAL_SPEC, specWithMarkers } from "../../fixtures/spec-index-fixture";

const SPEC_DIR = ".claude/specs/2026-12-27-run";
const SPEC = `${SPEC_DIR}/spec.md`;
const PLAN = ".claude/plans/2026-12-27-run.md";
const OTHER_PLAN = ".claude/plans/2026-12-27-other.md";
const BROKEN_PLAN = "# Plan\n\n## Invariants\n\n### INV-1: Rule\n\n**Owner module:** none\n**Unowned reason:** a prohibition\n";

type Files = Readonly<Record<string, string>>;

let root: string;
beforeEach(() => { root = canonicalTempDir("loom-phase-end-judgement-"); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function plant(files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** A link to itself: present, and never readable. */
function plantLoop(path: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(join(root, path), join(root, path));
}

const graph = (overrides: Partial<TaskGraph> = {}): TaskGraph => ({
  current_phase: "init", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
  spec_dir: SPEC_DIR, tasks: [], wave_gates: {}, ...overrides,
});

function endOf(completedPhase: Phase, overrides: Partial<TaskGraph> = {}, writtenPaths: readonly string[] | null = null): PhaseEndObservation {
  const state = graph(overrides);
  const specDir = parseSpecArtifactDirectory(state.spec_dir);
  if (!specDir.ok) throw new Error(specDir.message);
  return observePhaseEnd({ completedPhase, state, writtenPaths, specDir: specDir.value, baseDir: root });
}

function resolutionOf(...end: Parameters<typeof endOf>): PhaseTransitionResolution {
  const observed = endOf(...end);
  if (observed.kind !== "judged") throw new Error(`not judged: ${String(observed.cause)}`);
  return observed.transition.resolution;
}

describe("a document no later parser reads", () => {
  it.each<readonly [Phase, string, Phase]>([
    ["brainstorm", "brainstorm.md", "specify"],
    ["plan-alignment", "plan-alignment.md", "decompose"],
  ])("ends %s once %s exists, by its project-relative path", (phase, filename, nextPhase) => {
    expect(resolutionOf(phase)).toStrictEqual({ kind: "not-ready", reason: `${filename} was not found under ${SPEC_DIR}` });
    plant({ [`${SPEC_DIR}/nested/${filename}`]: "text\n" });
    expect(resolutionOf(phase)).toStrictEqual({ kind: "ready", nextPhase, artifact: `${SPEC_DIR}/nested/${filename}` });
  });
});

describe.each<Phase>(["specify", "clarify"])("the spec that ends %s", (phase) => {
  it.each<readonly [string, string | null, string]>([
    ["recorded outside the run's directory", "elsewhere/spec.md", `spec_file elsewhere/spec.md is outside run spec_dir ${SPEC_DIR}`],
    ["recorded and gone", SPEC, `recorded spec_file ${SPEC} is not readable`],
    ["neither recorded nor found", null, `no readable spec.md is available inside ${SPEC_DIR}`],
  ])("is not ready when %s", (_name, spec_file, reason) => {
    plant({ "elsewhere/spec.md": CANONICAL_SPEC });
    expect(resolutionOf(phase, { spec_file })).toStrictEqual({ kind: "not-ready", reason });
  });

  it("is defective when population would refuse it", () => {
    plant({ [SPEC]: "# spec\n" });
    expect(resolutionOf(phase)).toStrictEqual({ kind: "defective", reason: expect.stringContaining(`spec file ${SPEC} is not a canonical specification`) });
  });

  it.each([["recorded", SPEC], ["found", null]])("is judged when it is only %s", (_name, spec_file) => {
    plant({ [SPEC]: CANONICAL_SPEC });
    expect(resolutionOf(phase, { spec_file })).toMatchObject({ kind: "ready", nextPhase: "architecture", artifact: SPEC });
  });
});

describe("the markers left in an accepted spec", () => {
  it.each<readonly [Phase, number, PhaseTransitionResolution]>([
    ["specify", 0, { kind: "ready", nextPhase: "architecture", artifact: SPEC, skipClarify: true }],
    ["specify", CLARIFY_THRESHOLD, { kind: "ready", nextPhase: "architecture", artifact: SPEC, skipClarify: true }],
    ["specify", CLARIFY_THRESHOLD + 1, { kind: "ready", nextPhase: "clarify", artifact: SPEC }],
    ["clarify", 0, { kind: "ready", nextPhase: "architecture", artifact: SPEC }],
    ["clarify", 1, { kind: "not-ready", reason: `1 NEEDS CLARIFICATION marker(s) remain unresolved in ${SPEC}` }],
  ])("%s with %d", (phase, markers, resolution) => {
    plant({ [SPEC]: specWithMarkers(markers) });
    expect(resolutionOf(phase)).toStrictEqual(resolution);
  });

  it("are counted in the project's file, and a file that is gone is no count of zero", () => {
    plant({ [SPEC]: specWithMarkers(2) });
    expect(countMarkers(SPEC, root)).toBe(2);
    expect(() => countMarkers("gone.md", root)).toThrow("cannot read phase artifact gone.md: ");
  });
});

describe("the plan that ends architecture", () => {
  const ready = (artifact: string): PhaseTransitionResolution => ({ kind: "ready", nextPhase: "plan-alignment", artifact });
  const absent = "no readable plan artifact is available inside .claude/plans";

  it.each<readonly [string, Files, Partial<TaskGraph>, PhaseTransitionResolution]>([
    ["the recorded one, before the slug plan", { [PLAN]: "# Slug\n", [OTHER_PLAN]: "# Plan\n" }, { plan_file: OTHER_PLAN }, ready(OTHER_PLAN)],
    ["the slug plan when none is recorded", { [PLAN]: "# Plan\n" }, {}, ready(PLAN)],
    ["the slug plan when the recorded one is gone", { [PLAN]: "# Plan\n" }, { plan_file: OTHER_PLAN }, ready(PLAN)],
    ["the slug plan when the record is empty", { [PLAN]: "# Plan\n" }, { plan_file: "" }, ready(PLAN)],
    ["none, when the recorded one is outside the plans", { "plan.md": "# Plan\n" }, { plan_file: "plan.md" },
      { kind: "not-ready", reason: "plan_file plan.md is outside .claude/plans" }],
    ["none, naming the slug plan it expected", { [OTHER_PLAN]: "# Plan\n" }, {},
      { kind: "not-ready", reason: `${absent} (expected ${PLAN}, or a plan the architecture agent wrote)` }],
    ["none, expecting none, for a run without a spec directory", { [PLAN]: "# Plan\n" }, { spec_dir: null }, { kind: "not-ready", reason: absent }],
    ["none, expecting none, for a directory without a name", { ".claude/plans/.md": "# Plan\n" }, { spec_dir: `${SPEC_DIR}/` }, { kind: "not-ready", reason: absent }],
  ])("is %s", (_name, files, overrides, resolution) => {
    plant(files);
    expect(resolutionOf("architecture", overrides)).toStrictEqual(resolution);
  });

  it("goes straight to decompose when the run skips plan-alignment", () => {
    plant({ [PLAN]: "# Plan\n" });
    expect(resolutionOf("architecture", { skipped_phases: ["plan-alignment"] })).toStrictEqual({ kind: "ready", nextPhase: "decompose", artifact: PLAN });
  });

  it("is defective when decompose would refuse it", () => {
    plant({ [PLAN]: BROKEN_PLAN });
    expect(resolutionOf("architecture")).toStrictEqual({
      kind: "defective", reason: expect.stringMatching(/^plan \.claude\/plans\/2026-12-27-run\.md is refused:\n- INV-1 \("Rule"\): missing '\*\*Tier:\*\*'/u),
    });
  });

  it("is defective when the agent left two, and only then: unread writes name none", () => {
    plant({ [PLAN]: "# Plan\n", [OTHER_PLAN]: "# Other\n" });
    expect(resolutionOf("architecture", {}, [PLAN, OTHER_PLAN])).toStrictEqual({
      kind: "defective",
      reason: `this run has 2 plans on disk: ${PLAN}, ${OTHER_PLAN}. A run has one plan: ` +
        "keep everything it needs in one of these files and delete the others",
    });
    expect(resolutionOf("architecture", {}, [OTHER_PLAN])).toStrictEqual(ready(OTHER_PLAN));
    expect(resolutionOf("architecture", {}, null)).toStrictEqual(ready(PLAN));
  });
});

describe("what an observation carries", () => {
  it("the fields to record, and a transition judged as if they were recorded, with the authority it rests on", () => {
    plant({ [OTHER_PLAN]: "# Plan\n" });
    const recorded = graph({ current_phase: "architecture", plan_file: OTHER_PLAN });
    expect(endOf("architecture", { current_phase: "architecture" }, [join(root, OTHER_PLAN), "src/code.ts"])).toStrictEqual({
      kind: "judged",
      updates: { plan_file: OTHER_PLAN },
      transition: {
        authority: transitionAuthority(recorded),
        resolution: { kind: "ready", nextPhase: "plan-alignment", artifact: OTHER_PLAN },
      },
    });
  });

  it("the cause alone when what the agent wrote cannot be read", () => {
    plantLoop(SPEC);
    expect(endOf("specify", {}, [SPEC])).toStrictEqual({ kind: "unobserved", cause: expect.objectContaining({ message: expect.stringContaining(SPEC) }) });
  });

  it("the cause, and what is still to be recorded, when only the judgement cannot be made", () => {
    plant({ [SPEC]: CANONICAL_SPEC });
    plantLoop(PLAN);
    expect(endOf("architecture", {}, [SPEC])).toStrictEqual({
      kind: "unjudged", updates: { spec_file: SPEC }, cause: expect.objectContaining({ message: expect.stringContaining(PLAN) }),
    });
  });
});

describe("phaseArtifactExists — absence apart from every other failure", () => {
  it("is exactly false for a path that is absent or a directory, and true for a file", () => {
    plant({ [SPEC]: "# spec\n" });
    expect(phaseArtifactExists("gone.md", root)).toBe(false);
    expect(phaseArtifactExists(SPEC_DIR, root)).toBe(false);
    expect(phaseArtifactExists(SPEC, root)).toBe(true);
    expect(phaseArtifactExists(withinBoundary(SPEC, root), "/elsewhere")).toBe(true);
  });

  it("throws the failure's own message, and keeps the failure as the cause", () => {
    plantLoop(SPEC);
    let thrown: unknown;
    try {
      phaseArtifactExists(SPEC, root);
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof Error) || !(thrown.cause instanceof Error)) throw new Error("expected an Error caused by an Error");
    expect(thrown.message).toBe(`cannot access phase artifact ${SPEC}: ${thrown.cause.message}`);
  });
});

describe("applying a transition under the lock", () => {
  const LATER = "2026-12-27T00:00:00.000Z";

  it("accepts a result only from the current phase, or the first brainstorm from init", () => {
    expect(isPhaseResultEligible("specify", "specify")).toBe(true);
    expect(isPhaseResultEligible("init", "brainstorm")).toBe(true);
    expect(isPhaseResultEligible("init", "specify")).toBe(false);
    expect(isPhaseResultEligible("specify", "brainstorm")).toBe(false);
  });

  it("leaves a graph another completion already moved exactly as it is", () => {
    const moved = graph({ current_phase: "architecture" });
    expect(applyEligiblePhaseTransition(moved, "specify", { nextPhase: "architecture", artifact: SPEC }, LATER)).toBe(moved);
  });

  it.each<readonly [Phase, Parameters<typeof applyEligiblePhaseTransition>[2], Partial<TaskGraph>]>([
    ["specify", { nextPhase: "architecture", artifact: SPEC, skipClarify: true }, { plan_file: null, skipped_phases: ["clarify"] }],
    ["specify", { nextPhase: "clarify", artifact: SPEC }, { plan_file: null, skipped_phases: [] }],
    ["architecture", { nextPhase: "plan-alignment", artifact: PLAN }, { plan_file: PLAN, skipped_phases: [] }],
  ])("moves %s by %j", (phase, transition, fields) => {
    expect(applyEligiblePhaseTransition(graph({ current_phase: phase }), phase, transition, LATER)).toStrictEqual({
      ...graph(), ...fields, current_phase: transition.nextPhase, phase_artifacts: { [phase]: transition.artifact }, updated_at: LATER,
    });
  });

  it.each<readonly [string, Partial<TaskGraph>]>([
    ["phase", { current_phase: "specify" }],
    ["spec directory", { spec_dir: ".claude/specs/other" }],
    ["spec", { spec_file: SPEC }],
    ["plan", { plan_file: PLAN }],
    ["number of skipped phases", { skipped_phases: [] }],
    ["skipped phase", { skipped_phases: ["plan-alignment"] }],
  ])("refuses an authority whose %s changed since it was observed", (_name, change) => {
    const observed = graph({ current_phase: "architecture", skipped_phases: ["clarify"] });
    expect(transitionAuthorityMatches(observed, transitionAuthority(observed))).toBe(true);
    expect(transitionAuthorityMatches({ ...observed, ...change }, transitionAuthority(observed))).toBe(false);
  });
});
