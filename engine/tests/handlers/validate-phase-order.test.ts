import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import {
  detectPhase,
  checkArtifacts,
  canRunPanelAgent,
  phaseOrderDepsAt,
} from "../../src/handlers/pre-tool-use/validate-phase-order";
import { artifactProbeOf } from "../../src/orchestration/artifact-probe";
import { answered, failedToStart, scriptedGitSpawn } from "../fixtures/scripted-git";
import type { ArtifactProbe, ArtifactState } from "../../src/handlers/pre-tool-use/validate-phase-order";
import { VALID_TRANSITIONS } from "../../src/core/phase-policy";
import { classifyAgent, validatePhaseOrder, type PhaseOrderDeps } from "../../src/core/validate-phase-order";
import validatePhaseOrderHook from "../../src/handlers/pre-tool-use/validate-phase-order";
import type { TaskGraph } from "../../src/types";
import { sha256Hex } from "../../src/core/digest";
import {
  PLAN_DESIGN_REVIEW_REQUIRED,
  PLAN_DESIGN_REVIEW_SKIPPED,
  type AcceptedPlanDesignReview,
} from "../../src/core/plan-design-review";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract/identity";
import { value } from "../fixtures/parse-result";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { decomposeReplyOf, renderDecomposeRetryBlock, type DecomposeCapture } from "../../src/core/decompose-capture";
import { decomposeAgentId } from "../fixtures/decompose-capture";

// ─── helpers ────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return canonicalTempDir("loom-test-");
}

function writeFile(dir: string, filename: string, content = "content"): string {
  const path = join(dir, filename);
  writeFileSync(path, content, "utf-8");
  return path;
}

function baseState(overrides: Partial<ArtifactState> = {}): ArtifactState {
  return {
    skipped_phases: [],
    phase_artifacts: {},
    spec_file: null,
    plan_file: null,
    spec_dir: null,
    ...overrides,
  };
}

/**
 * In-memory `ArtifactProbe` over a `path → contents` map.
 *
 * The artifact reads are an injected port, so the phase-gating rule can be
 * driven with plain fixtures instead of a real temp directory per case. The
 * block that exercises the REAL probe uses `artifactProbeOf`: it is about the
 * shell.
 */
