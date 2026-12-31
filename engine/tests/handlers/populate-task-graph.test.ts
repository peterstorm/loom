import { describe, it, expect, afterEach, vi } from "vitest";
import fc from "fast-check";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { canonicalTempDir, fakeResolvedBase } from "../fixtures/canonical-temp-dir";
import populateHandler, {
  createPopulateTaskGraphHandler as createUncapturedHandler,
  observeEngineRevision,
  resolvedSpecFile,
} from "../../src/handlers/helpers/populate-task-graph";
import { captureDecomposition, capturing, NO_OBLIGATIONS } from "../fixtures/decompose-capture";
import type { Task, TaskGraph } from "../../src/types";
import { isDistillTask } from "../../src/core/distill-task";
import { deriveWaveCompletionSuiteReadiness } from "../../src/core/wave-completion-suite-readiness";
import { runningEngineIdentity, StateManager } from "../../src/state-manager";
import { manifestedGraphFixture, taskFixture } from "../fixtures/task-lifecycle";
import {
  defaultVerificationManifest,
  freezeVerificationManifest,
} from "../../src/core/verification-manifest";
import { capturedSpecCheck } from "../../src/core/spec-check";
import { CANONICAL_SPEC, canonicalSpecBeside, ownerOfRemaining } from "../fixtures/spec-index-fixture";
import { AFFECTED_RUNNER } from "../fixtures/stop-check-runners";
import { collectingAllBut, collectionUndetermined } from "../fixtures/test-collection";
import { artifactDigestOfBytes, sha256Hex } from "../../src/core/digest";
import { parseArtifactDigest, parseOrchestrationRunId, type ArtifactDigest } from "../../src/core/orchestration-contract/identity";
import { graphBindingDeps, type GraphBindingDeps, type PlanBindingDeps } from "../../src/handlers/helpers/validate-model-bindings";
import {
  PLAN_DESIGN_REVIEW_REQUIRED,
  PLAN_DESIGN_REVIEW_SKIPPED,
  type RecordedPlanDesignReview,
} from "../../src/core/plan-design-review";
import { value } from "../fixtures/parse-result";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

/**
 * The handler as these tests drive it: each payload is first recorded as the
 * decompose agent's admitted capture (ADR-0129), so population still runs the
 * real admission and digest binding on it. The capture binding itself is
 * pinned in populate-task-graph-admission.test.ts ("populate-task-graph
 * installs only the captured decomposition"). Recording the capture needs a
 * readable TaskGraph, so a test of a graph that cannot be read drives
 * `populateHandler` itself. A test that snapshots the graph's bytes before
 * population calls `captureDecomposition` first, only so the snapshot already
 * holds the capture this wrapper would otherwise write; the binding under
 * test is the same either way.
 */
const populate = capturing(populateHandler);
const createPopulateTaskGraphHandler = (...args: Parameters<typeof createUncapturedHandler>) =>
  capturing(createUncapturedHandler(...args));

/** The authored roster as population wrote it, without the Distill Tasks it appends (ADR-0068). */
const authoredTasksOf = (state: TaskGraph) => state.tasks.filter((task) => !isDistillTask(task));

/**
 * Exercises the REAL populate-task-graph overwrite guard through the handler's
 * entry point — not a re-implemented copy. The handler resolves LOOM_STATE_PATH
 * lazily (taskGraphPath() at call time), so pointing it at a per-test state file
 * needs no module reload. A model-free plan file passes checkPlanModelBindings
 * trivially, so control reaches the overwrite guard before manifest preparation.
 */

let dirs: string[] = [];
const originalCwd = process.cwd();
const originalPath = process.env.PATH;

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env.LOOM_STATE_PATH;
  delete process.env.CLAUDE_PROJECT_DIR;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

function tempDir(): string {
  const dir = canonicalTempDir("loom-populate-guard-");
  dirs.push(dir);
  return dir;
}

/** A readable plan declaring no models — the binding check passes trivially. */
function modelFreePlan(dir: string): string {
  const planFile = join(dir, "plan.md");
  writeFileSync(planFile, "# Plan\n\nNo models.\n");
  return planFile;
}

type StateLayout = "custom" | "claude" | "pi";

function writeState(
  dir: string,
  planFile: string,
  tasks: Task[],
  overrides: Partial<TaskGraph> = {},
  layout: StateLayout = "claude",
  setClaudeProjectDir = true,
): string {
  const statePath = layout === "custom"
    ? join(dir, "active_task_graph.json")
    : join(dir, `.${layout}`, "state", "active_task_graph.json");
  const state: TaskGraph = {
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: planFile,
    tasks,
    wave_gates: {},
    ...overrides,
  };
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
  // The default payload's capture, recorded without writing its spec, so a test's "before" bytes already hold it.
  if (overrides.decompose_capture === undefined) {
    captureDecomposition(decomposePayloadText(planFile, join(dirname(planFile), "spec.md")), statePath);
  }
  process.env.LOOM_STATE_PATH = statePath;
  if (setClaudeProjectDir) process.env.CLAUDE_PROJECT_DIR = dir;
  else delete process.env.CLAUDE_PROJECT_DIR;
  return statePath;
}

function manifestDocument(executable = "bun") {
  return {
    schemaVersion: 1,
    kind: "loom-verification-manifest",
    checks: [{
      id: "project:test",
      scope: "wave",
      executable,
      args: ["test"],
      cwd: ".",
      timeoutMs: 60_000,
      report: { kind: "not-required" },
    }],
  };
}

