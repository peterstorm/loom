/**
 * A phase ends only when the later phase's parser accepts its artifact
 * (ADR-0202, loom#329): the same table through Claude Code's SubagentStop and
 * Pi's settlement, then what each harness does with the refusal.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPhaseAgentPiResult } from "../../../../pi/subagent-result";
import { subagentDir } from "../../../src/config";
import { PHASE_END_MAX_BLOCKS } from "../../../src/core/phase-end-refusal";
import { surfaceStopCheckNotes } from "../../../src/handlers/post-tool-use/surface-stop-check-notes";
import advancePhase from "../../../src/handlers/subagent-stop/advance-phase";
import type { PhaseEndBlockCounter } from "../../../src/handlers/subagent-stop/stop-block-counters";
import { StateManager } from "../../../src/state-manager";
import type { HookResult, Phase, TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { handedBackText } from "../../fixtures/decompose-capture";
import { CANONICAL_SPEC, specWithMarkers } from "../../fixtures/spec-index-fixture";

const SPEC_DIR = ".claude/specs/2026-12-27-run";
const SPEC = `${SPEC_DIR}/spec.md`;
const PLAN = ".claude/plans/2026-12-27-run.md";
const OTHER_PLAN = ".claude/plans/2026-12-27-draft.md";
const RULE = ".claude/linter/rules/inv-1.json";

const invariantPlan = (...fields: readonly string[]): string =>
  ["# Plan", "", "## Invariants", "", "### INV-1: Rule", "", ...fields, "**Owner module:** none", "**Unowned reason:** a prohibition", ""].join("\n");
const CHECKABLE_PLAN = invariantPlan("**Tier:** checkable", `**Rule file:** \`${RULE}\``);
const GOOD_RULE = JSON.stringify({ kind: "regex", name: "inv-1", description: "d", extensions: [".ts"], pattern: "x", fixHint: "f", enabled: true });

type PhaseAgent = "specify" | "clarify" | "architecture";
type Files = Readonly<Record<string, string>>;

let root: string;
let session: string;
let runs = 0;

beforeEach(() => {
  root = canonicalTempDir("loom-phase-end-");
  session = `phase-end-${process.pid}-${runs++}`;
  mkdirSync(join(root, ".claude/state"), { recursive: true });
  mkdirSync(subagentDir(), { recursive: true });
  writeFileSync(join(subagentDir(), `${session}.task_graph`), statePath());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const statePath = (): string => join(root, ".claude/state/active_task_graph.json");
const graph = (): TaskGraph => JSON.parse(readFileSync(statePath(), "utf-8")) as TaskGraph;
const counterPath = (agent = "agent-1"): string => join(subagentDir(), `${session}.${agent}.phase-end-stop-check.json`);

function plant(files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function start(phase: Phase, overrides: Partial<TaskGraph> = {}): void {
  writeFileSync(statePath(), JSON.stringify({
    current_phase: phase, phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
    spec_dir: SPEC_DIR, tasks: [], wave_gates: {}, ...overrides,
  }));
}

type StopOptions = Readonly<{ agentId?: string | null; handedBack?: boolean; transcript?: boolean; blocks?: PhaseEndBlockCounter }>;

/** The agent's SubagentStop, after Write calls for `writes`. Its blocks are counted in files unless `blocks` is given. */
async function claudeStop(phase: PhaseAgent, writes: readonly string[], options: StopOptions = {}): Promise<HookResult> {
  const { agentId = "agent-1", handedBack = false, transcript = true, blocks } = options;
  const path = join(root, "transcript.jsonl");
  const lines = writes.map((file, index) => JSON.stringify({
    type: "assistant",
    message: { id: `w${index}`, role: "assistant", content: [{ type: "tool_use", id: `w${index}`, name: "Write", input: { file_path: join(root, file) } }] },
  }));
  writeFileSync(path, `${[...lines, ...(handedBack ? [handedBackText("done")] : [])].join("\n")}\n`);
  return advancePhase(JSON.stringify({
    session_id: session, agent_type: `loom:${phase}-agent`, agent_transcript_path: transcript ? path : "",
    ...(agentId === null ? {} : { agent_id: agentId }),
  }), [], blocks);
}