function memoryProbe(files: Readonly<Record<string, string>>): ArtifactProbe {
  const has = (path: string): boolean => Object.hasOwn(files, path);
  const readText = (path: string): string => {
    if (!has(path)) {
      const error = new Error(`ENOENT: no such file or directory, open '${path}'`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return files[path]!;
  };
  return {
    exists: has,
    readText,
    sha256: (path: string): string => sha256Hex(readText(path)),
    findFile: (dir: string, filename: string): string | null => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      return Object.keys(files).find((path) => path.startsWith(prefix) && path.endsWith(`/${filename}`)) ?? null;
    },
  };
}

/** Nothing exists — the fixture most artifact-gate cases start from. */
const emptyProbe = memoryProbe({});

// ─── detectPhase ────────────────────────────────────────────────────────────

describe("standalone lifecycle", () => {
  const UNREAD: PhaseOrderDeps = {
    loadState: () => { throw new Error("a standalone review reads no graph"); },
    artifacts: emptyProbe,
  };

  it("allows the marker only for the closed standalone review roster", () => {
    expect(validatePhaseOrder({
      agentType: "loom:code-reviewer",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nReview the frozen scope",
    }, UNREAD)).toEqual({ kind: "allow" });
    expect(validatePhaseOrder({
      agentType: "review-verifier-agent",
      prompt: "LOOM_REVIEW_CONTEXT: standalone\nJudge the manifest",
    }, UNREAD)).toEqual({ kind: "allow" });
  });

  it.each(["code-implementer-agent", "architecture-agent", "spec-check-invoker", "unknown-agent"])(
    "rejects standalone marker authority for %s",
    (agentType) => {
      expect(validatePhaseOrder({
        agentType,
        prompt: "LOOM_REVIEW_CONTEXT: standalone\nTask ID: T1",
      }, UNREAD)).toMatchObject({
        kind: "block",
        message: expect.stringContaining("not authorized"),
      });
    },
  );

  // ENOENT is the ONLY answer that may read as "no active plan", because that
  // is the answer validatePhaseOrder turns into `allow`. Bare `existsSync`
  // reported false for EACCES/ELOOP/ENOTDIR/EIO too, so an unreadable task
  // graph silently disarmed this spawn gate while its siblings stayed armed.
  describe("phaseOrderDepsAt(…).loadState — absence must be proven", () => {
    it("returns null for a genuinely absent graph (ENOENT ⇒ allow)", () => {
      const dir = makeTmpDir();
      try {
        expect(phaseOrderDepsAt(join(dir, "active_task_graph.json")).loadState()).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("raises rather than reporting absence when the graph cannot be read", () => {
      const dir = makeTmpDir();
      const sealed = join(dir, "sealed");
      mkdirSync(sealed, { recursive: true });
      const graphPath = join(sealed, "active_task_graph.json");
      writeFileSync(graphPath, JSON.stringify({ current_phase: "execute" }));
      chmodSync(sealed, 0o000);
      try {
        // A throw is the fail-closed answer: the route is a FAIL_CLOSED_ROUTE,
        // so it exits 2 (block). Returning null here would have exited 0.
        expect(() => phaseOrderDepsAt(graphPath).loadState()).toThrow();
      } finally {
        chmodSync(sealed, 0o700);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("resolves a late LOOM_STATE_PATH once per phase-order invocation", async () => {
    const dir = makeTmpDir();
    const graphPath = join(dir, "active_task_graph.json");
    const previous = process.env.LOOM_STATE_PATH;
    writeFileSync(graphPath, JSON.stringify({
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      executing_tasks: [],
      tasks: [],
      wave_gates: {},
    }));
    process.env.LOOM_STATE_PATH = graphPath;
    try {
      expect(await validatePhaseOrderHook(JSON.stringify({
        tool_name: "Agent",
        tool_input: { subagent_type: "arch-designer-agent", prompt: "Design through the architecture panel" },
      }), [])).toMatchObject({
        kind: "block",
        message: expect.stringContaining("Architecture panel agents may run only during the architecture phase"),
      });
    } finally {
      if (previous === undefined) delete process.env.LOOM_STATE_PATH;
      else process.env.LOOM_STATE_PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("detectPhase (pure)", () => {
  it("maps known phase agents", () => {
    expect(detectPhase("brainstorm-agent")).toBe("brainstorm");
    expect(detectPhase("specify-agent")).toBe("specify");
    expect(detectPhase("clarify-agent")).toBe("clarify");
    expect(detectPhase("architecture-agent")).toBe("architecture");
    expect(detectPhase("decompose-agent")).toBe("decompose");
  });

  it("maps plan-alignment-agent via PHASE_AGENT_MAP", () => {
    expect(detectPhase("plan-alignment-agent")).toBe("plan-alignment");
  });

  it("maps impl agents to execute", () => {
    expect(detectPhase("code-implementer-agent")).toBe("execute");
    expect(detectPhase("ts-test-agent")).toBe("execute");
    expect(detectPhase("frontend-agent")).toBe("execute");
  });

  it("maps review agents to execute", () => {
    expect(detectPhase("spec-check-invoker")).toBe("execute");
  });

  it("maps review sub-agents to execute", () => {
    expect(detectPhase("code-reviewer")).toBe("execute");
    expect(detectPhase("silent-failure-hunter")).toBe("execute");
    expect(detectPhase("pr-test-analyzer")).toBe("execute");
    expect(detectPhase("type-design-analyzer")).toBe("execute");
    expect(detectPhase("comment-analyzer")).toBe("execute");
    expect(detectPhase("code-simplifier")).toBe("execute");
  });

  it("maps refutation verifiers to execute by exact and bare name", () => {
    expect(detectPhase("review-verifier-agent")).toBe("execute");
    expect(detectPhase("review-verifier")).toBe("execute");
  });

  it("returns unknown for an agent outside the catalog", () => {
    expect(detectPhase("random-agent")).toBe("unknown");
    expect(detectPhase("general-purpose")).toBe("unknown");
  });

  // ── panel agents (--panel) map to architecture ──
  it("maps arch-panel agents to architecture (recognized, not blocked as unknown)", () => {
    expect(detectPhase("arch-interviewer-agent")).toBe("architecture");
    expect(detectPhase("arch-designer-agent")).toBe("architecture");
    expect(detectPhase("arch-judge-agent")).toBe("architecture");
  });

  it("maps arch-panel agents via the '-agent' suffix fallback", () => {
    expect(detectPhase("arch-interviewer")).toBe("architecture");
    expect(detectPhase("arch-designer")).toBe("architecture");
    expect(detectPhase("arch-judge")).toBe("architecture");
  });
});

// ─── agents outside Loom's catalog (loom#213) ────────────────────────────────

describe("an agent outside Loom's catalog is not phase work", () => {
  const executing = (): PhaseOrderDeps => ({
    loadState: () => ({
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      spec_file: null,
      plan_file: null,
      current_wave: 1,
      executing_tasks: [],
      tasks: [],
      wave_gates: {},
    }) as unknown as TaskGraph,
    artifacts: emptyProbe,
  });

  it.each([
    ["a general-purpose agent whose prompt names architecture", "general-purpose", "Read rules/architecture.md, then design the change"],
    ["a general-purpose agent whose prompt names a spec", "general-purpose", "Update the specification in spec.md"],
    ["another plugin's agent", "impeccable:impeccable-documenter", "Record the design system"],
    ["a bare unknown name (Pi)", "custom-agent", "brainstorm ideas"],
  ])("allows %s during execute", (_name, agentType, prompt) => {
    expect(validatePhaseOrder({ agentType, prompt }, executing())).toEqual({ kind: "allow" });
  });

  it("treats another plugin's agent as foreign even when its bare name is a Loom agent's", () => {
    expect(classifyAgent("other:specify-agent")).toEqual({ kind: "foreign" });
    expect(validatePhaseOrder({ agentType: "other:specify-agent", prompt: "Write the spec" }, executing()))
      .toEqual({ kind: "allow" });
  });

  it.each([
    ["loom:specify-agent", { kind: "loom", phase: "specify" }],
    ["specify-agent", { kind: "loom", phase: "specify" }],
    ["loom:rogue-agent", { kind: "unknown-loom" }],
    ["general-purpose", { kind: "foreign" }],
    ["", { kind: "missing" }],
    ["  ", { kind: "missing" }],
  ])("classifies %j", (agentType, identity) => {
    expect(classifyAgent(agentType)).toEqual(identity);
  });

  it("refuses a spawn that names no agent type", () => {
    expect(validatePhaseOrder({ agentType: "", prompt: "Run tests" }, executing())).toMatchObject({
      kind: "block",
      message: expect.stringContaining("names no agent type"),
    });
  });

  it("refuses a Loom-namespaced name the catalog does not know", () => {
    expect(validatePhaseOrder({ agentType: "loom:rogue-agent", prompt: "Run tests" }, executing())).toMatchObject({
      kind: "block",
      message: expect.stringContaining("Unrecognized Loom agent type"),
    });
  });

  describe("through the Claude Code shell, which keeps the namespace", () => {
    const previous = process.env.LOOM_STATE_PATH;
    let dir = "";
    beforeEach(() => {
      dir = makeTmpDir();
      process.env.LOOM_STATE_PATH = join(dir, "active_task_graph.json");
      writeFileSync(process.env.LOOM_STATE_PATH, JSON.stringify(executing().loadState()));
    });
    afterEach(() => {
      if (previous === undefined) delete process.env.LOOM_STATE_PATH;
      else process.env.LOOM_STATE_PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    });
    const spawn = (subagent_type: string, prompt: string) =>
      validatePhaseOrderHook(JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type, prompt } }), []);

    it("judges a namespaced Loom reviewer as execute work: it reaches the execute artifact gate", async () => {
      // The fixture names no plan, so execute's prerequisite refuses: proof the
      // reviewer was classified as Loom execute work, not foreign or unknown.
      expect(await spawn("loom:code-reviewer", "Review the frozen scope")).toMatchObject({
        kind: "block",
        message: expect.stringContaining("Missing prerequisite for execute phase"),
      });
    });

    it("orders a namespaced Loom phase agent by its phase", async () => {
      expect(await spawn("loom:specify-agent", "Implement T3")).toMatchObject({
        kind: "block",
        message: expect.stringContaining("Invalid phase transition: execute → specify"),
      });
    });

    it("admits a general-purpose agent whose prompt names architecture", async () => {
      expect(await spawn("general-purpose", "Read rules/architecture.md first")).toEqual({ kind: "allow" });
    });
  });

  it("still orders a Loom phase agent by its own phase, whatever its prompt says", () => {
    expect(validatePhaseOrder({ agentType: "loom:specify-agent", prompt: "Implement T3" }, executing())).toMatchObject({
      kind: "block",
      message: expect.stringContaining("Invalid phase transition: execute → specify"),
    });
  });
});

// ─── panel agents: transition + artifact gating (design constraint 1) ─────────

describe("panel agents — VALID_TRANSITIONS + artifact gate", () => {
  it("architecture → architecture is a valid transition (panel re-entry mid-phase)", () => {
    // Panel agents detect as "architecture" while current_phase is already
    // "architecture", so the transition they trigger is architecture→architecture.
    expect(VALID_TRANSITIONS["architecture"]).toContain("architecture");
  });

  it("panel agents are blocked in execute/decompose (architecture not a valid target)", () => {
    expect(VALID_TRANSITIONS["execute"]).not.toContain("architecture");
    expect(VALID_TRANSITIONS["decompose"]).not.toContain("architecture");
  });

  it("panel agents share architecture's artifact gate — blocked when spec.md missing", () => {
    // detectPhase(panel) === "architecture", so checkArtifacts("architecture", …)
    // gates them identically to architecture-agent: no spec.md ⇒ blocked.
    expect(checkArtifacts("architecture", baseState(), emptyProbe)).toBe("specify (no spec.md found)");
  });

  it("panel agents are blocked from plan-alignment even though standard architecture loop-back remains valid", () => {
    expect(VALID_TRANSITIONS["plan-alignment"]).toContain("architecture");
    expect(canRunPanelAgent("plan-alignment")).toBe(false);
    expect(canRunPanelAgent("architecture")).toBe(true);
  });

  it("panel agents require the explicit architecture current phase", () => {
    expect(VALID_TRANSITIONS["init"]).toContain("architecture");
    expect(canRunPanelAgent("init")).toBe(false);
    expect(canRunPanelAgent("specify")).toBe(false);
    expect(canRunPanelAgent("architecture")).toBe(true);
  });
});

// ─── VALID_TRANSITIONS ───────────────────────────────────────────────────────

describe("VALID_TRANSITIONS", () => {
  it("is structurally immutable at runtime", () => {
    expect(Object.isFrozen(VALID_TRANSITIONS)).toBe(true);
    for (const targets of Object.values(VALID_TRANSITIONS)) expect(Object.isFrozen(targets)).toBe(true);
    expect(() => (VALID_TRANSITIONS.init as unknown as string[]).push("execute")).toThrow();
    expect(VALID_TRANSITIONS.init).not.toContain("execute");
  });

  it("init allows architecture (for --skip-specify)", () => {
    expect(VALID_TRANSITIONS["init"]).toContain("architecture");
  });

  it("init allows brainstorm and specify", () => {
    expect(VALID_TRANSITIONS["init"]).toContain("brainstorm");
    expect(VALID_TRANSITIONS["init"]).toContain("specify");
  });

  it("architecture allows plan-alignment", () => {
    expect(VALID_TRANSITIONS["architecture"]).toContain("plan-alignment");
  });

  it("plan-alignment allows decompose", () => {
    expect(VALID_TRANSITIONS["plan-alignment"]).toContain("decompose");
  });

  it("architecture allows decompose (skip path via --skip-plan-alignment)", () => {
    expect(VALID_TRANSITIONS["architecture"]).toContain("decompose");
  });
});


// ─── checkArtifacts — plan-alignment phase ──────────────────────────────────

describe("checkArtifacts — plan-alignment phase", () => {
  const PLAN = "/fixtures/plan.md";

  it("blocked when no plan_file and no phase_artifacts.architecture", () => {
    const result = checkArtifacts("plan-alignment", baseState(), emptyProbe);
    expect(result).toBe("architecture (no plan.md found)");
  });

  it("blocked when plan_file path does not exist", () => {
    const result = checkArtifacts("plan-alignment", baseState({ plan_file: "/nonexistent/plan.md" }), emptyProbe);
    expect(result).toBe("architecture (no plan.md found)");
  });

  it("allowed when plan_file exists", () => {
    const result = checkArtifacts(
      "plan-alignment",
      baseState({ plan_file: PLAN }),
      memoryProbe({ [PLAN]: "plan" }),
    );
    expect(result).toBeNull();
  });

  it("allowed when phase_artifacts.architecture exists", () => {
    const result = checkArtifacts(
      "plan-alignment",
      baseState({ phase_artifacts: { architecture: PLAN } }),
      memoryProbe({ [PLAN]: "plan" }),
    );
    expect(result).toBeNull();
  });

  it("phase_artifacts.architecture takes priority over plan_file", () => {
    // plan_file points to nonexistent, but phase_artifacts.architecture is valid
    const result = checkArtifacts("plan-alignment", baseState({
      phase_artifacts: { architecture: PLAN },
      plan_file: "/nonexistent/plan.md",
    }), memoryProbe({ [PLAN]: "plan" }));
    expect(result).toBeNull();
  });

  it("'completed' is not a path — it never resolves an artifact", () => {
    const result = checkArtifacts(
      "plan-alignment",
      baseState({ phase_artifacts: { architecture: "completed" } }),
      memoryProbe({ completed: "not a plan" }),
    );
    expect(result).toBe("architecture (no plan.md found)");
  });
});

// ─── checkArtifacts — decompose phase ────────────────────────────────────────

describe("checkArtifacts — decompose phase", () => {
  const SPEC_DIR = "/fixtures/specs";
  const PLAN = "/fixtures/plan.md";
  const ALIGNMENT = `${SPEC_DIR}/plan-alignment.md`;

  it("blocked when no plan.md", () => {
    const result = checkArtifacts("decompose", baseState({ spec_dir: SPEC_DIR }), emptyProbe);
    expect(result).toBe("architecture (no plan.md found)");
  });

  it("blocked when plan-alignment.md absent and plan-alignment not skipped", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR }),
      memoryProbe({ [PLAN]: "plan" }),
    );
    expect(result).toBe("plan-alignment (no plan-alignment.md found)");
  });

  it("allowed when plan-alignment.md present in spec_dir", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR }),
      memoryProbe({ [PLAN]: "plan", [ALIGNMENT]: "alignment" }),
    );
    expect(result).toBeNull();
  });

  it("allowed when plan-alignment IS skipped (no plan-alignment.md needed)", () => {
    const result = checkArtifacts("decompose", baseState({
      plan_file: PLAN,
      spec_dir: SPEC_DIR,
      skipped_phases: ["plan-alignment"],
    }), memoryProbe({ [PLAN]: "plan" }));
    expect(result).toBeNull();
  });

  it("plan-alignment.md found in subdirectory of spec_dir", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR }),
      memoryProbe({ [PLAN]: "plan", [`${SPEC_DIR}/sub/plan-alignment.md`]: "alignment" }),
    );
    expect(result).toBeNull();
  });

  it("blocks decompose when plan-alignment.md is missing in the given spec_dir", () => {
    // spec_dir points at a directory with no plan-alignment.md → blocked. A
    // same-named file OUTSIDE the spec dir must not satisfy the gate.
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: "/nonexistent/specs" }),
      memoryProbe({ [PLAN]: "plan", [ALIGNMENT]: "alignment" }),
    );
    expect(result).toBe("plan-alignment (no plan-alignment.md found)");
  });

  it("falls back to .claude/specs when spec_dir is null", () => {
    // With spec_dir null the rule searches the cwd-relative ".claude/specs"
    // default. The probe makes that hermetic — no chdir, no reliance on the
    // repo's real .claude/specs.
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: null }),
      memoryProbe({ [PLAN]: "plan" }),
    );
    expect(result).toBe("plan-alignment (no plan-alignment.md found)");
  });

  it("accepts plan-alignment.md under the default .claude/specs when spec_dir is null", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: null }),
      memoryProbe({ [PLAN]: "plan", ".claude/specs/plan-alignment.md": "alignment" }),
    );
    expect(result).toBeNull();
  });
});