function writeManifest(dir: string, raw: unknown = manifestDocument()): string {
  const manifestDir = join(dir, ".loom");
  mkdirSync(manifestDir, { recursive: true });
  const path = join(manifestDir, "verification-manifest.json");
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

function stateBytes(path: string): string {
  return readFileSync(path, "utf-8");
}

function existingTask(id: string, status: Task["status"]): Task {
  return taskFixture({ id, description: "x", agent: "code-implementer-agent", wave: 1, status, depends_on: [] });
}

const REQUIRED_VERIFICATION = Object.freeze({
  regression: Object.freeze({ kind: "required" as const }),
  new_tests: Object.freeze({ kind: "required" as const }),
});

/**
 * A policy that owes no red-then-green, for payloads that exercise something
 * other than I6: population refuses an I6-owing Task with no test file, or
 * under a manifest with no affectedRunner (loom#198, Cause 3).
 */
const NO_I6_VERIFICATION = Object.freeze({
  regression: Object.freeze({ kind: "required" as const }),
  new_tests: Object.freeze({ kind: "waived" as const, reason: "existing-tests-sufficient" as const }),
});

/** Every Requirement `canonicalSpecBeside` defines: population refuses one no Task completes. */
const CANONICAL_CLAIMS = Object.freeze(["FR-001", "FR-002", "AS-001", "AS-002"]);

/** A schema-2 manifest that declares the engine runner an I6-owing roster needs. */
function runnerManifestDocument() {
  return { ...manifestDocument(), schemaVersion: 2, affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" };
}

/** A decompose payload whose spec is a canonical specification beside the
 *  plan, so population proves its (empty) trace and reaches the guard under test. */
function decomposeJson(planFile: string): string {
  return decomposePayloadText(planFile, canonicalSpecBeside(planFile));
}

/** The text of `decomposeJson`'s payload for a spec at `specFile`, with no file written. */
function decomposePayloadText(planFile: string, specFile: string): string {
  return JSON.stringify({
    spec_trace_version: 2,
    plan_title: "t", late_contracts: [],
    spec_file: specFile,
    plan_file: planFile,
    tasks: [{ id: "T9", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [], spec_anchors: [...CANONICAL_CLAIMS], spec_contributions: [], verification_policy: NO_I6_VERIFICATION, plan_context: "", file_list: ["src/other.ts"], ...NO_OBLIGATIONS, }],
  });
}

describe("populate-task-graph — state authority diagnostics", () => {
  it("reports a present-but-unreadable graph instead of calling it absent", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    process.env.LOOM_STATE_PATH = dir;

    const result = await populateHandler(decomposeJson(plan), []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain(`Cannot read task graph at ${dir}`);
      expect(result.message).not.toContain("No task graph");
    }
  });
});

describe("populate-task-graph — overwrite guard (funneled through the real handler)", () => {
  it("blocks overwriting a graph with a non-pending task (no --force)", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [
      existingTask("T1", "implemented"),
      existingTask("T2", "pending"),
    ]);
    const result = await populate(decomposeJson(plan), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("non-pending");
    // The guard actually prevented the write — the old tasks survive.
    const after = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
    expect(after.tasks.map((t) => t.id)).toEqual(["T1", "T2"]);
  });

  it("allows overwriting a non-pending graph WITH --force (guard bypassed, tasks replaced)", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [existingTask("T1", "completed")]);
    const result = await populate(decomposeJson(plan), ["--force"]);
    expect(result.kind).toBe("passthrough");
    const after = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
    // The authored Task, then its Wave's engine-added Distill Task.
    expect(after.tasks.map((t) => t.id)).toEqual(["T9", "T10"]);
  });

  it("allows overwriting when every existing task is pending and freezes missing source as default", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [existingTask("T1", "pending"), existingTask("T2", "pending")]);
    const result = await populate(decomposeJson(plan), []);
    expect(result.kind).toBe("passthrough");
    const after = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
    // The authored Task, then its Wave's engine-added Distill Task.
    expect(after.tasks.map((t) => t.id)).toEqual(["T9", "T10"]);
    expect(after.verification_manifest).toEqual(defaultVerificationManifest());
  });
});

describe("populate-task-graph — owns decompose → execute (issue #50 Gap 1)", () => {
  it("moves an approved decompose graph to execute in the same write that installs its Tasks", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });

    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");

    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.current_phase).toBe("execute");
    expect(after.phase_artifacts).toEqual({ decompose: "task_graph" });
    expect(after.tasks.map(({ id }) => id)).toEqual(["T9", "T10"]);
  });

  it("leaves a decompose graph in decompose, byte for byte, when population fails", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    const invalid = JSON.parse(decomposeJson(plan)) as { tasks: Array<Record<string, unknown>> };
    invalid.tasks[0]!.agent = "no-such-agent";
    captureDecomposition(JSON.stringify(invalid));
    const before = stateBytes(statePath);

    const result = await populate(JSON.stringify(invalid), []);

    expect(result.kind).toBe("error");
    expect(stateBytes(statePath)).toBe(before);
    expect((JSON.parse(before) as TaskGraph).current_phase).toBe("decompose");
  });

  it("refuses to install Tasks before decompose and leaves the graph untouched", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "architecture" });
    const before = stateBytes(statePath);

    const result = await populate(decomposeJson(plan), []);

    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("requires current_phase decompose (first population) or execute"),
    });
    expect(stateBytes(statePath)).toBe(before);
  });
});

