import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import setPhase from "../../../src/handlers/helpers/set-phase";
import { StateManager } from "../../../src/state-manager";
import type { TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { CANONICAL_SPEC } from "../../fixtures/spec-index-fixture";

const CLI_PATH = join(__dirname, "../../../src/cli.ts");

function makeTmpDir(): string {
  // mkdtempSync, not a Date.now()+Math.random() name: the OS guarantees the
  // directory is fresh and exclusively ours, where the hand-rolled name only
  // made a collision unlikely and mkdirSync({recursive:true}) would silently
  // ADOPT one that already existed. Canonical, because a StateManager opened
  // in-process refuses a graph under a symlink, as macOS's `/var` is.
  return canonicalTempDir("loom-sp-");
}

function minimalGraph(overrides: Partial<TaskGraph> = {}): TaskGraph {
  return {
    current_phase: "plan-alignment",
    phase_artifacts: { architecture: "/tmp/plan.md" },
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: [],
    wave_gates: {},
    ...overrides,
  };
}

describe("set-phase helper", () => {
  let tmpDir: string;
  let statePath: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    // Create a fake git repo so TASK_GRAPH_PATH resolves correctly
    const stateDir = join(tmpDir, ".claude", "state");
    mkdirSync(stateDir, { recursive: true });
    execSync("git init", { cwd: tmpDir, stdio: "ignore" });

    statePath = join(stateDir, "active_task_graph.json");
    writeFileSync(statePath, JSON.stringify(minimalGraph(), null, 2));
    chmodSync(statePath, 0o444);
  });

  afterEach(() => {
    if (existsSync(statePath)) chmodSync(statePath, 0o644);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function runSetPhase(args: string[]): { exitCode: number; stderr: string } {
    try {
      const stderr = execSync(
        `bun "${CLI_PATH}" helper set-phase ${args.join(" ")}`,
        { cwd: tmpDir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
      );
      return { exitCode: 0, stderr: stderr ?? "" };
    } catch (e: unknown) {
      const err = e as { status: number; stderr: string };
      return { exitCode: err.status, stderr: err.stderr ?? "" };
    }
  }

  function readState(): TaskGraph {
    return JSON.parse(readFileSync(statePath, "utf-8"));
  }

  it("valid phase updates current_phase in state", () => {
    const { exitCode } = runSetPhase(["--phase", "architecture"]);
    expect(exitCode).toBe(0);

    const state = readState();
    expect(state.current_phase).toBe("architecture");
    expect(state.updated_at).toBeDefined();
  });

  it("--clear-artifact removes the key from phase_artifacts", () => {
    const before = readState();
    expect(before.phase_artifacts.architecture).toBeDefined();

    const { exitCode } = runSetPhase(["--phase", "architecture", "--clear-artifact", "architecture"]);
    expect(exitCode).toBe(0);

    const state = readState();
    expect(state.current_phase).toBe("architecture");
    expect(state.phase_artifacts.architecture).toBeUndefined();
  });

  it("invalid phase name returns error", () => {
    const { exitCode, stderr } = runSetPhase(["--phase", "nonexistent"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Invalid or missing --phase");
  });

  // Issue #50: only populate-task-graph may enter execute, in the write that
  // installs the Tasks, so the loop-back cannot strand an execute graph with
  // no Tasks.
  it("--phase execute is refused and the state is unchanged", () => {
    const before = readFileSync(statePath, "utf-8");
    const { exitCode, stderr } = runSetPhase(["--phase", "execute"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("populate-task-graph is the only writer of execute");
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });

  it("missing --phase returns error", () => {
    const { exitCode, stderr } = runSetPhase([]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Invalid or missing --phase");
  });

  it("--clear-artifact with non-existent key is a no-op", () => {
    const { exitCode } = runSetPhase(["--phase", "architecture", "--clear-artifact", "brainstorm"]);
    expect(exitCode).toBe(0);

    const state = readState();
    // architecture artifact should still be present
    expect(state.phase_artifacts.architecture).toBe("/tmp/plan.md");
  });

  describe("a move forward cannot step over the check a phase ends on (ADR-0202)", () => {
    const SPEC_DIR = ".claude/specs/run";
    const PLAN = ".claude/plans/run.md";
    const TIERLESS_PLAN = "# Plan\n\n## Invariants\n\n### INV-1: X\n\n**Owner module:** none\n**Unowned reason:** r\n";

    function startAt(current_phase: TaskGraph["current_phase"], spec: string, plan: string, overrides: Partial<TaskGraph> = {}): void {
      mkdirSync(join(tmpDir, SPEC_DIR), { recursive: true });
      mkdirSync(join(tmpDir, ".claude/plans"), { recursive: true });
      writeFileSync(join(tmpDir, SPEC_DIR, "spec.md"), spec);
      writeFileSync(join(tmpDir, PLAN), plan);
      chmodSync(statePath, 0o644);
      writeFileSync(statePath, JSON.stringify(minimalGraph({ current_phase, spec_dir: SPEC_DIR, phase_artifacts: {}, ...overrides })));
      chmodSync(statePath, 0o444);
    }

    it("refuses with every passed document's defect, once each, and stays", () => {
      startAt("specify", "# spec\n", TIERLESS_PLAN);
      const { exitCode, stderr } = runSetPhase(["--phase", "decompose"]);
      expect(exitCode).not.toBe(0);
      expect(stderr.split("is not a canonical specification")).toHaveLength(2);
      expect(stderr).toContain("INV-1 (\"X\"): missing '**Tier:**'");
      expect(readState().current_phase).toBe("specify");
    });

    it("moves past documents the later phases accept, and judges none the move does not pass", () => {
      startAt("specify", CANONICAL_SPEC, TIERLESS_PLAN);
      expect(runSetPhase(["--phase", "architecture"]).exitCode).toBe(0);
      expect(readState().current_phase).toBe("architecture");
    });

    // The way out of a run an older engine let past a document this one refuses.
    it.each([
      ["plan-alignment", "specify"],
      ["decompose", "specify"],
      ["decompose", "architecture"],
    ] as const)("loops back from %s to %s whatever the documents say", (from, to) => {
      startAt(from, "# spec\n", TIERLESS_PLAN);
      expect(runSetPhase(["--phase", to])).toMatchObject({ exitCode: 0, stderr: "" });
      expect(readState().current_phase).toBe(to);
    });

    it("refuses, writing nothing, when the recorded spec cannot be read", () => {
      startAt("specify", CANONICAL_SPEC, TIERLESS_PLAN, { spec_file: `${SPEC_DIR}/spec.md` });
      const spec = join(tmpDir, SPEC_DIR, "spec.md");
      rmSync(spec);
      symlinkSync(spec, spec);
      const { exitCode, stderr } = runSetPhase(["--phase", "architecture"]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("set-phase: cannot judge the phases before architecture: cannot access phase artifact");
      expect(readState().current_phase).toBe("specify");
    });

    it("refuses to move forward from a corrupt spec_dir, and still loops back from it", () => {
      startAt("architecture", CANONICAL_SPEC, TIERLESS_PLAN, { spec_dir: "../elsewhere" });
      const { exitCode, stderr } = runSetPhase(["--phase", "decompose"]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("spec_dir ../elsewhere is outside .claude/specs");
      expect(readState().current_phase).toBe("architecture");
      expect(runSetPhase(["--phase", "specify"]).exitCode).toBe(0);
    });

    it.each<readonly [string, Partial<TaskGraph>]>([
      ["phase", { current_phase: "architecture" }],
      ["recorded spec", { spec_file: `${SPEC_DIR}/other/spec.md` }],
    ])("writes nothing when the %s changed after it was judged", async (_name, change) => {
      startAt("specify", CANONICAL_SPEC, TIERLESS_PLAN);
      const mgr = StateManager.fromPath(statePath);
      if (mgr === null) throw new Error("the graph must load");
      const commit = mgr.updateAndReturn.bind(mgr);
      const fromPath = vi.spyOn(StateManager, "fromPath").mockReturnValue(mgr);
      vi.spyOn(mgr, "updateAndReturn").mockImplementationOnce(async (mutate) => {
        await commit((state) => ({ state: { ...state, ...change }, value: undefined }));
        return commit(mutate);
      });
      try {
        expect(await setPhase("", ["--phase", "architecture", "--clear-artifact", "specify"]))
          .toMatchObject({ kind: "error", message: expect.stringContaining("changed while the move to architecture was judged") });
      } finally {
        fromPath.mockRestore();
      }
      expect(readState()).toMatchObject({ current_phase: "specify", ...change });
      expect(readState().updated_at).toBeUndefined();
    });

    it("returns to decompose once the documents are repaired, without running the phases between again", () => {
      startAt("architecture", CANONICAL_SPEC, TIERLESS_PLAN.replace("**Owner", "**Tier:** advisory\n**Owner"));
      expect(runSetPhase(["--phase", "decompose"]).exitCode).toBe(0);
      expect(readState().current_phase).toBe("decompose");
    });
  });

  it("returns error when no active task graph exists", () => {
    // A separate tmpDir with no state file, through the same `makeTmpDir` the
    // rest of this file uses. It was hand-rolled as `loom-sp-empty-${Date.now()}`
    // + `mkdirSync({recursive:true})` — exactly the pattern `makeTmpDir`'s own
    // comment explains is unsafe, and exactly the ADOPT-an-existing-directory
    // hazard it names, in the one test that asserts a directory is EMPTY.
    const emptyDir = makeTmpDir();
    execSync("git init", { cwd: emptyDir, stdio: "ignore" });

    try {
      execSync(
        `bun "${CLI_PATH}" helper set-phase --phase architecture`,
        { cwd: emptyDir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
      );
      // Should not succeed
      expect(true).toBe(false);
    } catch (e: unknown) {
      const err = e as { status: number; stderr: string };
      expect(err.status).not.toBe(0);
      expect(err.stderr).toContain("No active task graph");
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