// ─── checkArtifacts — the plan design gate (ADR-0070) ───────────────────────

describe("checkArtifacts — plan design review", () => {
  const SPEC_DIR = "/fixtures/specs";
  const PLAN = "/fixtures/plan.md";
  const ALIGNMENT = `${SPEC_DIR}/plan-alignment.md`;
  const REVIEWED = "the reviewed plan";
  const accepted = (planText: string): AcceptedPlanDesignReview => ({
    status: "accepted",
    planSha256: value(parseArtifactDigest(sha256Hex(planText))),
    runId: value(parseOrchestrationRunId("plan-design-1")),
    resultDigest: value(parseArtifactDigest("a".repeat(64))),
  });
  const gate = (phase: "decompose" | "execute", review: ArtifactState["plan_design_review"], planText = REVIEWED) =>
    checkArtifacts(
      phase,
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR, ...(review === undefined ? {} : { plan_design_review: review }) }),
      memoryProbe({ [PLAN]: planText, [ALIGNMENT]: "alignment" }),
    );

  it("blocks decompose while the review is required, naming the plan and the helper", () => {
    const result = gate("decompose", PLAN_DESIGN_REVIEW_REQUIRED);
    expect(result).toContain("plan-design-review");
    expect(result).toContain(PLAN);
    expect(result).toContain("helper accept-plan-design-review");
  });

  it("opens decompose for an acceptance of the plan's current bytes", () => {
    expect(gate("decompose", accepted(REVIEWED))).toBeNull();
  });

  it("blocks decompose again when the plan was edited after acceptance, naming both digests", () => {
    const result = gate("decompose", accepted(REVIEWED), "the plan, edited after review");
    expect(result).toContain("changed after its design review was accepted");
    expect(result).toContain(sha256Hex(REVIEWED));
    expect(result).toContain(sha256Hex("the plan, edited after review"));
  });

  it("opens decompose when the review was skipped at init", () => {
    expect(gate("decompose", PLAN_DESIGN_REVIEW_SKIPPED)).toBeNull();
  });

  it("opens decompose for a graph initialized before the review existed", () => {
    expect(gate("decompose", undefined)).toBeNull();
  });

  it("reports the plan-alignment gap before the design review", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR, plan_design_review: PLAN_DESIGN_REVIEW_REQUIRED }),
      memoryProbe({ [PLAN]: REVIEWED }),
    );
    expect(result).toBe("plan-alignment (no plan-alignment.md found)");
  });

  it("reports an unreadable plan instead of treating it as unreviewed or reviewed", () => {
    const result = checkArtifacts(
      "decompose",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR, plan_design_review: accepted(REVIEWED) }),
      { ...memoryProbe({ [PLAN]: REVIEWED, [ALIGNMENT]: "alignment" }), sha256: () => { throw new Error("EACCES: permission denied"); } },
    );
    expect(result).toBe("architecture (plan unreadable: EACCES: permission denied)");
  });

  it("does not gate execute: a plan may be amended once Tasks exist", () => {
    expect(gate("execute", PLAN_DESIGN_REVIEW_REQUIRED)).toBeNull();
    expect(gate("execute", accepted(REVIEWED), "amended during execution")).toBeNull();
  });
});