describe("populate-task-graph — protected verification manifest authority", () => {
  it.each(["absent-directory", "absent-file", "empty", "configured"] as const)(
    "announces %s coverage on successful population and never re-freezes on later source edits",
    async (source) => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      const statePath = writeState(dir, plan, []);
      if (source === "absent-file") mkdirSync(join(dir, ".loom"));
      if (source === "empty") writeManifest(dir, { ...manifestDocument(), checks: [] });
      if (source === "configured") writeManifest(dir);
      const result = await populate(decomposeJson(plan), []);
      const coverage = source === "configured"
        ? { kind: "configured", checkIds: ["project:test"] }
        : { kind: "not-configured", reason: source === "empty" ? "empty-operator-manifest" : "engine-default" };
      expect(result).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining(
        source === "configured" ? "checks configured: project:test" : "NOT CONFIGURED",
      ) });
      if (result.kind !== "passthrough") throw new Error("population must succeed");
      expect(result.systemMessage).toContain("before population");
      expect(result.systemMessage).toContain("later source edits do not change");
      const before = stateBytes(statePath);
      writeManifest(dir, { ...manifestDocument(), checks: source === "configured" ? [] : manifestDocument().checks });
      const loaded = StateManager.fromPath(statePath)!.load();
      expect(deriveWaveCompletionSuiteReadiness(manifestedGraphFixture(loaded), 1, undefined)).toMatchObject({
        kind: "required", projectVerificationCoverage: coverage,
      });
      expect(stateBytes(statePath)).toBe(before);
    },
  );

  it.each(["claude", "pi"] as const)(
    "derives a non-Git %s project root from its canonical absolute State File path",
    async (layout) => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      const statePath = writeState(dir, plan, [], {}, layout, false);
      process.chdir(dir);

      expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");

      const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
      expect(after.verification_manifest).toEqual(defaultVerificationManifest());
    },
  );

  it("reads and freezes exact operator bytes from a canonical non-Git project root", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {}, "claude", false);
    const manifestPath = writeManifest(dir);
    const expected = freezeVerificationManifest(readFileSync(manifestPath));
    if (!expected.ok) throw new Error("fixture manifest failed");
    process.chdir(dir);

    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");

    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.verification_manifest).toEqual(expected.value);
    expect(after.verification_manifest?.source.kind).toBe("operator-file");
  });

  it("fails closed for an ambiguous custom State File path outside Git", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {}, "custom", false);
    const before = stateBytes(statePath);
    process.env.CLAUDE_PROJECT_DIR = dir;
    process.chdir(dir);

    const result = await populate(decomposeJson(plan), []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("non-canonical State File path");
    expect(stateBytes(statePath)).toBe(before);
  });

  it("pins the graph to the running engine revision (loom#198, Cause 4)", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {}, "custom", false);
    writeManifest(dir);
    process.chdir(dir);

    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");

    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).engine_revision).toEqual({
      schemaVersion: 1, kind: "pinned", revision: runningEngineIdentity().revision, adoptions: [],
    });
  });

  it("materializes the engine it pinned, and says where the graph's hooks run (ADR-0115)", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const plan = modelFreePlan(dir);
    writeState(dir, plan, [], {}, "custom", false);
    writeManifest(dir);
    process.chdir(dir);
    const materialized: string[] = [];
    const handler = createPopulateTaskGraphHandler(undefined, () => (revision) => {
      materialized.push(revision);
      return { kind: "materialized", root: "/store/copy", retired: [] };
    });
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      expect((await handler(decomposeJson(plan), [])).kind).toBe("passthrough");
    } finally {
      spy.mockRestore();
    }
    expect(materialized).toEqual([runningEngineIdentity().revision]);
    expect(stderr.join("")).toContain("is materialized at /store/copy");
  });

  it("materializes nothing for a self-hosted graph, which runs the checkout (ADR-0115)", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { engine_revision: { schemaVersion: 1, kind: "self-hosted" } }, "custom", false);
    writeManifest(dir);
    process.chdir(dir);
    let materializations = 0;
    const handler = createPopulateTaskGraphHandler(undefined, () => {
      materializations += 1;
      return () => ({ kind: "materialized", root: "/store/copy", retired: [] });
    });
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      expect((await handler(decomposeJson(plan), [])).kind).toBe("passthrough");
    } finally {
      spy.mockRestore();
    }
    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).engine_revision).toEqual({ schemaVersion: 1, kind: "self-hosted" });
    expect(materializations).toBe(0);
    expect(stderr.join("")).not.toContain("materialized");
  });

  it("records self-hosted when the repository holds the engine package, a pin otherwise (loom#198, Cause 4)", () => {
    const revision = `sha256:${"e".repeat(64)}`;
    expect(observeEngineRevision({ kind: "git-repository", root: fakeResolvedBase("/work/loom") },{ packageRoot: "/work/loom", revision }))
      .toEqual({ kind: "observed", pin: { schemaVersion: 1, kind: "self-hosted" } });
    expect(observeEngineRevision({ kind: "git-repository", root: fakeResolvedBase("/work/flexii") },{ packageRoot: "/plugins/loom", revision }))
      .toEqual({ kind: "observed", pin: { schemaVersion: 1, kind: "pinned", revision, adoptions: [] } });
    // Outside a repository even the engine's own directory is no checkout a Wave could change.
    expect(observeEngineRevision({ kind: "state-layout", root: fakeResolvedBase("/plugins/loom") }, { packageRoot: "/plugins/loom", revision }))
      .toEqual({ kind: "observed", pin: { schemaVersion: 1, kind: "pinned", revision, adoptions: [] } });
  });

  it("prefers the Git root and preserves custom-layout compatibility inside a repository", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {}, "custom", false);
    const manifestPath = writeManifest(dir);
    const expected = freezeVerificationManifest(readFileSync(manifestPath));
    if (!expected.ok) throw new Error("fixture manifest failed");
    process.chdir(dir);

    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");

    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.verification_manifest).toEqual(expected.value);
  });

  it("refuses a manifest whose reports Git would list, names the rule to add, and populates once it is there (loom#446)", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    writeManifest(dir, runnerManifestDocument());
    const before = stateBytes(statePath);

    const refused = await populate(decomposeJson(plan), []);

    expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining(`Not ignored: ${AFFECTED_RUNNER.report.path}`) });
    expect(refused).toMatchObject({ message: expect.stringContaining("`.loom/completion-reports/` in .gitignore") });
    expect(stateBytes(statePath)).toBe(before);

    writeFileSync(join(dir, ".gitignore"), ".loom/completion-reports/\n");
    // Git never ignores a path it tracks, whatever the rules say.
    mkdirSync(join(dir, ".loom", "completion-reports"), { recursive: true });
    writeFileSync(join(dir, AFFECTED_RUNNER.report.path), "committed\n");
    execFileSync("git", ["add", "--force", AFFECTED_RUNNER.report.path], { cwd: dir });
    expect(await populate(decomposeJson(plan), [])).toMatchObject({ kind: "error", message: expect.stringContaining("Not ignored") });

    execFileSync("git", ["rm", "--quiet", "--cached", AFFECTED_RUNNER.report.path], { cwd: dir });
    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");
  });

  it("asks nothing about reports outside a repository, where no change is observed", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    writeState(dir, plan, []);
    writeManifest(dir, runnerManifestDocument());
    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");
  });

  it.each([
    {
      label: "missing git",
      install: (_bin: string): void => undefined,
      diagnostic: "ENOENT",
    },
    {
      label: "permission failure",
      install: (bin: string): void => { writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n"); },
      diagnostic: "EACCES",
    },
    {
      label: "corrupt repository",
      install: (bin: string): void => {
        const git = join(bin, "git");
        writeFileSync(git, "#!/bin/sh\necho 'fatal: repository metadata is corrupt' >&2\nexit 128\n");
        chmodSync(git, 0o755);
      },
      diagnostic: "repository metadata is corrupt",
    },
    {
      label: "invalid output",
      install: (bin: string): void => {
        const git = join(bin, "git");
        writeFileSync(git, "#!/bin/sh\necho relative/root\n");
        chmodSync(git, 0o755);
      },
      diagnostic: "is outside observed project root",
    },
    {
      label: "signal termination",
      install: (bin: string): void => {
        const git = join(bin, "git");
        writeFileSync(git, "#!/bin/sh\nkill -TERM $$\n");
        chmodSync(git, 0o755);
      },
      diagnostic: "signal SIGTERM",
    },
  ])("blocks $label instead of treating it as non-Git authority", async ({ install, diagnostic }) => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {}, "claude", false);
    const before = stateBytes(statePath);
    const bin = join(dir, "fake-bin");
    mkdirSync(bin);
    install(bin);
    process.env.PATH = bin;
    process.chdir(dir);

    const result = await populate(decomposeJson(plan), []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain(`Decompose admission unavailable: the project of the TaskGraph ${statePath} cannot be determined: `);
      expect(result.message).toContain(diagnostic);
    }
    expect(stateBytes(statePath)).toBe(before);
  });

  it("blocks malformed, symlinked, and unreadable sources without changing state", async () => {
    const cases = ["malformed", "symlink", "unreadable"] as const;
    for (const kind of cases) {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      const statePath = writeState(dir, plan, []);
      const before = stateBytes(statePath);
      const manifestDir = join(dir, ".loom");
      mkdirSync(manifestDir, { recursive: true });
      const manifestPath = join(manifestDir, "verification-manifest.json");
      if (kind === "malformed") writeFileSync(manifestPath, "{not-json");
      if (kind === "symlink") {
        const target = join(dir, "operator.json");
        writeFileSync(target, JSON.stringify(manifestDocument()));
        symlinkSync(target, manifestPath);
      }
      if (kind === "unreadable") {
        writeFileSync(manifestPath, JSON.stringify(manifestDocument()));
        chmodSync(manifestPath, 0o000);
      }

      const result = await populate(decomposeJson(plan), []);

      expect(result.kind, kind).toBe("error");
      expect(stateBytes(statePath), kind).toBe(before);
      if (kind === "unreadable") chmodSync(manifestPath, 0o600);
    }
  });

  it("preserves prepared manifest authority when source bytes change while the state lock is held", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const manifestPath = writeManifest(dir, manifestDocument("bun"));
    const prepared = freezeVerificationManifest(readFileSync(manifestPath));
    if (!prepared.ok) throw new Error("fixture manifest failed");
    const lockDir = join(dirname(statePath), ".task_graph.lock");
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `${process.pid}:held-for-manifest-race`);
    const release = setTimeout(() => {
      writeFileSync(manifestPath, JSON.stringify(manifestDocument("npm")));
      rmSync(lockDir, { recursive: true, force: true });
    }, 50);

    const result = await populate(decomposeJson(plan), []);
    clearTimeout(release);

    expect(result.kind).toBe("passthrough");
    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.verification_manifest).toEqual(prepared.value);
    expect(after.verification_manifest?.projectChecks[0]?.executable).toBe("bun");
  });

  it("force replacement explicitly installs current source authority with no inherited suite", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [existingTask("T1", "completed")], {
      current_wave: 1,
      verification_manifest: preI6DefaultVerificationManifest(),
      active_wave_gate: {
        schemaVersion: 1,
        kind: "active-wave-gate",
        runId: "run.stale-population",
        wave: 1,
        authorityDigest: "a".repeat(64),
        revision: 0,
        terminalOutcome: null,
      } as TaskGraph["active_wave_gate"],
      wave_review_epoch: {
        runId: "run.stale-population",
        wave: 1,
        batchEpoch: "b".repeat(64),
        specCheckDocuments: {
          spec: { path: null, contentDigest: null },
          plan: { path: plan, contentDigest: "c".repeat(64) },
        },
        specCheckSlotAuthority: { slot_id: "wave-slot:stale", attempted: 1 },
        settledSpecCheckFloor: { kind: "unprojected", reason: "stale population" },
      } as TaskGraph["wave_review_epoch"],
      spec_check: capturedSpecCheck({ wave: 1, runAt: "before", criticalFindings: [] }),
    });
    const manifestPath = writeManifest(dir, manifestDocument("npm"));
    const expected = freezeVerificationManifest(readFileSync(manifestPath));
    if (!expected.ok) throw new Error("fixture manifest failed");

    const forced = await populate(decomposeJson(plan), ["--force"]);
    expect(forced.kind, JSON.stringify(forced)).toBe("passthrough");

    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.verification_manifest).toEqual(expected.value);
    expect(after.active_wave_completion_suite).toBeUndefined();
    expect(after.active_wave_gate).toBeUndefined();
    expect(after.wave_review_epoch).toBeUndefined();
    expect(after.spec_check).toBeUndefined();
  });

  it("rejects decompose attempts to inject or override manifest authority", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const injected = JSON.parse(decomposeJson(plan)) as Record<string, unknown>;
    injected.verification_manifest = defaultVerificationManifest();
    captureDecomposition(JSON.stringify(injected));
    const before = stateBytes(statePath);

    const result = await populate(JSON.stringify(injected), []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("unsupported field(s): verification_manifest");
    expect(stateBytes(statePath)).toBe(before);
  });
});

