/**
 * populate-task-graph admits a decomposition only when every obligation is
 * answered (ADR-0129, loom#328, loom#300), driven through the real handler,
 * unwrapped: the capture binding, the pinning tests the repository scan
 * finds, the plan's decision obligations and the waiver classes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import populate, { createPopulateTaskGraphHandler } from "../../src/handlers/helpers/populate-task-graph";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, headOf } from "../fixtures/git-repository";
import { graphOfUnknownProject, recordPlanAs, repositoryElsewhere, unknownProjectOf } from "../fixtures/graph-project";
import { value } from "../fixtures/parse-result";
import { canonicalSpecBeside } from "../fixtures/spec-index-fixture";
import { admittedCaptureOf, captureDecomposition, NO_OBLIGATIONS } from "../fixtures/decompose-capture";
import { freezeVerificationManifest, preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { renderDecomposeRetryBlock } from "../../src/core/decompose-capture";
import { artifactDigestOfBytes, sha256Hex } from "../../src/core/digest";
import type { JsonValue } from "../../src/core/review-packet";
import { StateManager } from "../../src/state-manager";

let dirs: string[] = [];
const originalCwd = process.cwd();

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env.LOOM_STATE_PATH;
  delete process.env.CLAUDE_PROJECT_DIR;
});

const NO_I6 = { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } } as const;
const CLAIMS = ["FR-001", "FR-002", "AS-001", "AS-002"];

/** A Git repository holding `files`, with a decompose-phase TaskGraph whose plan is `planText`. */
function repository(files: Readonly<Record<string, string>>, planText = "# Plan\n\nNo models.\n") {
  const dir = canonicalTempDir("loom-admission-");
  dirs.push(dir);
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const plan = join(dir, "plan.md");
  writeFileSync(plan, planText);
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  const state: TaskGraph = {
    current_phase: "decompose",
    verification_manifest: preI6DefaultVerificationManifest(),
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: plan,
    tasks: [],
    wave_gates: {},
  };
  writeFileSync(statePath, JSON.stringify(state));
  process.env.LOOM_STATE_PATH = statePath;
  process.env.CLAUDE_PROJECT_DIR = dir;
  return { dir, plan, statePath };
}

/** An authored Task answering every field. */
const task = (id: string, overrides: Readonly<Record<string, unknown>> = {}) => ({
  id, description: `implement ${id}`, agent: "code-implementer-agent", wave: 1, depends_on: [],
  spec_anchors: [], spec_contributions: [], verification_policy: NO_I6, plan_context: "",
  file_list: [`src/${id.toLowerCase()}.ts`], ...NO_OBLIGATIONS,
  ...overrides,
});

/** The payload, its first Task completing every Requirement the canonical spec defines. */
const payload = (plan: string, tasks: readonly Readonly<Record<string, unknown>>[]): string => JSON.stringify({
  spec_trace_version: 2,
  plan_title: "admission",
  late_contracts: [],
  spec_file: canonicalSpecBeside(plan),
  plan_file: plan,
  tasks: tasks.map((entry, index) => (index === 0 ? { ...entry, spec_anchors: CLAIMS } : entry)),
});

const tasksOf = (statePath: string): TaskGraph["tasks"] => (JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph).tasks;

const messageOf = (result: Awaited<ReturnType<typeof populate>>): string => (result.kind === "error" ? result.message : "");