describe("a refused decomposition reaches the re-spawn as data (ADR-0129, loom#328)", () => {
  const SPEC_DIR = "/fixtures/specs";
  const defects = ["Task T1: missing required 'depends_on' (use [] when the Task depends on none)"] as const;
  const block = renderDecomposeRetryBlock(defects);
  const PLAN = "/fixtures/plan.md";
  const PLAN_TEXT = "plan";
  const A1 = decomposeAgentId("a1");
  const refusedOf = (planText: string | null): DecomposeCapture => ({
    kind: "refused", agentId: A1, attempt: 3, defects,
    planSha256: planText === null ? null : value(parseArtifactDigest(sha256Hex(planText))),
  });
  const spawn = (
    prompt: string,
    capture: TaskGraph["decompose_capture"],
    options: Readonly<{ planFile?: string | null; artifacts?: ArtifactProbe }> = {},
  ) => validatePhaseOrder({ agentType: "loom:decompose-agent", prompt }, {
    loadState: () => ({
      current_phase: "decompose", verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
      spec_dir: SPEC_DIR, spec_file: null, plan_file: options.planFile === undefined ? PLAN : options.planFile, tasks: [], wave_gates: {},
      ...(capture === undefined ? {} : { decompose_capture: capture }),
    }),
    artifacts: options.artifacts ?? memoryProbe({ [PLAN]: PLAN_TEXT, [`${SPEC_DIR}/plan-alignment.md`]: "alignment" }),
  });
  const BLOCKED_WITHOUT_BLOCK = {
    kind: "block",
    message: "BLOCKED: The previous decomposition of this plan was refused. Append this block to the decompose-agent prompt " +
      `verbatim, so the retry answers every defect (or change the plan, when a defect is the plan's):\n\n${block}`,
  } as const;

  it("blocks a re-spawn over the refused plan whose prompt does not carry the retry block, naming the block to append", () => {
    expect(spawn("Decompose the plan.", refusedOf(PLAN_TEXT))).toEqual(BLOCKED_WITHOUT_BLOCK);
    expect(spawn(`Decompose the plan.\n\n${block}`, refusedOf(PLAN_TEXT))).toEqual({ kind: "allow" });
  });

  it("binds nothing once the plan has changed: the refusal's defects describe a plan that is gone", () => {
    expect(spawn("Decompose the plan.", refusedOf("the plan before its amendment"))).toEqual({ kind: "allow" });
  });

  it("binds a refusal of no recorded plan only while the run still records none", () => {
    expect(spawn("Decompose the plan.", refusedOf(null), { planFile: null })).toMatchObject({ kind: "block" });
  });

  it("blocks when the recorded plan cannot be read, since whether the refusal binds cannot be known", () => {
    const unreadable: ArtifactProbe = {
      ...memoryProbe({ [PLAN]: PLAN_TEXT, [`${SPEC_DIR}/plan-alignment.md`]: "alignment" }),
      sha256: () => { throw new Error("EACCES: permission denied"); },
    };
    const result = spawn("Decompose the plan.", refusedOf(PLAN_TEXT), { artifacts: unreadable });
    expect(result).toEqual({
      kind: "block",
      message: `BLOCKED: The run's plan '${PLAN}' is unreadable (EACCES: permission denied), so whether the refused decomposition ` +
        "still binds this spawn cannot be known; restore the plan, then re-spawn",
    });
  });

  it("asks nothing of a first spawn, or of one after an admitted capture", () => {
    expect(spawn("Decompose the plan.", undefined)).toEqual({ kind: "allow" });
    expect(spawn("Decompose the plan.", {
      kind: "admitted", payloadSha256: decomposeReplyOf({ tasks: [] }).digest, agentId: A1, attempt: 1,
    })).toEqual({ kind: "allow" });
  });
});

