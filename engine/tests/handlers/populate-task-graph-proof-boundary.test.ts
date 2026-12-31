import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { git, write } from "../fixtures/git-repository";
import type { TaskGraph } from "../../src/types";
import { canonicalSpecBeside } from "../fixtures/spec-index-fixture";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { captureDecomposition, capturing, NO_OBLIGATIONS } from "../fixtures/decompose-capture";

/**
 * Population's proof boundary: an absent boundary is reported in the
 * population result (not only on stderr), an unreadable capture source still
 * degrades to absent, and a defect inside baseline capture propagates instead
 * of passing as a benign absence. Baseline capture is replaced per test so the
 * failure class is exact.
 */

const capture = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock("../../src/utils/declared-artifact-snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/declared-artifact-snapshot")>();
  return {
    ...actual,
    captureDeclaredArtifactBaselineAtRevision: (...args: Parameters<typeof actual.captureDeclaredArtifactBaselineAtRevision>) => {
      if (capture.failure !== null) throw capture.failure;
      return actual.captureDeclaredArtifactBaselineAtRevision(...args);
    },
  };
});

const { default: populateHandler } = await import("../../src/handlers/helpers/populate-task-graph");
/** Each payload recorded as the decompose agent's admitted capture first (ADR-0129). */
const populate = capturing(populateHandler);

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  capture.failure = null;
  delete process.env.LOOM_STATE_PATH;
  delete process.env.CLAUDE_PROJECT_DIR;
});

function project(repository: boolean): Readonly<{ dir: string; statePath: string; planFile: string }> {
  const dir = canonicalTempDir("loom-populate-proof-boundary-");
  dirs.push(dir);
  const planFile = join(dir, "plan.md");
  writeFileSync(planFile, "# Plan\n\nNo models.\n");
  if (repository) {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "fixture@example.invalid"]);
    git(dir, ["config", "user.name", "Fixture"]);
    write(dir, "src/other.ts", "export {};\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "seed"]);
  }
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  const state: TaskGraph = {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: planFile,
    tasks: [],
    wave_gates: {},
  };
  writeFileSync(statePath, JSON.stringify(state));
  process.env.LOOM_STATE_PATH = statePath;
  process.env.CLAUDE_PROJECT_DIR = dir;
  return { dir, statePath, planFile };
}

/** A decompose payload over a canonical specification written beside the plan. */
const decompose = (planFile: string, fileList: readonly string[] = ["src/other.ts"]): string => JSON.stringify({
  spec_trace_version: 2,
  plan_title: "t",
  late_contracts: [],
  spec_file: canonicalSpecBeside(planFile),
  plan_file: planFile,
  tasks: [{
    id: "T9", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [],
    // Owns every canonical Requirement and owes no red-then-green, so population
    // reaches the proof boundary under test (loom#198, Cause 3).
    spec_anchors: ["FR-001", "FR-002", "AS-001", "AS-002"], spec_contributions: [],
    verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
    plan_context: "", file_list: fileList, ...NO_OBLIGATIONS,
  }],
});

const populatedTask = (statePath: string) =>
  (JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks[0];
const persistedObservation = (statePath: string) =>
  (JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).proof_boundary_observation;

describe("populate-task-graph proof boundary", () => {
  it("reports an absent boundary and its cause in the population result and the persisted graph", async () => {
    const { planFile, statePath } = project(false);
    const result = await populate(decompose(planFile), []);
    expect(result.kind).toBe("passthrough");
    if (result.kind !== "passthrough") return;
    expect(result.systemMessage).toContain("Task proof boundaries NOT captured: no Git repository root");
    expect(result.systemMessage).toContain("each Task's first dispatch stamps its own boundary");
    expect(persistedObservation(statePath)).toMatchObject({
      kind: "absent",
      cause: expect.stringContaining("no Git repository root"),
    });
  });

  it("captures the boundary in a repository, persists its revision and reports no absence", async () => {
    const { dir, planFile, statePath } = project(true);
    const result = await populate(decompose(planFile), []);
    expect(result.kind).toBe("passthrough");
    if (result.kind !== "passthrough") return;
    expect(result.systemMessage).not.toContain("NOT captured");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf-8" }).trim();
    expect(persistedObservation(statePath)).toEqual({ kind: "captured", revision: head });
    expect(populatedTask(statePath)?.start_sha).toBe(head);
  });

  it("captures a declared tracked symlink as the link itself instead of degrading every Task's boundary (ADR-0141)", async () => {
    const { dir, planFile, statePath } = project(true);
    mkdirSync(join(dir, "skills"));
    symlinkSync("/nonexistent/outside/coach", join(dir, "skills", "coach"));
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "link"]);
    const result = await populate(decompose(planFile, ["skills/coach"]), []);
    expect(result.kind).toBe("passthrough");
    if (result.kind !== "passthrough") return;
    expect(result.systemMessage).not.toContain("NOT captured");
    expect(populatedTask(statePath)?.artifact_baseline).toEqual([{
      artifact: "skills/coach",
      snapshot: { kind: "symlink", digest: createHash("sha256").update("/nonexistent/outside/coach").digest("hex") },
    }]);
  });

  it("degrades an unreadable capture source to an absent boundary it reports and persists", async () => {
    const { planFile, statePath } = project(true);
    capture.failure = new Error("declared artifact src/other.ts is unreadable");
    const result = await populate(decompose(planFile), []);
    expect(result.kind).toBe("passthrough");
    if (result.kind !== "passthrough") return;
    expect(result.systemMessage).toContain("Task proof boundaries NOT captured: declared artifact src/other.ts is unreadable");
    expect(persistedObservation(statePath)).toEqual({
      kind: "absent",
      cause: "declared artifact src/other.ts is unreadable",
    });
  });

  it.each([
    new TypeError("cannot read properties of undefined"),
    new ReferenceError("baseline is not defined"),
    new RangeError("invalid array length"),
  ])("propagates a capture defect (%s) instead of degrading the boundary", async (defect) => {
    const { planFile, statePath } = project(true);
    const payload = decompose(planFile);
    captureDecomposition(payload);
    const before = readFileSync(statePath, "utf-8");
    capture.failure = defect;
    await expect(populate(payload, [])).rejects.toBe(defect);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});