describe("populate-task-graph installs only the captured decomposition (loom#328 B11)", () => {
  it("refuses when the decompose agent's stop captured nothing", async () => {
    const { plan, statePath } = repository({});
    const result = await populate(payload(plan, [task("T1")]), []);
    expect(messageOf(result)).toContain("this TaskGraph records no captured decompose output");
    expect(tasksOf(statePath)).toEqual([]);
  });

  it("refuses a payload that is not the captured one, and admits the captured value whatever its whitespace or key order", async () => {
    const { plan, statePath } = repository({});
    const captured = payload(plan, [task("T1")]);
    captureDecomposition(captured);

    const edited = JSON.parse(captured) as { tasks: Array<Record<string, unknown>> };
    edited.tasks[0] = { ...edited.tasks[0], description: "hand-edited" };
    expect(messageOf(await populate(JSON.stringify(edited), []))).toContain("is not the decompose agent's captured output");
    expect(tasksOf(statePath)).toEqual([]);

    const value = JSON.parse(captured) as Record<string, unknown>;
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(value).reverse()), null, 2);
    const result = await populate(reordered, []);
    expect(result.kind, messageOf(result)).toBe("passthrough");
    expect(tasksOf(statePath).map(({ id }) => id)).toContain("T1");
  });

  it("refuses after a refused capture, carrying the retry block", async () => {
    const { plan, statePath } = repository({});
    const defects = ["Task T1: missing required 'depends_on' (use [] when the Task depends on none)"] as const;
    const state = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, unknown>;
    writeFileSync(statePath, JSON.stringify({
      ...state,
      decompose_capture: { kind: "refused", agentId: "a1", attempt: 3, defects, planSha256: artifactDigestOfBytes(readFileSync(plan)) },
    }));
    const result = await populate(payload(plan, [task("T1")]), []);
    expect(messageOf(result)).toContain(renderDecomposeRetryBlock(defects));
    expect(tasksOf(statePath)).toEqual([]);
  });

  it("re-populates in execute only from the same captured payload; an edited one leaves the Tasks as they are", async () => {
    const { plan, statePath } = repository({});
    const captured = payload(plan, [task("T1")]);
    captureDecomposition(captured);
    const first = await populate(captured, []);
    expect(first.kind, messageOf(first)).toBe("passthrough");
    const graphAfterFirst = JSON.parse(readFileSync(statePath, "utf-8")) as TaskGraph;
    expect(graphAfterFirst.current_phase).toBe("execute");

    const again = await populate(captured, []);
    expect(again.kind, messageOf(again)).toBe("passthrough");
    const installed = tasksOf(statePath);
    expect(installed.map(({ id }) => id)).toContain("T1");

    const edited = JSON.parse(captured) as { tasks: Array<Record<string, unknown>> };
    edited.tasks[0] = { ...edited.tasks[0], description: "hand-edited in execute" };
    expect(messageOf(await populate(JSON.stringify(edited), []))).toContain("not the decompose agent's captured output");
    expect(tasksOf(statePath)).toEqual(installed);
  });

  it("judges the capture again under the lock, so one replaced between the read and the write is not populated", async () => {
    const { plan, statePath } = repository({});
    const captured = payload(plan, [task("T1")]);
    captureDecomposition(captured);
    const replaced = admittedCaptureOf(JSON.parse(payload(plan, [task("T2")])) as JsonValue);
    const racing = createPopulateTaskGraphHandler(undefined, undefined, (path) => {
      const store = StateManager.fromPath(path);
      if (store === null) return null;
      return {
        load: () => store.load(),
        updateAndReturn: (mutate) => store.updateAndReturn((locked) => mutate({ ...locked, decompose_capture: replaced })),
      };
    });
    expect(messageOf(await racing(captured, []))).toContain("not the decompose agent's captured output");
    expect(tasksOf(statePath)).toEqual([]);
  });
});

