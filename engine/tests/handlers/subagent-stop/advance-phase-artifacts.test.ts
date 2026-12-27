/**
 * Phase-artifact authority: which transcript write may become `spec_file`.
 *
 * `advance-phase` extracted artifacts from the transcript and then judged them
 * with a WEAKER rule than the Pi shell used for the same field: containment in
 * the shared `.claude/specs` root rather than in the run's own `spec_dir`. A
 * sibling run's `spec.md` — or a path carrying `..` segments, which the
 * parser's `includes(specDir)` filter let through — could therefore replace the
 * authoritative spec every later transition reads, on Claude Code only.
 *
 * Both harnesses now cross `core/phase-artifact-paths`. These tests enter the
 * artifact-write block with a real transcript, which no earlier test did: the
 * existing "locked Phase advances" case never supplied
 * `agent_transcript_path`, so the guarded branch was never executed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { CANONICAL_SPEC } from "../../fixtures/spec-index-fixture";
import advancePhaseHandler from "../../../src/handlers/subagent-stop/advance-phase";
import { SUBAGENT_DIR } from "../../../src/config";
import { StateManager } from "../../../src/state-manager";
import type { TaskGraph } from "../../../src/types";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

function mkState(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return {
    current_phase: "specify",
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: [],
    wave_gates: {},
    ...overrides,
  };
}

/** One `Write` tool call, in the shape the transcript parser reads. */
const writeLine = (filePath: string): string =>
  JSON.stringify({
    message: { content: [{ type: "tool_use", name: "Write", input: { file_path: filePath } }] },
  }) + "\n";