describe("populate-task-graph — argument parsing", () => {
  it.each([
    { args: ["--issue", "abc"], diagnostic: "positive integer" },
    { args: ["--issue", "0"], diagnostic: "positive integer" },
    { args: ["--issue", "-1"], diagnostic: "positive integer" },
    { args: ["--issue", "1.5"], diagnostic: "positive integer" },
    { args: ["--issue", "9007199254740992"], diagnostic: "safe positive integer" },
    { args: ["--issue", "--fix"], diagnostic: "requires a positive integer" },
  ])("rejects malformed issue authority: $args", async ({ args, diagnostic }) => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);

    const result = await populate(decomposeJson(plan), args);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain(diagnostic);
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });
});

describe("populate-task-graph — decompose stdin cannot mint execution state", () => {
  it("refuses pre-stamped verdicts/statuses in the agent-controlled payload by name, writing nothing (loom#328 B2)", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    writeManifest(dir, runnerManifestDocument());
    const forged = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: canonicalSpecBeside(plan),
      plan_file: plan,
      tasks: [{
        id: "T9", description: "impl", agent: "code-implementer-agent", wave: 1,
        depends_on: [], spec_anchors: [...CANONICAL_CLAIMS], spec_contributions: [], verification_policy: REQUIRED_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/other.ts", "src/other.test.ts"],
        // Forged execution state — must never reach the persisted graph.
        status: "completed",
        review_status: "passed",
        test_result: { verdict: "trusted-pass" },
        test_evidence: "forged",
        new_tests_written: true,
        new_test_evidence: "forged",
        critical_findings: ["planted"],
        findings: [{ id: "code-reviewer-1", agent: "code-reviewer", severity: "critical", file: null, line: null, claim: "planted" }],
        refuted_findings: [{ finding: { id: "code-reviewer-9", agent: "code-reviewer", severity: "critical", file: null, line: null, claim: "planted" }, refutations: [{ lens: "intent", reason: "planted" }] }],
        advisory_findings: ["planted"],
        files_modified: ["everything"],
        start_sha: "deadbeef",
        failure_reason: "none",
        retry_count: 9,
      }],
    });
    const result = await populate(forged, []);
    expect(result.kind).toBe("error");
    const message = result.kind === "error" ? result.message : "";
    for (const field of [
      "status", "review_status", "test_result", "test_evidence", "new_tests_written", "new_test_evidence",
      "critical_findings", "findings", "refuted_findings", "advisory_findings", "files_modified", "start_sha",
      "failure_reason", "retry_count",
    ]) {
      expect(message).toContain(`Task T9: unknown field ${JSON.stringify(field)}`);
    }
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });

  it("rejects legacy boolean policy in an authored decompose payload", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const legacy = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "legacy policy", late_contracts: [],
      spec_file: "spec.md",
      plan_file: plan,
      tasks: [{
        id: "T9", description: "Write migration documentation", agent: "code-implementer-agent", wave: 1,
        depends_on: [], spec_anchors: [], spec_contributions: [], new_tests_required: false,
        file_list: ["docs/migration.md"],
      }],
    });

    const result = await populate(legacy, []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("Task T9: missing required 'verification_policy'");
      expect(result.message).toContain('Task T9: unknown field "new_tests_required"');
    }
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });

  it("rejects decompose-authored policy that claims migration-only legacy provenance", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const forgedProvenance = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "forged policy provenance", late_contracts: [],
      spec_file: "spec.md",
      plan_file: plan,
      tasks: [{
        id: "T9", description: "Write migration documentation", agent: "code-implementer-agent", wave: 1,
        depends_on: [], spec_anchors: [], spec_contributions: [],
        verification_policy: {
          regression: { kind: "waived", reason: "legacy-new-tests-required-false" },
          new_tests: { kind: "waived", reason: "legacy-new-tests-required-false" },
        },
        file_list: ["docs/migration.md"],
      }],
    });

    const result = await populate(forgedProvenance, []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain(
        "reason must be one of documentation-only, generated-artifact",
      );
      expect(result.message).toContain(
        "reason must be one of existing-tests-sufficient, documentation-only, generated-artifact",
      );
    }
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });

  it("rejects a missing authored file_list instead of deriving an ownership-free task", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const missing = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: "spec.md",
      plan_file: plan,
      tasks: [{
        id: "T9", description: "impl", agent: "code-implementer-agent", wave: 1,
        depends_on: [], spec_anchors: [], spec_contributions: [], verification_policy: NO_I6_VERIFICATION,
      }],
    });

    const result = await populate(missing, []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("missing required 'file_list'");
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });

  it("rejects malformed file_list before proof derivation and leaves state untouched", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, []);
    const malformed = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: "spec.md",
      plan_file: plan,
      tasks: [{
        id: "T9", description: "impl", agent: "code-implementer-agent", wave: 1,
        depends_on: [], spec_anchors: [], spec_contributions: [], verification_policy: NO_I6_VERIFICATION, file_list: ["src/x.ts", 42],
      }],
    });

    const result = await populate(malformed, []);

    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("file_list");
    expect((JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks).toEqual([]);
  });

  it("persists arbitrary valid v2 Contribution/Completion ownership, every Task pending", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("FR-001", "FR-002", "AS-001", "AS-002"),
      async (anchor) => {
        const dir = tempDir();
        const plan = modelFreePlan(dir);
        const statePath = writeState(dir, plan, []);
        const payload = JSON.stringify({
          spec_trace_version: 2,
          plan_title: "property trace", late_contracts: [],
          spec_file: canonicalSpecBeside(plan),
          plan_file: plan,
          tasks: [
            {
              id: "T1", description: "partial", agent: "code-implementer-agent", wave: 1,
              depends_on: [], spec_anchors: [], spec_contributions: [anchor], verification_policy: NO_I6_VERIFICATION,
              plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/partial.ts"],
            },
            {
              id: "T2", description: "complete", agent: "code-implementer-agent", wave: 1,
              depends_on: [], spec_anchors: [anchor], spec_contributions: [], verification_policy: NO_I6_VERIFICATION,
              plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/complete.ts"],
            },
            ...ownerOfRemaining(CANONICAL_SPEC, [anchor]),
          ],
        });
        expect((await populate(payload, [])).kind).toBe("passthrough");
        const after = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
        expect(after.spec_trace_version).toBe(2);
        expect(authoredTasksOf(after).filter(({ id }) => id === "T1" || id === "T2").map(({ spec_anchors, spec_contributions, status, review_status }) => ({
          spec_anchors, spec_contributions, status, review_status,
        }))).toEqual([
          { spec_anchors: [], spec_contributions: [anchor], status: "pending", review_status: "pending" },
          { spec_anchors: [anchor], spec_contributions: [], status: "pending", review_status: "pending" },
        ]);
      },
    ), { numRuns: 30 });
  });

  it("refuses --fix: a decompose payload is never repaired, and nothing is written (loom#328 B3)", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    const before = stateBytes(statePath);
    const result = await populate(decomposeJson(plan), ["--fix"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("--fix is refused: a decompose payload is never repaired");
    expect(stateBytes(statePath)).toBe(before);
  });
});