// ─── checkArtifacts — execute phase ──────────────────────────────────────────

describe("checkArtifacts — execute phase", () => {
  const SPEC_DIR = "/fixtures/specs";
  const PLAN = "/fixtures/plan.md";
  const ALIGNMENT = `${SPEC_DIR}/plan-alignment.md`;

  it("blocked when no plan.md", () => {
    const result = checkArtifacts("execute", baseState({ spec_dir: SPEC_DIR }), emptyProbe);
    expect(result).toBe("architecture (no plan.md found)");
  });

  it("blocked when plan-alignment.md absent and not skipped", () => {
    const result = checkArtifacts(
      "execute",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR }),
      memoryProbe({ [PLAN]: "plan" }),
    );
    expect(result).toBe("plan-alignment (no plan-alignment.md found)");
  });

  it("allowed when plan-alignment.md present", () => {
    const result = checkArtifacts(
      "execute",
      baseState({ plan_file: PLAN, spec_dir: SPEC_DIR }),
      memoryProbe({ [PLAN]: "plan", [ALIGNMENT]: "alignment" }),
    );
    expect(result).toBeNull();
  });

  it("allowed when plan-alignment IS skipped", () => {
    const result = checkArtifacts("execute", baseState({
      plan_file: PLAN,
      spec_dir: SPEC_DIR,
      skipped_phases: ["plan-alignment"],
    }), memoryProbe({ [PLAN]: "plan" }));
    expect(result).toBeNull();
  });
});