describe("everything population reads is the graph's project's (loom#484)", () => {
  const MANIFEST = JSON.stringify({ schemaVersion: 1, kind: "loom-verification-manifest", checks: [] });

  /** The graph records its plan relative to its project, and a captured payload names plan and spec so. */
  const recordedRelative = (plan: string, statePath: string): string => {
    recordPlanAs(statePath, "plan.md");
    const decomposition = JSON.stringify({
      ...(JSON.parse(payload(plan, [task("T1")])) as Record<string, unknown>), plan_file: "plan.md", spec_file: "spec.md",
    });
    captureDecomposition(decomposition);
    return decomposition;
  };

  /** From here on the process, and the project the harness declares, are another repository. */
  const moveElsewhere = (): string => {
    const elsewhere = repositoryElsewhere("plan.md");
    dirs.push(elsewhere);
    process.chdir(elsewhere);
    process.env.CLAUDE_PROJECT_DIR = elsewhere;
    return elsewhere;
  };

  const populatedAt = (statePath: string): TaskGraph => new StateManager(statePath).load();

  it("populates from its plan, spec, manifest, files and commit when run in another repository with files at the same paths", async () => {
    const { dir, plan, statePath } = repository({ ".loom/verification-manifest.json": MANIFEST, "src/t1.ts": "export const own = true;\n" });
    const decomposition = recordedRelative(plan, statePath);
    committedRepository(dir, {});
    moveElsewhere();

    const result = await populate(decomposition, []);

    expect(result.kind, messageOf(result)).toBe("passthrough");
    const graph = populatedAt(statePath);
    expect(graph).toMatchObject({ plan_file: "plan.md", spec_file: "spec.md" });
    expect(graph.verification_manifest).toEqual(value(freezeVerificationManifest(Buffer.from(MANIFEST))));
    expect(graph.proof_boundary_observation).toEqual({ kind: "captured", revision: headOf(dir) });
    expect(graph.tasks[0]).toMatchObject({ id: "T1", start_sha: headOf(dir), spec_anchor_hashes: { "FR-001": expect.any(String) } });
    expect(graph.tasks[0]?.artifact_baseline).toEqual([{
      artifact: "src/t1.ts", snapshot: { kind: "sha256", digest: sha256Hex("export const own = true;\n") },
    }]);
  });

  it("names the runner of the graph's project, not of the process's, when a Task needs one", async () => {
    const { plan, statePath } = repository({ "package.json": JSON.stringify({ devDependencies: { jest: "30.0.0" } }) });
    recordPlanAs(statePath, "plan.md");
    const decomposition = payload(plan, [task("T1", {
      file_list: ["src/t1.ts", "src/t1.test.ts"], verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } },
    })]);
    captureDecomposition(decomposition);
    writeFileSync(join(moveElsewhere(), "package.json"), JSON.stringify({ devDependencies: { vitest: "3.0.0" } }));

    expect(messageOf(await populate(decomposition, []))).toContain("Suggested runner: jest");
  });

  it("takes nothing from the process's repository for a graph outside any: its own manifest, and no proof boundary", async () => {
    const { dir, plan, statePath } = repository({ ".loom/verification-manifest.json": MANIFEST });
    rmSync(join(dir, ".git"), { recursive: true });
    const decomposition = recordedRelative(plan, statePath);
    moveElsewhere();

    const result = await populate(decomposition, []);

    expect(result.kind, messageOf(result)).toBe("passthrough");
    expect(populatedAt(statePath).verification_manifest).toEqual(value(freezeVerificationManifest(Buffer.from(MANIFEST))));
    expect(populatedAt(statePath).proof_boundary_observation)
      .toEqual({ kind: "absent", cause: `no Git repository root: the TaskGraph's project ${dir} is in no Git repository` });
  });

  it("refuses a graph outside any repository at a place that names no project, rather than take the process's manifest", async () => {
    const { dir, plan, statePath } = repository({});
    rmSync(join(dir, ".git"), { recursive: true });
    const misplaced = join(dir, "graph.json");
    writeFileSync(misplaced, readFileSync(statePath));
    process.env.LOOM_STATE_PATH = misplaced;
    const decomposition = payload(plan, [task("T1")]);
    captureDecomposition(decomposition);
    process.chdir(originalCwd);
    process.env.CLAUDE_PROJECT_DIR = originalCwd;

    expect(messageOf(await populate(decomposition, []))).toContain(`non-canonical State File path ${misplaced}; expected <root>/.claude/state/`);
    expect(tasksOf(misplaced)).toEqual([]);
  });

  it("refuses, naming the cause, when that project cannot be known", async () => {
    const { plan, statePath } = repository({});
    const unknown = graphOfUnknownProject(JSON.parse(readFileSync(statePath, "utf-8")));
    dirs.push(unknown.dir);
    process.env.LOOM_STATE_PATH = unknown.statePath;
    const decomposition = payload(plan, [task("T1")]);
    captureDecomposition(decomposition);

    expect(messageOf(await populate(decomposition, []))).toContain(`Decompose admission unavailable: ${unknownProjectOf(unknown.statePath)}`);
    expect(tasksOf(unknown.statePath)).toEqual([]);
  });
});