describe("populate-task-graph — one parse names every defect of an authored Task (loom#328 B1)", () => {
  it("refuses a mistyped plan_context and an omitted depends_on together, and writes nothing", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    const payload = JSON.parse(decomposeJson(plan)) as { tasks: Array<Record<string, unknown>> };
    const { depends_on: _omitted, ...task } = payload.tasks[0]!;
    payload.tasks[0] = { ...task, plan_context: 42 };
    captureDecomposition(JSON.stringify(payload));
    const before = stateBytes(statePath);

    expect(await populate(JSON.stringify(payload), [])).toEqual({
      kind: "error",
      message: "Decompose admission refused (2 defects):\n" +
        "  - Task T9: missing required 'depends_on' (use [] when the Task depends on none)\n" +
        "  - Task T9: 'plan_context' must be a string",
    });
    expect(stateBytes(statePath)).toBe(before);
  });
});

describe("populate-task-graph — asks the plan design gate on first population (ADR-0070)", () => {
  const PLAN_TEXT = "# Plan\n\nNo models.\n";
  const acceptedDigest = (planSha256: ArtifactDigest): RecordedPlanDesignReview => ({
    status: "accepted",
    planSha256,
    runId: value(parseOrchestrationRunId("design")),
    resultDigest: value(parseArtifactDigest("a".repeat(64))),
  });
  const accepted = (planText: string): RecordedPlanDesignReview => acceptedDigest(value(parseArtifactDigest(sha256Hex(planText))));

  it.each<[string, RecordedPlanDesignReview, string]>([
    ["a review is still required", PLAN_DESIGN_REVIEW_REQUIRED, "has no accepted design review"],
    ["the plan changed after its acceptance", accepted("# Plan\n\nThe reviewed bytes.\n"), "changed after its design review was accepted"],
  ])("refuses to cut Tasks from the plan while %s, and writes nothing", async (_label, review, reason) => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose", plan_design_review: review });
    const before = stateBytes(statePath);

    const result = await populate(decomposeJson(plan), []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("TaskGraph population requires plan-design-review") });
    expect(result).toMatchObject({ message: expect.stringContaining(reason) });
    expect(result).toMatchObject({ message: expect.stringContaining(plan) });
    expect(stateBytes(statePath)).toBe(before);
  });

  it.each<[string, RecordedPlanDesignReview | undefined]>([
    ["the review accepted for the plan's current bytes", accepted(PLAN_TEXT)],
    ["the review skipped at init-state", PLAN_DESIGN_REVIEW_SKIPPED],
    ["a graph initialized before the review existed", undefined],
  ])("populates with %s", async (_label, review) => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], {
      current_phase: "decompose", ...(review === undefined ? {} : { plan_design_review: review }),
    });

    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");
    const after = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(after.current_phase).toBe("execute");
    expect(after.plan_design_review).toEqual(review);
  });

  it("does not gate re-population in execute: a plan may be amended once Tasks exist", async () => {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    writeState(dir, plan, [existingTask("T1", "pending")], { current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), plan_design_review: PLAN_DESIGN_REVIEW_REQUIRED });
    expect((await populate(decomposeJson(plan), [])).kind).toBe("passthrough");
  });

  describe("reads the plan once, through its injected read", () => {
    const REVIEWED = "# Plan\n\nThe reviewed bytes.\n";
    /** Production's reads of the graph's project, but for the plan's own. */
    const readingPlan = (readPlan: PlanBindingDeps["readPlan"]): GraphBindingDeps => (project) =>
      ({ ...graphBindingDeps(project), readPlan });
    /** A plan read that serves `plan` whatever the file holds, recording each path it was asked for. */
    const servingPlan = (plan: string | Uint8Array, reads: string[]) =>
      createPopulateTaskGraphHandler(readingPlan((path) => {
        reads.push(path);
        return { ok: true, bytes: typeof plan === "string" ? Buffer.from(plan) : plan };
      }));

    it("gates on the digest of the raw bytes, so a plan that is not UTF-8 matches a review of exactly those bytes", async () => {
      // Decoding replaces the 0xff byte, so a digest of the decoded text would not match the review.
      const bytes = Uint8Array.from([...Buffer.from(REVIEWED), 0xff, 0x0a]);
      expect(sha256Hex(Buffer.from(bytes).toString("utf-8"))).not.toBe(artifactDigestOfBytes(bytes));
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      writeState(dir, plan, [], {
        current_phase: "decompose",
        plan_design_review: acceptedDigest(artifactDigestOfBytes(bytes)),
      });
      const reads: string[] = [];

      expect((await servingPlan(bytes, reads)(decomposeJson(plan), [])).kind).toBe("passthrough");
      expect(reads).toEqual([plan]);
    });

    it("gates on the digest of the bytes that read returned: an accepted review of them populates though the file differs", async () => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      writeState(dir, plan, [], { current_phase: "decompose", plan_design_review: accepted(REVIEWED) });
      const reads: string[] = [];

      expect((await servingPlan(REVIEWED, reads)(decomposeJson(plan), [])).kind).toBe("passthrough");
      expect(reads).toEqual([plan]);
    });

    it("refuses when the read returned bytes other than the reviewed ones, though the file holds the reviewed bytes", async () => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      const statePath = writeState(dir, plan, [], { current_phase: "decompose", plan_design_review: accepted(PLAN_TEXT) });
      const before = stateBytes(statePath);
      const reads: string[] = [];

      const result = await servingPlan(REVIEWED, reads)(decomposeJson(plan), []);

      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("changed after its design review was accepted") });
      expect(reads).toEqual([plan]);
      expect(stateBytes(statePath)).toBe(before);
    });

    it("validates the model bindings of the text that read returned", async () => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
      const before = stateBytes(statePath);
      const reads: string[] = [];
      const unboundInvariant = "# Plan\n\n## Invariants\n\n### INV-1: Fees are exact\n\n**Tier:** checkable\n";

      const result = await servingPlan(unboundInvariant, reads)(decomposeJson(plan), []);

      expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("Decompose admission refused") });
      expect(result).toMatchObject({ message: expect.stringContaining("Executable-model binding: ") });
      expect(result).toMatchObject({ message: expect.stringContaining("no '**Rule file:**' declared") });
      expect(reads).toEqual([plan]);
      expect(stateBytes(statePath)).toBe(before);
    });

    it("reports a recorded plan the read could not return as the engine's failure, naming the plan", async () => {
      const dir = tempDir();
      const plan = modelFreePlan(dir);
      writeState(dir, plan, [], { current_phase: "decompose" });
      const unreadable = createPopulateTaskGraphHandler(readingPlan(() => ({ ok: false, error: "EACCES: permission denied" })));

      expect(await unreadable(decomposeJson(plan), [])).toEqual({
        kind: "error",
        message: `Decompose admission unavailable: cannot read the run's plan '${plan}': EACCES: permission denied`,
      });
    });
  });
});