// ─── checkArtifacts — existing phases (regression) ──────────────────────────

describe("checkArtifacts — existing phases (regression)", () => {
  const SPEC = "/fixtures/spec.md";
  const MARKERS = "NEEDS CLARIFICATION\nNEEDS CLARIFICATION\nNEEDS CLARIFICATION\nNEEDS CLARIFICATION";

  it("brainstorm phase always allowed (no prereq)", () => {
    expect(checkArtifacts("brainstorm", baseState(), emptyProbe)).toBeNull();
  });

  it("specify blocked when no brainstorm.md in spec_dir", () => {
    expect(checkArtifacts("specify", baseState({ spec_dir: "/fixtures/specs" }), emptyProbe))
      .toBe("brainstorm (no brainstorm.md found in /fixtures/specs)");
  });

  it("specify allowed when brainstorm IS skipped", () => {
    expect(checkArtifacts(
      "specify",
      baseState({ spec_dir: "/fixtures/specs", skipped_phases: ["brainstorm"] }),
      emptyProbe,
    )).toBeNull();
  });

  it("clarify blocked when no spec.md", () => {
    expect(checkArtifacts("clarify", baseState(), emptyProbe)).toBe("specify (no spec.md found)");
  });

  it("clarify allowed when spec.md exists", () => {
    expect(checkArtifacts("clarify", baseState({ spec_file: SPEC }), memoryProbe({ [SPEC]: "spec" }))).toBeNull();
  });

  it("architecture blocked when no spec.md", () => {
    expect(checkArtifacts("architecture", baseState(), emptyProbe)).toBe("specify (no spec.md found)");
  });

  it("architecture allowed when spec.md exists with no NEEDS CLARIFICATION markers", () => {
    expect(checkArtifacts(
      "architecture",
      baseState({ spec_file: SPEC }),
      memoryProbe({ [SPEC]: "no markers here" }),
    )).toBeNull();
  });

  it("architecture blocked when spec.md has >3 NEEDS CLARIFICATION markers and clarify not skipped", () => {
    expect(checkArtifacts(
      "architecture",
      baseState({ spec_file: SPEC }),
      memoryProbe({ [SPEC]: MARKERS }),
    )).toContain("clarify");
  });

  it("architecture allowed when clarify is skipped even with markers", () => {
    expect(checkArtifacts("architecture", baseState({
      spec_file: SPEC,
      skipped_phases: ["clarify"],
    }), memoryProbe({ [SPEC]: MARKERS }))).toBeNull();
  });

  it("architecture blocked when spec.md is present but unreadable", () => {
    // The port reports the file as present and then throws on read — the shape
    // an EACCES spec.md has. The gate must report it, not treat it as absent.
    const denied = (): string => { throw new Error("EACCES: permission denied"); };
    const unreadable: ArtifactProbe = {
      exists: (path: string) => path === SPEC,
      readText: denied,
      sha256: denied,
      findFile: () => null,
    };
    const result = checkArtifacts("architecture", baseState({ spec_file: SPEC }), unreadable);
    expect(result).toContain("spec.md unreadable");
    expect(result).toContain("EACCES");
  });
});