/** The same agent's finished Pi result: its processing errors, which the parent model reads. */
async function piResult(phase: PhaseAgent, writes: readonly string[]): Promise<readonly string[]> {
  const applied = await applyPhaseAgentPiResult({
    store: StateManager.fromPath(statePath())!,
    agentType: `${phase}-agent`,
    completedPhase: phase,
    result: {
      agent: `${phase}-agent`, task: phase, exitCode: 0,
      messages: [{ role: "assistant", content: writes.map((path, index) => ({ type: "toolCall", id: `w${index}`, name: "write", arguments: { path } })) }],
    },
    now: "2026-12-27T00:00:00.000Z",
    phaseArtifactBaseDir: root,
  });
  return applied.processingErrors;
}

/** Each harness's refusal of the phase end, or null when the phase ended. */
const HARNESSES: readonly (readonly [string, (phase: PhaseAgent, writes: readonly string[]) => Promise<string | null>])[] = [
  ["Claude Code", async (phase, writes) => {
    const result = await claudeStop(phase, writes);
    return result.kind === "block" || result.kind === "error" ? result.message ?? "" : null;
  }],
  ["Pi", async (phase, writes) => (await piResult(phase, writes)).join("\n") || null],
];

describe.each(HARNESSES)("the end of a phase on %s", (_harness, end) => {
  it.each<readonly [string, PhaseAgent, Files, string]>([
    ["a spec that is no canonical specification (B6)", "specify", { [SPEC]: "# spec\n" }, `spec file ${SPEC} is not a canonical specification`],
    ["such a spec with enough markers for clarify", "specify", { [SPEC]: "NEEDS CLARIFICATION\n".repeat(9) }, "is not a canonical specification"],
    ["a spec that clarify left non-canonical", "clarify", { [SPEC]: "# spec\n" }, "is not a canonical specification"],
    ["a plan with a broken executable model (B5)", "architecture", { [PLAN]: invariantPlan() }, "INV-1 (\"Rule\"): missing '**Tier:**'"],
    ["a plan whose rule file is absent", "architecture", { [PLAN]: CHECKABLE_PLAN }, `INV-1: cannot read rule file '${RULE}'`],
    ["a rule file the linter cannot load (B10)", "architecture",
      { [PLAN]: CHECKABLE_PLAN, [RULE]: JSON.stringify({ kind: "regex", name: "inv-1" }) }, `INV-1: Rule file ${RULE}`],
    ["two plans (B12)", "architecture", { [PLAN]: "# Plan\n", [OTHER_PLAN]: "# Draft\n" }, `this run has 2 plans on disk: ${PLAN}, ${OTHER_PLAN}`],
  ])("refuses %s, in that parser's words, and stays", async (_name, phase, files, message) => {
    plant(files);
    start(phase);
    expect(await end(phase, Object.keys(files))).toContain(message);
    expect(graph()).toMatchObject({ current_phase: phase, phase_artifacts: {} });
  });

  it.each<readonly [string, PhaseAgent, Files, Phase]>([
    ["a canonical spec", "specify", { [SPEC]: CANONICAL_SPEC }, "architecture"],
    ["a canonical spec with many markers", "specify", { [SPEC]: specWithMarkers(4) }, "clarify"],
    ["a clarified spec", "clarify", { [SPEC]: CANONICAL_SPEC }, "architecture"],
    ["a plan without models", "architecture", { [PLAN]: "# Plan\n" }, "plan-alignment"],
    ["a plan whose rule loads", "architecture", { [PLAN]: CHECKABLE_PLAN, [RULE]: GOOD_RULE }, "plan-alignment"],
    ["one plan under another name", "architecture", { [OTHER_PLAN]: "# Plan\n" }, "plan-alignment"],
  ])("accepts %s", async (_name, phase, files, next) => {
    plant(files);
    start(phase);
    expect(await end(phase, Object.keys(files))).toBeNull();
    expect(graph().current_phase).toBe(next);
  });

  it("records neither of two plans, and ends once one is left", async () => {
    plant({ [PLAN]: "# Plan\n", [OTHER_PLAN]: "# Draft\n" });
    start("architecture");
    expect(await end("architecture", [PLAN, OTHER_PLAN])).toContain("2 plans");
    expect(graph().plan_file).toBeNull();
    rmSync(join(root, PLAN));
    expect(await end("architecture", [PLAN, OTHER_PLAN])).toBeNull();
    expect(graph()).toMatchObject({ current_phase: "plan-alignment", plan_file: OTHER_PLAN });
  });

  // A limit ADR-0202 states: the refused pair is not remembered.
  it("judges an agent that writes neither of two refused plans on the slug plan alone", async () => {
    plant({ [PLAN]: "# Plan\n", [OTHER_PLAN]: "# Draft\n" });
    start("architecture");
    expect(await end("architecture", [PLAN, OTHER_PLAN])).toContain("2 plans");
    expect(await end("architecture", [])).toBeNull();
    expect(graph()).toMatchObject({ current_phase: "plan-alignment", plan_file: PLAN });
  });

  it("refuses a written spec it cannot read, and records nothing", async () => {
    mkdirSync(join(root, SPEC_DIR), { recursive: true });
    symlinkSync(join(root, SPEC), join(root, SPEC));
    start("specify");
    expect(await end("specify", [SPEC])).toContain(`cannot access phase artifact ${SPEC}`);
    expect(graph()).toMatchObject({ current_phase: "specify", spec_file: null });
  });

  it("counts the recorded plan of a loop-back beside a newly named one", async () => {
    plant({ [PLAN]: "# Plan\n", [OTHER_PLAN]: "# New\n" });
    start("architecture", { plan_file: PLAN });
    expect(await end("architecture", [OTHER_PLAN])).toContain(`${PLAN}, ${OTHER_PLAN}`);
    expect(graph().plan_file).toBe(PLAN);
  });

  // A run in flight: an older engine recorded the document, and the re-spawned agent edits it in place.
  it.each<readonly [string, PhaseAgent, Partial<TaskGraph>, string, string, string]>([
    ["spec", "specify", { spec_file: SPEC }, SPEC, "# spec\n", CANONICAL_SPEC],
    ["plan", "architecture", { plan_file: PLAN }, PLAN, invariantPlan(), invariantPlan("**Tier:** advisory")],
  ])("judges a recorded %s its agent only edited, and ends once it is repaired", async (_name, phase, recorded, path, broken, repaired) => {
    plant({ [path]: broken });
    start(phase, recorded);
    expect(await end(phase, [])).toContain(path);
    expect(graph().current_phase).toBe(phase);
    plant({ [path]: repaired });
    expect(await end(phase, [])).toBeNull();
    expect(graph().current_phase).not.toBe(phase);
  });

  it("lets a written plan take the place of a recorded one that is gone", async () => {
    plant({ [OTHER_PLAN]: "# New\n" });
    start("architecture", { plan_file: PLAN });
    expect(await end("architecture", [OTHER_PLAN])).toBeNull();
    expect(graph().plan_file).toBe(OTHER_PLAN);
  });
});