describe("populate-task-graph — engine-derived Requirement content hashes", () => {
  const canonicalSpec = `# Feature: Recorded hashes

## User Scenarios

### US1: [P1] Record hashes

**Acceptance Scenarios:**
- AS-001: Given a claim, When the graph is populated, Then its Requirement hash is recorded

## Functional Requirements

- FR-001: System MUST record Requirement content hashes at link time

## Out of Scope

- OOS-001: Symbol-level source indexing

## Appendix: Glossary

| Term | Definition |
|------|------------|
| Spec Index | A deterministic projection of specification entries |
`;

  /** Populate one graph whose spec file holds `spec` (none written when null),
   *  claiming `anchors`; the result and the State File path. */
  async function populateWith(spec: string | null, anchors: readonly string[]) {
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    writeManifest(dir);
    const specFile = spec === null ? null : join(dir, "spec.md");
    if (specFile !== null && spec !== null) writeFileSync(specFile, spec, "utf8");
    const statePath = writeState(dir, plan, [], { spec_file: specFile });
    const decompose = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: specFile ?? "spec.md",
      plan_file: plan,
      tasks: [{
        id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [],
        spec_anchors: [...anchors], spec_contributions: [],
        verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/a.ts"],
      }, ...(spec === null ? [] : ownerOfRemaining(spec, anchors))],
    });
    return { result: await populate(decompose, []), statePath };
  }

  async function populatedTask(spec: string, anchors: readonly string[]): Promise<Task> {
    const { result, statePath } = await populateWith(spec, anchors);
    if (result.kind === "error") throw new Error(result.message);
    expect(result.kind).toBe("passthrough");
    const graph = JSON.parse(stateBytes(statePath)) as TaskGraph;
    const task = graph.tasks[0];
    if (task === undefined) throw new Error("populate must persist the decomposed Task");
    return task;
  }

  /** The refusal message; asserts nothing was written. */
  async function refusal(spec: string | null, anchors: readonly string[]): Promise<string> {
    const { result, statePath } = await populateWith(spec, anchors);
    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).tasks).toEqual([]);
    if (result.kind !== "error") throw new Error("population must be refused");
    return result.message;
  }

  it("records the Spec Index hash for every claim the specification defines", async () => {
    const task = await populatedTask(canonicalSpec, ["FR-001", "AS-001"]);
    expect(Object.keys(task.spec_anchor_hashes ?? {}).sort()).toEqual(["AS-001", "FR-001"]);
    for (const hash of Object.values(task.spec_anchor_hashes ?? {})) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it("refuses identifiers the specification does not define, writing nothing", async () => {
    expect(await refusal(canonicalSpec, ["FR-001", "FR-404"])).toContain(
      "Tasks name ids the Spec Index does not define as a completable FR or AS entry: T1 → FR-404");
  });

  it("refuses a declared spec that does not project, and says why", async () => {
    // The REASON distinguishes this from a missing file, so assert it: without
    // that, this test and the one below assert the identical thing.
    const message = await refusal("# not a specification", ["FR-001"]);
    expect(message).toContain("is not a canonical specification");
    expect(message).toContain("missing required section ## Appendix: Glossary");
  });

  it("refuses a declared spec file that does not exist, and says so distinctly", async () => {
    // `populateWith(null, ...)` leaves the graph pointing at a "spec.md" that
    // was never written — a DIFFERENT reason from the non-canonical case above.
    const message = await refusal(null, ["FR-001"]);
    expect(message).toContain("could not be read");
    expect(message).not.toContain("is not a canonical specification");
  });

  it("cannot be pre-stamped by the decompose payload: an authored hash is refused by name (loom#328 B2)", async () => {
    // Decompose says WHICH Requirements a Task completes; the specification's
    // own bytes say what they SAID. A Task carries exactly its decompose
    // fields, so an authored hash is refused rather than dropped.
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    writeManifest(dir);
    const specFile = join(dir, "spec.md");
    writeFileSync(specFile, canonicalSpec, "utf8");
    const statePath = writeState(dir, plan, [], { spec_file: specFile });
    const forged = "f".repeat(64);
    const result = await populate(JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: specFile,
      plan_file: plan,
      tasks: [{
        id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [],
        spec_anchors: ["FR-001"], spec_contributions: [], spec_anchor_hashes: { "FR-001": forged },
        verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/a.ts"],
      }, ...ownerOfRemaining(canonicalSpec, ["FR-001"])],
    }), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain('Task T1: unknown field "spec_anchor_hashes"');
    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).tasks).toEqual([]);
  });
});