// ─── artifactProbeOf — the shell half of the seam ────────────────────────────

describe("artifactProbeOf", () => {
  let tmp: string;
  let graph: string;

  beforeEach(() => {
    tmp = makeTmpDir();
    mkdirSync(join(tmp, ".claude", "state"), { recursive: true });
    graph = join(tmp, ".claude", "state", "active_task_graph.json");
  });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  const writeSpec = (): string => {
    mkdirSync(join(tmp, "specs", "sub"), { recursive: true });
    return writeFile(join(tmp, "specs", "sub"), "spec.md", "of the project");
  };

  it("reads a relative artifact in the project that owns the graph, asking Git for that project once", () => {
    const spec = writeSpec();
    // The script holds one answer: a second question fails the case.
    const probe = artifactProbeOf(graph, scriptedGitSpawn([answered(`${tmp}\n`)]).spawn);
    expect([probe.exists("specs/sub/spec.md"), probe.exists("specs/absent.md")]).toEqual([true, false]);
    expect([probe.readText("specs/sub/spec.md"), probe.sha256("specs/sub/spec.md")]).toEqual(["of the project", sha256Hex("of the project")]);
    expect([probe.findFile("specs", "spec.md"), probe.findFile("specs", "absent.md")]).toEqual([spec, null]);
    expect(probe.project()).toEqual({ ok: true, value: tmp });
  });

  it("reads an absolute artifact as named, never asking for the project", () => {
    const spec = writeSpec();
    const probe = artifactProbeOf(graph, scriptedGitSpawn([]).spawn);
    expect([probe.exists(spec), probe.readText(spec), probe.sha256(spec), probe.findFile(join(tmp, "specs"), "spec.md")])
      .toEqual([true, "of the project", sha256Hex("of the project"), spec]);
  });

  it("throws from every relative read, saying why, when the graph's project cannot be known", () => {
    writeSpec();
    const probe = artifactProbeOf(graph, scriptedGitSpawn([failedToStart("spawnSync git ENOENT", "ENOENT")]).spawn);
    const unknown = `the project of the TaskGraph ${graph} cannot be determined: git rev-parse could not start: spawnSync git ENOENT`;
    expect(probe.project()).toEqual({ ok: false, error: unknown });
    for (const read of [
      () => probe.exists("specs/sub/spec.md"), () => probe.readText("specs/sub/spec.md"),
      () => probe.sha256("specs/sub/spec.md"), () => probe.findFile("specs", "spec.md"),
    ]) expect(read).toThrow(unknown);
  });

  it("propagates a read failure for a present-but-unreadable artifact", () => {
    const spec = writeFile(tmp, "spec.md", "content");
    const probe = artifactProbeOf(graph);
    chmodSync(spec, 0o000);
    try {
      expect(probe.exists(spec)).toBe(true);
      // The gate turns this throw into "spec.md unreadable" rather than
      // silently reading the spec as marker-free.
      expect(() => probe.readText(spec)).toThrow();
    } finally {
      chmodSync(spec, 0o644); // restore for cleanup
    }
  });
});