describe("a refused phase end on Claude Code", () => {
  const drain = () => surfaceStopCheckNotes({ session_id: session, tool_name: "Agent" });
  const contextOf = (result: HookResult): string => result.kind === "post-tool-use-context" ? result.context : "";

  beforeEach(() => {
    plant({ [PLAN]: invariantPlan() });
    start("architecture");
  });

  it("holds the same agent open, and advances when it repaired the plan", async () => {
    expect(await claudeStop("architecture", [PLAN])).toMatchObject({ kind: "block", message: expect.stringContaining("block 1 of 3") });
    expect(drain()).toEqual({ kind: "passthrough" });
    plant({ [PLAN]: invariantPlan("**Tier:** advisory") });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await claudeStop("architecture", [PLAN])).toEqual({ kind: "passthrough" });
      expect(stderr.mock.calls).toEqual([["Phase advanced: architecture → plan-alignment\n"]]);
    } finally {
      stderr.mockRestore();
    }
    expect(graph().current_phase).toBe("plan-alignment");
    expect(existsSync(counterPath())).toBe(false);
  });

  it("settles refused at the cap, tells the orchestrator, and never advances", async () => {
    for (let block = 1; block <= PHASE_END_MAX_BLOCKS; block++) {
      expect(await claudeStop("architecture", [PLAN])).toMatchObject({ kind: "block", message: expect.stringContaining(`block ${block} of 3`) });
    }
    expect(await claudeStop("architecture", [PLAN])).toMatchObject({
      kind: "error", message: expect.stringMatching(/missing '\*\*Tier:\*\*'[\s\S]*phase NOT advanced.*held open 3 times/u),
    });
    expect(graph().current_phase).toBe("architecture");
    expect(existsSync(counterPath())).toBe(false);
    expect(contextOf(drain())).toMatch(/- architecture: .*[\s\S]*missing '\*\*Tier:\*\*'[\s\S]*Re-spawn its agent/u);
    expect(drain()).toEqual({ kind: "passthrough" });
  });

  it("counts each agent's blocks apart", async () => {
    await claudeStop("architecture", [PLAN]);
    expect(await claudeStop("architecture", [PLAN], { agentId: "agent-2" })).toMatchObject({ message: expect.stringContaining("block 1 of 3") });
  });

  it.each<readonly [string, StopOptions, string]>([
    ["already handed back", { handedBack: true }, "it already handed back"],
    ["carries no agent_id", { agentId: null }, "its stop carries no agent_id"],
    ["has no transcript", { transcript: false }, "its transcript is unavailable"],
  ])("settles at once when the agent %s", async (_name, options, why) => {
    expect(await claudeStop("architecture", [PLAN], options)).toMatchObject({ kind: "error", message: expect.stringContaining(why) });
    expect(graph().current_phase).toBe("architecture");
    expect(contextOf(drain())).toContain("missing '**Tier:**'");
  });

  it("settles when the block count cannot be read, rather than block without end", async () => {
    writeFileSync(counterPath(), "{broken");
    expect(await claudeStop("architecture", [PLAN])).toMatchObject({ kind: "error", message: expect.stringContaining("cannot be read") });
    expect(graph().current_phase).toBe("architecture");
  });

  /** A counter with no block issued, whose file can be neither written nor removed. */
  const READ_ONLY_COUNTER: PhaseEndBlockCounter = {
    issued: () => ({ kind: "count", blocks: 0 }),
    record: () => { throw new Error("EROFS: counter directory is read-only"); },
    clear: () => { throw new Error("EROFS: counter directory is read-only"); },
  };

  it("settles when a block cannot be counted, and still tells the orchestrator", async () => {
    expect(await claudeStop("architecture", [PLAN], { blocks: READ_ONLY_COUNTER })).toMatchObject({
      kind: "error", message: expect.stringContaining("this block cannot be counted: EROFS"),
    });
    expect(graph().current_phase).toBe("architecture");
    expect(contextOf(drain())).toContain("missing '**Tier:**'");
  });

  it("ends an accepted phase though its count cannot be cleared", async () => {
    plant({ [PLAN]: invariantPlan("**Tier:** advisory") });
    expect(await claudeStop("architecture", [PLAN], { blocks: READ_ONLY_COUNTER })).toEqual({ kind: "passthrough" });
    expect(graph().current_phase).toBe("plan-alignment");
  });

  it("says so when the orchestrator could not be told", async () => {
    // A directory where the note belongs: the note cannot replace it.
    const note = join(subagentDir(), `${session}.phase-refused.architecture.stop-check-note.json`);
    mkdirSync(note);
    try {
      expect(await claudeStop("architecture", [PLAN], { handedBack: true })).toMatchObject({
        kind: "error", message: expect.stringContaining(`The orchestrating session could not be told: ${note}: `),
      });
    } finally {
      rmSync(note, { recursive: true });
    }
  });

  // Without a transcript no plan is observed, so the one-plan rule cannot be applied: the slug plan is judged.
  it("does not count plans without a transcript to name them", async () => {
    plant({ [PLAN]: "# Plan\n", [OTHER_PLAN]: "# Draft\n" });
    expect(await claudeStop("architecture", [PLAN, OTHER_PLAN], { transcript: false })).toEqual({ kind: "passthrough" });
    expect(graph()).toMatchObject({ current_phase: "plan-alignment", plan_file: PLAN });
  });

  it("a missing plan is no defect of a document: it is refused as before, without a hold", async () => {
    rmSync(join(root, PLAN));
    expect(await claudeStop("architecture", [])).toMatchObject({ kind: "error", message: expect.stringContaining("no readable plan artifact") });
    expect(drain()).toEqual({ kind: "passthrough" });
  });
});