describe("populate-task-graph — one spec_file precedence", () => {
  it("prefers the graph's own spec_file, falls back to the authored one, and otherwise none", () => {
    // The pre-lock observation, the in-lock guard and the persisted value all
    // call this. As three hand-written `??` chains, the guard could compare
    // against a derivation neither of the others used and pass while the
    // prepared Requirement hashes described a different document.
    expect(resolvedSpecFile("graph.md", "authored.md")).toBe("graph.md");
    expect(resolvedSpecFile(null, "authored.md")).toBe("authored.md");
    expect(resolvedSpecFile(undefined, "authored.md")).toBe("authored.md");
    expect(resolvedSpecFile(null, undefined)).toBeNull();
    expect(resolvedSpecFile(undefined, undefined)).toBeNull();
  });

  it("refuses to stamp prepared hashes when spec_file changes before the lock", async () => {
    // The guard itself, not just the derivation it uses. The Spec Index is read
    // BEFORE the lock; if the locked graph names a different specification, the
    // prepared hashes describe another document, and stamping them would record
    // Requirement text that was never at these identifiers. Forcing the pre-lock
    // snapshot to disagree is the only way to reach the branch.
    const { StateManager } = await import("../../src/state-manager");
    const dir = tempDir();
    const plan = modelFreePlan(dir);
    writeManifest(dir);
    const specFile = join(dir, "spec.md");
    const spec = [
      "# Feature: Guarded", "",
      "## User Scenarios", "",
      "### US1: [P1] Guard the prepared index", "",
      "**Acceptance Scenarios:**",
      "- AS-001: Given a changed spec_file, When populate locks, Then it refuses", "",
      "## Functional Requirements", "",
      "- FR-001: System MUST refuse to stamp hashes prepared from another document", "",
      "## Out of Scope", "",
      "- OOS-001: Symbol-level source indexing", "",
      "## Appendix: Glossary", "",
      "| Term | Definition |",
      "|------|------------|",
      "| Spec Index | A deterministic projection of specification entries |", "",
    ].join("\n");
    writeFileSync(specFile, spec, "utf8");
    // The diverted document is canonical too, so the pre-lock preparation
    // proves its trace and only the locked guard can refuse.
    writeFileSync(join(dir, "other-spec.md"), spec, "utf8");
    const statePath = writeState(dir, plan, [], { spec_file: specFile });
    const decompose = JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t", late_contracts: [],
      spec_file: specFile,
      plan_file: plan,
      tasks: [{
        id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [],
        spec_anchors: ["FR-001", "AS-001"], spec_contributions: [],
        verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS, file_list: ["src/a.ts"],
      }],
    });

    const real = StateManager.prototype.load;
    let seen = 0;
    const spy = vi.spyOn(StateManager.prototype, "load").mockImplementation(function (this: unknown) {
      const graph = real.call(this as never);
      seen += 1;
      // Only the PRE-LOCK read is diverted, so the locked transform sees the
      // real graph and the two derivations genuinely disagree.
      return seen === 1 ? { ...graph, spec_file: join(dir, "other-spec.md") } : graph;
    });
    try {
      const result = await populate(decompose, []);
      expect(result).toMatchObject({ kind: "error" });
      expect(result.kind === "error" ? result.message : "").toContain("spec_file changed from");
    } finally {
      spy.mockRestore();
    }
    // And the refusal is total: no partially stamped graph was written.
    const graph = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(graph.tasks.some(({ id }) => id === "T1")).toBe(false);
  });

});

describe("populate-task-graph — Acceptance Contracts", () => {
  const CONTRACT_PLAN = [
    "# Plan",
    "",
    "## Contracts",
    "",
    "### CT-1: Payload",
    "",
    "**Types file:** `src/payload-contract.ts`",
    "**Acceptance tests:**",
    "- `tests/payload.acceptance.test.ts` — AS-001",
    "**Statement:** One valid call wins.",
    "",
  ].join("\n");

  function contractPlan(dir: string): string {
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, CONTRACT_PLAN);
    return planFile;
  }

  const contractDecompose = (planFile: string): string => JSON.stringify({
    spec_trace_version: 2,
    plan_title: "t", late_contracts: [],
    spec_file: canonicalSpecBeside(planFile),
    plan_file: planFile,
    tasks: [
      {
        id: "T1", description: "contract", agent: "code-implementer-agent", wave: 1, depends_on: [],
        spec_anchors: [], spec_contributions: ["AS-001"], verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS,
        file_list: ["src/payload-contract.ts", "tests/payload.acceptance.test.ts", "src/payload.ts"],
      },
      {
        id: "T2", description: "turn it green", agent: "code-implementer-agent", wave: 2, depends_on: ["T1"],
        spec_anchors: ["AS-001"], spec_contributions: [], verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS,
        file_list: ["src/payload-impl.ts"],
      },
      ...ownerOfRemaining(CANONICAL_SPEC, ["AS-001"]).map((owner) => ({ ...owner, wave: 2 })),
    ],
  });

  const reportingManifest = () => ({
    ...manifestDocument(),
    checks: [{
      ...manifestDocument().checks[0]!,
      report: { kind: "required-file", path: ".loom/completion-reports/junit.xml" },
    }],
  });

  it("refuses contracts when no project check writes a report that could observe RED and GREEN", async () => {
    const dir = tempDir();
    const plan = contractPlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir);
    const payload = contractDecompose(plan);
    captureDecomposition(payload);
    const before = stateBytes(statePath);

    const result = await populate(payload, []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("The plan declares Contracts (CT-1)") });
    expect(stateBytes(statePath)).toBe(before);
  });

  it("stamps the contract awaiting RED and waives the red window's task-level regression run", async () => {
    const dir = tempDir();
    const plan = contractPlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, reportingManifest());

    const result = await populate(contractDecompose(plan), []);

    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const graph = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(graph.acceptance_contracts).toMatchObject([{ id: "CT-1", contractTask: "T1", freeze: { state: "awaiting-red" } }]);
    for (const task of authoredTasksOf(graph)) {
      expect(task.verification_policy?.regression).toEqual({ kind: "waived", reason: "acceptance-red-window" });
    }
    for (const task of graph.tasks.filter(isDistillTask)) {
      expect(task.verification_policy?.regression).toEqual({ kind: "waived", reason: "distill-pass" });
    }
  });

  it("says when a contract is built for Waves before any gate judges it (loom#278)", async () => {
    const dir = tempDir();
    const plan = contractPlan(dir);
    writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, reportingManifest());
    const judgedLate = JSON.parse(contractDecompose(plan)) as { tasks: Record<string, unknown>[] };
    const early = judgedLate.tasks.find(({ id }) => id === "T2")!;
    judgedLate.tasks.push(
      { ...early, id: "T8", wave: 2, spec_anchors: [], spec_contributions: ["AS-001"], file_list: ["src/payload-part.ts"] },
    );
    Object.assign(early, { wave: 3, depends_on: ["T1", "T8"] });

    const result = await populate(JSON.stringify(judgedLate), []);

    expect(result).toMatchObject({
      kind: "passthrough",
      systemMessage: expect.stringContaining("CT-1: built in Wave 2, but no gate requires an acceptance test to pass before Wave 3."),
    });
  });

  it("refuses a contract two Waves build before any gate can test it until late_contracts says why, then keeps the reason (ADR-0227)", async () => {
    const dir = tempDir();
    const plan = contractPlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, reportingManifest());
    const late = JSON.parse(contractDecompose(plan)) as { late_contracts: unknown; tasks: Record<string, unknown>[] };
    const green = late.tasks.find(({ id }) => id === "T2")!;
    const part = (id: string, wave: number, depends_on: readonly string[]) =>
      ({ ...green, id, wave, depends_on, spec_anchors: [], spec_contributions: ["AS-001"], file_list: [`src/payload-${id}.ts`] });
    late.tasks.push(part("T8", 2, ["T1"]), part("T9", 3, ["T8"]));
    Object.assign(green, { wave: 4, depends_on: ["T1", "T9"] });
    const before = stateBytes(statePath);

    const refused = await populate(JSON.stringify(late), []);
    expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining("Complete one of the Requirements it covers in Wave 3 or earlier") });
    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).tasks).toEqual((JSON.parse(before) as TaskGraph).tasks);

    const reason = "The broker it runs against is delivered in Wave 4";
    const admitted = await populate(JSON.stringify({ ...late, late_contracts: [{ contract: "CT-1", reason }] }), []);
    expect(admitted, admitted.kind === "error" ? admitted.message : "").toMatchObject({
      kind: "passthrough",
      systemMessage: expect.stringContaining(`CT-1: built in Waves 2, 3, but no gate requires an acceptance test to pass before Wave 4 (reason: ${reason}).`),
    });
    expect((JSON.parse(stateBytes(statePath)) as TaskGraph).acceptance_contracts).toMatchObject([{ id: "CT-1", lateReason: reason }]);
  });

  /** The contract plan with a File Structure whose `**Export bindings:**`
   *  list carries `lines`: the bytes the handler reads once, checks, and stamps from. */
  function boundPlan(dir: string, ...lines: readonly string[]): string {
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, [
      CONTRACT_PLAN,
      "## File Structure",
      "",
      "### Payload (T2, Wave 2)",
      "",
      "```",
      "src/payload-impl.ts — NEW",
      "```",
      "",
      "**Export bindings:**",
      ...lines,
      "",
    ].join("\n"));
    return planFile;
  }

  it("stamps the plan's export bindings, parsed from the plan it checked, into the written graph", async () => {
    const dir = tempDir();
    const plan = boundPlan(dir, "- `src/payload-impl.ts` — CT-1: handlePayload: PayloadFn, parsePayload: ParsePayloadFn");
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, reportingManifest());

    const result = await populate(contractDecompose(plan), []);

    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    // Loaded back through the production State File wire, which keeps the stamp.
    const graph: TaskGraph = StateManager.fromPath(statePath)!.load();
    expect(graph.export_bindings).toEqual([{
      path: "src/payload-impl.ts",
      contract: "CT-1",
      exports: [
        { name: "handlePayload", alias: "PayloadFn" },
        { name: "parsePayload", alias: "ParsePayloadFn" },
      ],
    }]);
  });

  it("refuses a plan export binding no Task implements, writing nothing", async () => {
    const dir = tempDir();
    const plan = boundPlan(dir, "- `src/nowhere.ts` — CT-1: handlePayload: PayloadFn");
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, reportingManifest());
    const payload = contractDecompose(plan);
    captureDecomposition(payload);
    const before = stateBytes(statePath);

    const result = await populate(payload, []);

    expect(result.kind).toBe("error");
    expect(result.kind === "error" ? result.message : "").toContain("src/nowhere.ts");
    expect(stateBytes(statePath)).toBe(before);
  });
});