describe("the test that pins a declared file travels with it (loom#300)", () => {
  const VERIFY_SHELL_TEST = [
    "import { readFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "it(\"keeps verify.sh strict\", () => {",
    "  expect(readFileSync(join(__dirname, \"../verify.sh\"), \"utf8\")).toContain(\"set -euo pipefail\");",
    "});",
  ].join("\n");
  const T43_REPOSITORY = {
    "scripts/verify.sh": "#!/usr/bin/env bash\nset -euo pipefail\n",
    "scripts/__tests__/verify-shell.test.ts": VERIFY_SHELL_TEST,
  };

  it("refuses T43: scripts/verify.sh declared without the test that pins it, naming the test and the remedy", async () => {
    const { plan, statePath } = repository(T43_REPOSITORY);
    const decomposition = payload(plan, [task("T43", { file_list: ["scripts/verify.sh"] })]);
    captureDecomposition(decomposition);

    const message = messageOf(await populate(decomposition, []));

    expect(message).toContain(
      "Task T43 declares 'scripts/verify.sh', which scripts/__tests__/verify-shell.test.ts references, but no such test " +
      "is in T43's file_list or in an earlier Wave's Task",
    );
    expect(message).toContain("Add a pinning test to T43's file_list");
    expect(tasksOf(statePath)).toEqual([]);
  });

  it("admits T43 when the pinning test is in its file_list, or in an earlier Wave's Task", async () => {
    for (const tasks of [
      [task("T43", { file_list: ["scripts/verify.sh", "scripts/__tests__/verify-shell.test.ts"] })],
      // T43 comes first so it completes every Requirement in Wave 2; Wave 1 traces through T42's Contribution.
      [
        task("T43", { wave: 2, depends_on: ["T42"], file_list: ["scripts/verify.sh"] }),
        task("T42", { file_list: ["scripts/__tests__/verify-shell.test.ts"], spec_contributions: ["FR-001"] }),
      ],
    ]) {
      const { plan, statePath } = repository(T43_REPOSITORY);
      const decomposition = payload(plan, tasks);
      captureDecomposition(decomposition);
      const result = await populate(decomposition, []);
      expect(result.kind, messageOf(result)).toBe("passthrough");
      expect(tasksOf(statePath).map(({ id }) => id)).toContain("T43");
    }
  });

  it("admits a typed waiver of the exact pair, and refuses one naming a test that does not pin the file", async () => {
    const waived = (test: string) => task("T43", {
      file_list: ["scripts/verify.sh"],
      pinning_waivers: [{ path: "scripts/verify.sh", test, reason: "only a comment changes; the strict-mode line stays" }],
    });
    const admitted = repository(T43_REPOSITORY);
    const decomposition = payload(admitted.plan, [waived("scripts/__tests__/verify-shell.test.ts")]);
    captureDecomposition(decomposition);
    const result = await populate(decomposition, []);
    expect(result.kind, messageOf(result)).toBe("passthrough");

    const refused = repository({ ...T43_REPOSITORY, "scripts/__tests__/other.test.ts": "it(\"is unrelated\", () => {});\n" });
    const unrelated = payload(refused.plan, [waived("scripts/__tests__/other.test.ts")]);
    captureDecomposition(unrelated);
    const message = messageOf(await populate(unrelated, []));
    expect(message).toContain("Task T43 waives 'scripts/__tests__/other.test.ts' for 'scripts/verify.sh', but that test does not reference the file");
    expect(message).toContain("which scripts/__tests__/verify-shell.test.ts references");
    expect(tasksOf(refused.statePath)).toEqual([]);
  });
});

describe("every plan obligation is answered (loom#328 B9)", () => {
  const DECIDED_PLAN = "# Plan\n\n## Architectural Decisions\n\n### AD-1: Parse every payload at the boundary\n\nBecause.\n";

  it("refuses a decomposition with no ADR Task for a plan decision, naming it", async () => {
    const { plan, statePath } = repository({}, DECIDED_PLAN);
    const decomposition = payload(plan, [task("T1")]);
    captureDecomposition(decomposition);
    expect(messageOf(await populate(decomposition, []))).toContain(
      "Plan obligation unanswered: decision AD-1 (\"Parse every payload at the boundary\") has no ADR Task",
    );
    expect(tasksOf(statePath)).toEqual([]);
  });

  it("admits the decision answered by its final-Wave ADR Task", async () => {
    const { plan, statePath } = repository({}, DECIDED_PLAN);
    const decomposition = payload(plan, [
      task("T1"),
      task("T2", {
        agent: "adr-writer-agent", wave: 2, depends_on: ["T1"], file_list: ["docs/adr/ADR-0001-parse.md"],
        verification_policy: { regression: { kind: "waived", reason: "documentation-only" }, new_tests: { kind: "waived", reason: "documentation-only" } },
        plan_obligations: [{ kind: "decision", id: "AD-1" }],
      }),
    ]);
    captureDecomposition(decomposition);
    const result = await populate(decomposition, []);
    expect(result.kind, messageOf(result)).toBe("passthrough");
    expect(tasksOf(statePath).map(({ id }) => id)).toEqual(expect.arrayContaining(["T1", "T2"]));
  });
});

describe("what an admitted decomposition leaves to the operator", () => {
  it("names an import that a config it cannot read may resolve, on stderr and to the session", async () => {
    const { plan } = repository({
      "tsconfig.json": "{ \"extends\": \"@tsconfig/base/tsconfig.json\" }\n",
      "src/t1.ts": "export const one = 1;\n",
      "tests/one.test.ts": "import { one } from \"@app/t1\";\n",
    });
    const decomposition = payload(plan, [task("T1")]);
    captureDecomposition(decomposition);
    const stderr: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const result = await populate(decomposition, []).finally(() => spy.mockRestore());
    const notice = "so Loom cannot tell which file `@app/t1` in tests/one.test.ts names.";
    expect(result).toMatchObject({ kind: "passthrough", systemMessage: expect.stringContaining(notice) });
    expect(stderr.filter((line) => line.includes(notice))).toEqual([expect.stringMatching(/^Imports not resolved: .*\n$/u)]);
  });
});

describe("a waiver agrees with its declared paths' classes (loom#328 C1)", () => {
  it("refuses a documentation-only waiver over a source file, naming the path and its class", async () => {
    const { plan, statePath } = repository({});
    const decomposition = payload(plan, [task("T1", {
      file_list: ["docs/guide.md", "src/guide.ts"],
      verification_policy: { regression: { kind: "waived", reason: "documentation-only" }, new_tests: { kind: "waived", reason: "documentation-only" } },
    })]);
    captureDecomposition(decomposition);
    expect(messageOf(await populate(decomposition, []))).toContain(
      "Task T1: verification_policy waives regression and new_tests as 'documentation-only', but file_list path 'src/guide.ts' is a source file",
    );
    expect(tasksOf(statePath)).toEqual([]);
  });
});