describe("advance-phase artifact authority", () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = canonicalTempDir("loom-artifact-authority-");
    origCwd = process.cwd();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function withPhaseState(session: string, state: TaskGraph, run: () => Promise<void>): Promise<void> {
    const statePath = join(tmpDir, `${session}.json`);
    const pointerPath = join(SUBAGENT_DIR, `${session}.task_graph`);
    writeFileSync(statePath, JSON.stringify(state));
    mkdirSync(SUBAGENT_DIR, { recursive: true });
    writeFileSync(pointerPath, statePath);
    return run().finally(() => rmSync(pointerPath, { force: true }));
  }

  /** A readable spec.md under `relativeDir`, returned as its transcript path. */
  function plantSpec(relativeDir: string, source = CANONICAL_SPEC): string {
    const directory = join(tmpDir, relativeDir);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "spec.md");
    writeFileSync(path, source);
    return path;
  }

  const specifyResult = (session: string, transcriptPath: string) => advancePhaseHandler(JSON.stringify({
    session_id: session,
    agent_id: "specify-artifact-agent",
    agent_type: "specify-agent",
    agent_transcript_path: transcriptPath,
  }), []);

  it("rejects out-of-scope spec_dir before transcript discovery or persistence", async () => {
    const session = `artifact-invalid-spec-dir-${process.pid}-${Date.now()}`;
    const outside = join(tmpDir, "outside-specs");
    const specPath = plantSpec("outside-specs");
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(specPath));
    const initial = mkState({ spec_dir: outside });

    await withPhaseState(session, initial, async () => {
      const result = await specifyResult(session, transcript);
      expect(result).toEqual({
        kind: "error",
        message: `advance-phase: spec_dir ${outside} is outside .claude/specs or is not project-relative; phase NOT advanced`,
      });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf8"))).toEqual(initial);
    });
  });

  it("records the run's own spec.md by its project-relative path and advances on it", async () => {
    const session = `artifact-own-${process.pid}-${Date.now()}`;
    const specDir = ".claude/specs/2026-08-29-own";
    // The transcript names the write by its absolute path; the graph must not
    // keep that spelling, or the run cannot move to another checkout (ADR-0107).
    const specPath = plantSpec(specDir);
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(specPath));

    await withPhaseState(session, mkState({ spec_dir: specDir }), async () => {
      const result = await specifyResult(session, transcript);
      expect(result).toMatchObject({ kind: "passthrough" });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
        current_phase: "architecture",
        spec_file: `${specDir}/spec.md`,
        phase_artifacts: { specify: `${specDir}/spec.md` },
      });
    });
  });

  it("records an architecture agent's absolute plan write project-relative in plan_file and phase_artifacts", async () => {
    const session = `artifact-plan-${process.pid}-${Date.now()}`;
    const specDir = ".claude/specs/2026-11-26-thing";
    // Not the slug name: only the transcript can name this plan.
    const plan = ".claude/plans/2026-11-26-thing-no-mail.md";
    mkdirSync(join(tmpDir, ".claude/plans"), { recursive: true });
    writeFileSync(join(tmpDir, plan), "# plan\n");
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(join(tmpDir, plan)));
    const state = mkState({ current_phase: "architecture", spec_dir: specDir, skipped_phases: ["plan-alignment"] });

    await withPhaseState(session, state, async () => {
      const result = await advancePhaseHandler(JSON.stringify({
        session_id: session,
        agent_id: "architecture-artifact-agent",
        agent_type: "architecture-agent",
        agent_transcript_path: transcript,
      }), []);
      expect(result).toMatchObject({ kind: "passthrough" });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"))).toMatchObject({
        current_phase: "decompose",
        plan_file: plan,
        phase_artifacts: { architecture: plan },
      });
    });
  });

  it("refuses to adopt a sibling run's spec.md as this run's authoritative spec", async () => {
    const session = `artifact-sibling-${process.pid}-${Date.now()}`;
    const ownSpecDir = ".claude/specs/2026-08-29-mine";
    const siblingSpec = plantSpec(".claude/specs/2026-07-01-other");
    mkdirSync(join(tmpDir, ownSpecDir), { recursive: true });
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(siblingSpec));

    await withPhaseState(session, mkState({ spec_dir: ownSpecDir }), async () => {
      const result = await specifyResult(session, transcript);
      // The run's own directory holds no spec.md, so nothing is readable and
      // the transition refuses — but the decisive fact is on disk.
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("no readable spec.md") });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8")).spec_file).toBeNull();
    });
  });

  it("refuses a sibling spec reached through `..` segments the parser's substring filter admits", async () => {
    const session = `artifact-traversal-${process.pid}-${Date.now()}`;
    const ownSpecDir = ".claude/specs/2026-08-29-mine";
    const siblingSpec = plantSpec(".claude/specs/2026-07-01-other");
    mkdirSync(join(tmpDir, ownSpecDir), { recursive: true });
    // Built by hand, NOT with `join`: join collapses `..` lexically and would
    // produce the plain sibling path, which the parser's substring filter
    // already rejects. This keeps the run's own spec_dir as a literal substring
    // of the written path while resolving into the sibling run — only resolved
    // containment separates the two.
    const disguised = `${tmpDir}/${ownSpecDir}/../2026-07-01-other/spec.md`;
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(disguised));

    await withPhaseState(session, mkState({ spec_dir: ownSpecDir }), async () => {
      // The sibling spec really is readable, so the refusal is about scope and
      // not about a missing file.
      expect(existsSync(siblingSpec)).toBe(true);
      const result = await specifyResult(session, transcript);
      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("no readable spec.md") });
      const persisted = JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"));
      expect(persisted.spec_file).toBeNull();
    });
  });

  it("rejects a foreign transcript spec through the real handler when cwd and graph roots differ", async () => {
    const session = `artifact-split-root-${process.pid}-${Date.now()}`;
    const graphRoot = join(tmpDir, "graph-root");
    const runtimeRoot = join(tmpDir, "runtime-root");
    const statePath = join(graphRoot, "custom", "state.json");
    const pointerPath = join(SUBAGENT_DIR, `${session}.task_graph`);
    const specDir = ".claude/specs/2026-09-22-split-root";
    mkdirSync(join(graphRoot, specDir), { recursive: true });
    mkdirSync(join(graphRoot, "custom"), { recursive: true });
    mkdirSync(join(runtimeRoot, specDir), { recursive: true });
    writeFileSync(join(graphRoot, specDir, "spec.md"), CANONICAL_SPEC);
    const foreignSpec = join(runtimeRoot, specDir, "spec.md");
    writeFileSync(foreignSpec, "# Foreign runtime spec\n");
    const transcript = join(runtimeRoot, "transcript.jsonl");
    writeFileSync(transcript, writeLine(foreignSpec));
    writeFileSync(statePath, JSON.stringify(mkState({ spec_dir: specDir })));
    mkdirSync(SUBAGENT_DIR, { recursive: true });
    writeFileSync(pointerPath, statePath);
    expect(spawnSync("git", ["init", "--quiet"], { cwd: graphRoot }).status).toBe(0);
    process.chdir(runtimeRoot);
    try {
      expect(await specifyResult(session, transcript)).toMatchObject({ kind: "passthrough" });
      expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
        current_phase: "architecture",
        spec_file: null,
        phase_artifacts: { specify: `${specDir}/spec.md` },
      });
    } finally {
      process.chdir(tmpDir);
      rmSync(pointerPath, { force: true });
    }
  });

  it("resolves a noncanonical LOOM_STATE_PATH against its owning Git project", async () => {
    const session = `artifact-custom-state-${process.pid}-${Date.now()}`;
    expect(spawnSync("git", ["init", "--quiet"], { cwd: tmpDir }).status).toBe(0);
    const statePath = join(tmpDir, "custom", "state.json");
    const pointerPath = join(SUBAGENT_DIR, `${session}.task_graph`);
    const specDir = ".claude/specs/2026-08-29-custom-state";
    plantSpec(specDir);
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(`${specDir}/spec.md`));
    mkdirSync(join(tmpDir, "custom"), { recursive: true });
    writeFileSync(statePath, JSON.stringify(mkState({ spec_dir: specDir })));
    mkdirSync(SUBAGENT_DIR, { recursive: true });
    writeFileSync(pointerPath, statePath);
    const previous = process.env.LOOM_STATE_PATH;
    process.env.LOOM_STATE_PATH = statePath;
    try {
      expect(await specifyResult(session, transcript)).toMatchObject({ kind: "passthrough" });
      expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
        current_phase: "architecture",
        spec_file: `${specDir}/spec.md`,
      });
    } finally {
      if (previous === undefined) delete process.env.LOOM_STATE_PATH;
      else process.env.LOOM_STATE_PATH = previous;
      rmSync(pointerPath, { force: true });
    }
  });

  it("says that discovery failed, and stays, when the spec no agent wrote cannot be read", async () => {
    const session = `artifact-undiscoverable-${process.pid}-${Date.now()}`;
    const specDir = ".claude/specs/2026-12-27-loop";
    const spec = `${specDir}/spec.md`;
    mkdirSync(join(tmpDir, specDir), { recursive: true });
    symlinkSync(join(tmpDir, spec), join(tmpDir, spec));

    await withPhaseState(session, mkState({ spec_dir: specDir, spec_file: spec }), async () => {
      expect(await specifyResult(session, "")).toEqual({
        kind: "error",
        message: expect.stringContaining(`advance-phase: phase artifact discovery failed: cannot access phase artifact ${spec}: `),
      });
      expect(JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8")).current_phase).toBe("specify");
    });
  });

  it("does not advance on a judgement whose spec_file another writer replaced before the lock", async () => {
    const session = `artifact-authority-race-${process.pid}-${Date.now()}`;
    const specDir = ".claude/specs/2026-12-27-race";
    const replaced = `${specDir}/nested/spec.md`;
    plantSpec(specDir);

    await withPhaseState(session, mkState({ spec_dir: specDir }), async () => {
      const path = join(tmpDir, `${session}.json`);
      const original = StateManager.prototype.updateAndReturn;
      const locked = vi.spyOn(StateManager.prototype, "updateAndReturn").mockImplementationOnce(async function (
        this: StateManager,
        mutate,
      ) {
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), spec_file: replaced }));
        return original.call(this, mutate);
      });
      try {
        expect(await specifyResult(session, "")).toEqual({
          kind: "error",
          message: "advance-phase: specify completed but locked phase transition is not ready: " +
            "TaskGraph phase artifact authority changed after filesystem observation; phase NOT advanced",
        });
        expect(JSON.parse(readFileSync(path, "utf-8"))).toMatchObject({ current_phase: "specify", spec_file: replaced, phase_artifacts: {} });
      } finally {
        locked.mockRestore();
      }
    });
  });

  it("refuses the artifact write itself when the Phase advances under the transcript", async () => {
    const session = `artifact-race-${process.pid}-${Date.now()}`;
    const specDir = ".claude/specs/2026-08-29-race";
    const specPath = plantSpec(specDir);
    const transcript = join(tmpDir, "transcript.jsonl");
    writeFileSync(transcript, writeLine(specPath));

    await withPhaseState(session, mkState({ spec_dir: specDir }), async () => {
      const originalUpdate = StateManager.prototype.update;
      const update = vi.spyOn(StateManager.prototype, "update").mockImplementationOnce(async function (
        this: StateManager,
        mutate,
      ) {
        const path = join(tmpDir, `${session}.json`);
        const current = JSON.parse(readFileSync(path, "utf-8"));
        writeFileSync(path, JSON.stringify({ ...current, current_phase: "architecture" }));
        return originalUpdate.call(this, mutate);
      });
      try {
        const result = await specifyResult(session, transcript);
        expect(result).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining("already past") });
        const persisted = JSON.parse(readFileSync(join(tmpDir, `${session}.json`), "utf-8"));
        expect(persisted.current_phase).toBe("architecture");
        expect(persisted.spec_file).toBeNull();
        expect(persisted.phase_artifacts).toEqual({});
      } finally {
        update.mockRestore();
      }
    });
  });
});