describe("populate-task-graph — owned Invariants reach population", () => {
  const OWNED_PLAN = [
    "# Plan", "",
    "## Invariants", "",
    "### INV-1: Fees are computed only by the fee calculator", "",
    "**Tier:** advisory",
    "**Owner module:** `src/fees.ts`",
    "**Sibling entry points:** none",
    "**Matrix test:** `tests/fees.matrix.test.ts`",
    "**Statement:** Every fee is computed by computeFee.", "",
  ].join("\n");

  function ownedPlan(dir: string): string {
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, OWNED_PLAN);
    return planFile;
  }

  const ownedDecompose = (planFile: string): string => JSON.stringify({
    spec_trace_version: 2,
    plan_title: "t", late_contracts: [],
    spec_file: canonicalSpecBeside(planFile),
    plan_file: planFile,
    tasks: [{
      id: "T1", description: "fees", agent: "code-implementer-agent", wave: 1, depends_on: [],
      spec_anchors: [], spec_contributions: [], verification_policy: NO_I6_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS,
      file_list: ["src/fees.ts", "tests/fees.matrix.test.ts"],
    }, ...ownerOfRemaining(CANONICAL_SPEC, [])],
  });

  it("forwards the plan's owned Invariants: a non-exempt one without a frozen affectedRunner is refused, writing nothing", async () => {
    const dir = tempDir();
    const plan = ownedPlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir);
    const payload = ownedDecompose(plan);
    captureDecomposition(payload);
    const before = stateBytes(statePath);

    const result = await populate(payload, []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("owned Invariant(s) INV-1 owe mutation verification") });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("affectedRunner") });
    expect(stateBytes(statePath)).toBe(before);
  });

  it("forwards the plan's owned Invariants: with a frozen affectedRunner the graph is stamped with their obligations", async () => {
    const dir = tempDir();
    const plan = ownedPlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, { ...manifestDocument(), schemaVersion: 2, affectedRunner: AFFECTED_RUNNER });

    const result = await populate(ownedDecompose(plan), []);

    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const graph = JSON.parse(stateBytes(statePath)) as TaskGraph;
    expect(graph.owner_obligations).toEqual([{
      invariant: "INV-1",
      title: "Fees are computed only by the fee calculator",
      statement: "Every fee is computed by computeFee.",
      owner: "src/fees.ts",
      siblings: [],
      matrixTest: "tests/fees.matrix.test.ts",
      mutation: { kind: "verify" },
    }]);
  });
});

describe("population refusal carries the runner to declare (loom#198, Cause 3)", () => {
  const hintDecompose = (planFile: string, task: Readonly<Record<string, unknown>>): string => JSON.stringify({
    spec_trace_version: 2,
    plan_title: "t", late_contracts: [],
    spec_file: canonicalSpecBeside(planFile),
    plan_file: planFile,
    tasks: [task],
  });
  const implTask = (overrides: Readonly<Record<string, unknown>>) => ({
    id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, depends_on: [],
    spec_anchors: [...CANONICAL_CLAIMS], spec_contributions: [], verification_policy: REQUIRED_VERIFICATION, plan_context: "", ...NO_OBLIGATIONS,
    file_list: ["src/a.ts", "src/a.test.ts"], ...overrides,
  });
  function repository(packageJson: unknown): string {
    const dir = tempDir();
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), ".loom/completion-reports/\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson));
    process.chdir(dir);
    return dir;
  }

  it("asks the affected runner again at population: refuses an uncollected test file, and installs with a notice when it cannot tell (ADR-0175)", async () => {
    const dir = repository({});
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, runnerManifestDocument());
    const payload = hintDecompose(plan, implTask({}));
    captureDecomposition(payload);
    const before = stateBytes(statePath);
    const populateWith = ({ probe }: ReturnType<typeof collectingAllBut>) => createPopulateTaskGraphHandler(undefined, undefined, undefined, probe)(payload, []);

    const refused = await populateWith(collectingAllBut("src/a.test.ts"));
    expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining("declares the test file `src/a.test.ts`, which the project's affectedRunner does not collect") });
    expect(stateBytes(statePath)).toBe(before);

    const notice = "Test collection: Loom could not tell whether the affectedRunner collects `src/a.test.ts`: the runner wrote no report.";
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await populateWith(collectionUndetermined("the runner wrote no report")))
        .toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining(notice) });
      expect(said.mock.calls.map(([line]) => line)).toContain(`${notice}\n`);
    } finally {
      said.mockRestore();
    }
  });

  it("appends the detected preset when I6-owing Tasks have no engine runner", async () => {
    const dir = repository({ devDependencies: { mocha: "10" } });
    const plan = modelFreePlan(dir);
    const statePath = writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir);
    const payload = hintDecompose(plan, implTask({}));
    captureDecomposition(payload);
    const before = stateBytes(statePath);

    const result = await populate(payload, []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("declares no affectedRunner") });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("Suggested runner: mocha (package.json depends on mocha)") });
    expect(stateBytes(statePath)).toBe(before);
  });

  it("appends no runner hint to a refusal that names no runnerless Task", async () => {
    const dir = repository({ devDependencies: { mocha: "10" } });
    const plan = modelFreePlan(dir);
    writeState(dir, plan, [], { current_phase: "decompose" });
    writeManifest(dir, runnerManifestDocument());

    const result = await populate(hintDecompose(plan, implTask({ spec_anchors: ["FR-001", "AS-001", "AS-002"], verification_policy: NO_I6_VERIFICATION })), []);

    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("FR-002") });
    if (result.kind === "error") {
      expect(result.message).not.toContain("Suggested runner");
      expect(result.message).not.toContain("No known test runner");
    }
  });
});
