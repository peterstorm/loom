/**
 * The `helper orchestration rescope-task` shell (loom#198, Cause 3): route
 * traits, the quiescence protocol, the start_sha baseline read, and refusals
 * that leave the State File untouched. The decision itself is pinned in
 * tests/core/task-rescope.test.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRescopeTaskOperation, type BaselineReader } from "../../../src/handlers/helpers/rescope-task";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../../src/handler-routes";
import { newWaveGate } from "../../../src/core/wave-gate-model";
import type { Task, TaskGraph } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { engineRunTestEvidence, POPULATION_ADOPTION } from "../../../src/core/test-evidence-authority";
import { functionReshape } from "../../fixtures/function-reshape";
import { i6RunnerManifest } from "../../fixtures/i6-runner-manifest";
import { value } from "../../fixtures/parse-result";
import { collectingAllBut, collectionUndetermined } from "../../fixtures/test-collection";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import { i6PendingTaskFixture, protectedGraphFixture } from "../../fixtures/task-lifecycle";

const cleanup: string[] = [];
let previousStatePath: string | undefined;
afterEach(() => {
  if (previousStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousStatePath;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** A pending new-tests Task of Wave 1 under the I6-era manifest. */
const pendingTask = (id: string, fileList: readonly string[], extra: Partial<Task> = {}): Task => i6PendingTaskFixture({
  id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [],
  file_list: [...fileList], spec_anchors: [], spec_contributions: [], review_status: "pending",
  verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } },
  ...extra,
});

/** Wave 1 current with pending T1 (no test file) and T2, in `root` (a fresh temp dir by default). */
function installState(t1: Task = pendingTask("T1", ["src/t1.ts"]), root = canonicalTempDir("loom-rescope-task-")): string {
  previousStatePath = process.env.LOOM_STATE_PATH;
  cleanup.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  const graph: TaskGraph = protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    wave_gates: { "1": newWaveGate() },
    tasks: [t1, pendingTask("T2", ["src/t2.ts", "src/t2.test.ts"])],
  });
  writeFileSync(statePath, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const ARGS = ["--task", "T1", "--add-file", "src/t1.test.ts", "--reason", "T1 needs its test file"] as const;
const noRead: BaselineReader = () => { throw new Error("no baseline read is owed"); };

type Written = Readonly<{ tasks: readonly Task[]; wave_plan_edits?: readonly Readonly<Record<string, unknown>>[] }>;
const written = (statePath: string): Written => JSON.parse(readFileSync(statePath, "utf8")) as Written;

describe("rescope-task route traits", () => {
  it("takes only flags, requires the Pi runtime handshake and is parent-only, like every mutating operation", () => {
    expect(ORCHESTRATION_OPERATIONS["rescope-task"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
    expect(routeConsumesStdin("helper", "orchestration", ["rescope-task", ...ARGS])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "orchestration", ["rescope-task", ...ARGS])).toBe(true);
  });
});

describe("rescope-task asks whether the affected runner collects an added test file (ADR-0175)", () => {
  /** The installed graph as population freezes one that only engine runs prove. */
  function engineRunState(): string {
    const statePath = installState();
    const graph: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    const testEvidence = value(engineRunTestEvidence(i6RunnerManifest(), POPULATION_ADOPTION));
    writeFileSync(statePath, JSON.stringify(Object.assign({}, graph, { test_evidence: testEvidence })));
    return statePath;
  }
  const rescope = (probe: ReturnType<typeof collectingAllBut>["probe"], args: readonly string[] = ARGS) =>
    createRescopeTaskOperation(quiescentActivity, noRead, probe)([...args]);

  it("refuses an uncollected file without writing, naming the Task and the file", async () => {
    const statePath = engineRunState();
    const before = readFileSync(statePath, "utf8");
    const { probe, asked } = collectingAllBut("src/t1.test.ts");
    expect(await rescope(probe)).toMatchObject({
      kind: "error",
      message: expect.stringContaining("Task T1 (Wave 1) declares the test file `src/t1.test.ts`, which the project's affectedRunner does not collect"),
    });
    expect(asked).toEqual([["src/t1.test.ts"]]);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("commits a collected file, and one it could not determine with a notice", async () => {
    engineRunState();
    expect(await rescope(collectingAllBut().probe)).toEqual({ kind: "allow" });
    engineRunState();
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await rescope(collectionUndetermined("the runner wrote no report").probe)).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toContain(
        "Test collection: Loom could not tell whether the affectedRunner collects `src/t1.test.ts`: the runner wrote no report.\n");
    } finally {
      said.mockRestore();
    }
  });

  it("asks nothing for an edit that adds no test file, or in a graph that admits agents' own commands", async () => {
    engineRunState();
    const { probe, asked } = collectingAllBut();
    expect(await rescope(probe, ["--task", "T2", "--add-file", "src/more.ts", "--reason", "r"])).toEqual({ kind: "allow" });
    installState();
    expect(await rescope(probe)).toEqual({ kind: "allow" });
    expect(asked).toEqual([]);
  });
});

describe("rescope-task shell", () => {
  it("commits the re-scope and its audit, reading no baseline when the Task carries none", async () => {
    const statePath = installState();
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([...ARGS])).toEqual({ kind: "allow" });
    const graph = written(statePath);
    expect(graph.tasks.find(({ id }) => id === "T1")?.file_list).toEqual(["src/t1.ts", "src/t1.test.ts"]);
    expect(graph.wave_plan_edits).toEqual([{
      schemaVersion: 1, kind: "task-rescoped", wave: 1, taskId: "T1",
      added: ["src/t1.test.ts"], removed: [], baselineRevision: null, reason: "T1 needs its test file",
    }]);
  });

  it("records a waiver for the types the Task reshapes, and says so", async () => {
    const statePath = installState(pendingTask("T1", ["src/t1.ts", "src/t1.test.ts"], {
      reshaped_types: [{ type: "Kind", path: "src/t1.ts", change: "case", waivers: [] }],
    }));
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)(["--task", "T1", "--waive-file", "src/log.ts", "--reason", "only prints it"]))
        .toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toContain("T1 re-scoped: waived for what it reshapes: src/log.ts. ");
    } finally {
      said.mockRestore();
    }
    expect(written(statePath).tasks.find(({ id }) => id === "T1")?.reshaped_types?.[0]?.waivers).toEqual([{ path: "src/log.ts", reason: "only prints it" }]);
    expect(written(statePath).wave_plan_edits?.[0]).toMatchObject({ waived: ["src/log.ts"] });
  });

  it("says which type and function the Task no longer reshapes when it gives up their file", async () => {
    installState(pendingTask("T1", ["src/t1.ts", "src/t1.test.ts"], {
      reshaped_types: [{ type: "Kind", path: "src/t1.ts", change: "case", waivers: [] }, functionReshape("Kind.of", "src/t1.ts")],
    }));
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)(["--task", "T1", "--remove-file", "src/t1.ts", "--reason", "moved"])).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toContain("T1 re-scoped: removed src/t1.ts; no longer declared to reshape 'Kind', whose file src/t1.ts it gave up; no longer declared to reshape 'Kind.of', whose file src/t1.ts it gave up. ");
    } finally {
      said.mockRestore();
    }
  });

  it("is idempotent: a repeat leaves the State File byte-identical", async () => {
    const statePath = installState();
    await createRescopeTaskOperation(quiescentActivity, noRead)([...ARGS]);
    const once = readFileSync(statePath, "utf8");
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([...ARGS])).toEqual({ kind: "allow" });
    expect(readFileSync(statePath, "utf8")).toBe(once);
  });

  it("reads the added files at the Task's start_sha and extends its baseline", async () => {
    const start = "b".repeat(40);
    const statePath = installState(pendingTask("T1", ["src/t1.ts"], {
      start_sha: start,
      artifact_baseline: [{ artifact: "src/t1.ts", snapshot: { kind: "sha256", digest: "1".repeat(64) } }],
    }));
    const reads: unknown[] = [];
    const reader: BaselineReader = (_statePath, duty) => {
      reads.push(duty);
      return { revision: duty.revision, entries: [{ artifact: "src/t1.test.ts", snapshot: { kind: "missing" } }] };
    };
    expect(await createRescopeTaskOperation(quiescentActivity, reader)([...ARGS])).toEqual({ kind: "allow" });
    expect(reads).toEqual([{ revision: start, paths: ["src/t1.test.ts"] }]);
    const t1 = written(statePath).tasks.find(({ id }) => id === "T1");
    expect(t1?.artifact_baseline?.map(({ artifact }) => artifact)).toEqual(["src/t1.ts", "src/t1.test.ts"]);
    expect(written(statePath).wave_plan_edits?.[0]).toMatchObject({ baselineRevision: start });
  });

  it("refuses without writing when the baseline read fails", async () => {
    const statePath = installState(pendingTask("T1", ["src/t1.ts"], {
      start_sha: "b".repeat(40),
      artifact_baseline: [{ artifact: "src/t1.ts", snapshot: { kind: "sha256", digest: "1".repeat(64) } }],
    }));
    const before = readFileSync(statePath, "utf8");
    const failing: BaselineReader = () => { throw new Error("bad object bbbb"); };
    expect(await createRescopeTaskOperation(quiescentActivity, failing)([...ARGS]))
      .toEqual({ kind: "error", message: "rescope-task refused without changing state: bad object bbbb" });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reads the start_sha baseline from Git through the production reader", async () => {
    const root = canonicalTempDir("loom-rescope-task-git-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "--quiet");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "t1.test.ts"), "// written before the Task started\n");
    git("add", ".");
    git("-c", "user.email=loom@example.invalid", "-c", "user.name=loom", "commit", "--quiet", "-m", "start");
    const start = git("rev-parse", "HEAD");
    writeFileSync(join(root, "src", "t1.test.ts"), "// changed after the Task started\n");
    const statePath = installState(pendingTask("T1", ["src/t1.ts"], {
      start_sha: start,
      artifact_baseline: [{ artifact: "src/t1.ts", snapshot: { kind: "missing" } }],
    }), root);

    expect(await createRescopeTaskOperation(quiescentActivity)([...ARGS])).toEqual({ kind: "allow" });

    const baseline = written(statePath).tasks.find(({ id }) => id === "T1")?.artifact_baseline;
    const added = baseline?.find(({ artifact }) => artifact === "src/t1.test.ts");
    expect(added?.snapshot.kind).toBe("sha256");
    const startBytes = execFileSync("git", ["show", `${start}:src/t1.test.ts`], { cwd: root });
    const { createHash } = await import("node:crypto");
    expect(added?.snapshot).toEqual({ kind: "sha256", digest: createHash("sha256").update(startBytes).digest("hex") });
  });

  it("refuses malformed arguments before reading any graph", async () => {
    const result = await createRescopeTaskOperation(quiescentActivity, noRead)(["--task", "T1", "--reason", "r"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("name at least one --add-file, --add-sealed-file, --remove-file, --delete-file, --waive-file or --may-change-file") });
  });

  it("refuses without writing while a subagent is active", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeTaskOperation(heldActivity, noRead)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const { probe, observations } = appearsUnderTheLock();
    const result = await createRescopeTaskOperation(probe, noRead)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("became active before the task re-scope could commit") });
    expect(observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses a decision without writing, naming the cause", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeTaskOperation(quiescentActivity, noRead)(["--task", "T2", "--remove-file", "src/t2.test.ts", "--reason", "r"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(/^rescope-task refused without changing state: Task T2 requires new tests/) });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});

describe("rescope-task --delete-file (loom#340, ADR-0134)", () => {
  it("commits a Declared Deletion, audits it and says so", async () => {
    const statePath = installState(pendingTask("T1", ["src/t1.ts", "src/t1.test.ts", "src/t1-legacy.test.ts"]));
    const stdout: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => { stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
        "--task", "T1", "--delete-file", "src/t1-legacy.test.ts", "--reason", "the rewrite retires the legacy test",
      ])).toEqual({ kind: "allow" });
    } finally {
      process.stdout.write = write;
    }
    const graph = written(statePath);
    expect(graph.tasks.find(({ id }) => id === "T1")?.deleted_files).toEqual(["src/t1-legacy.test.ts"]);
    expect(graph.wave_plan_edits).toEqual([{
      schemaVersion: 1, kind: "task-rescoped", wave: 1, taskId: "T1",
      added: [], removed: [], deleted: ["src/t1-legacy.test.ts"], baselineRevision: null, reason: "the rewrite retires the legacy test",
    }]);
    expect(stdout.join("")).toContain("T1 re-scoped: declared deleted src/t1-legacy.test.ts.");
  });
});

describe("rescope-task --may-change-file (loom#366, ADR-0174)", () => {
  it("marks a listed file, audits it and says so; a repeat says nothing changed", async () => {
    const statePath = installState(pendingTask("T1", ["src/t1.ts", "src/t1.test.ts", "bun.lock"]));
    const args = ["--task", "T1", "--may-change-file", "bun.lock", "--reason", "no dependency moved"];
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)(args)).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toContain("T1 re-scoped: may now stay unchanged: bun.lock. ");
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)(args)).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toBe("T1's file_list, Declared Deletions, waivers and May-Change Files already match; nothing changed.\n");
    } finally {
      said.mockRestore();
    }
    const graph = written(statePath);
    expect(graph.tasks.find(({ id }) => id === "T1")?.may_change_files).toEqual(["bun.lock"]);
    expect(graph.wave_plan_edits).toMatchObject([{ added: [], removed: [], mayChange: ["bun.lock"] }]);
  });
});

describe("rescope-task keeps a Declared Deletion's references in scope (loom#365, ADR-0143)", () => {
  /** T1 holds src/legacy.ts and its importer src/user.ts; `files` are written to the repository too. */
  function installRepository(files: Readonly<Record<string, string>> = {}, t1: Task = pendingTask("T1", ["src/t1.ts", "src/t1.test.ts", "src/legacy.ts", "src/user.ts"])): string {
    const root = canonicalTempDir("loom-rescope-task-");
    for (const [path, text] of Object.entries({ "src/legacy.ts": "export const legacy = 1;\n", "src/user.ts": "import { legacy } from \"./legacy.js\";\n", ...files })) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return installState(t1, root);
  }

  const REFUSAL = "Task T1 deletes 'src/legacy.ts', but src/user.ts references it and is in no file_list of T1 or a pending Task it " +
    "depends on, and deleted by no Task of Wave 1 or earlier: the Task would leave that file broken outside its scope. Add " +
    "each to T1's file_list (or to a pending Task T1 depends on), or, when it goes too, declare it deleted in the deleted_files of a " +
    "Task of Wave 1 or earlier that lists it";

  it("refuses --delete-file whose kept importer leaves scope with --remove-file, without writing", async () => {
    const statePath = installRepository();
    const before = readFileSync(statePath, "utf8");
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
      "--task", "T1", "--delete-file", "src/legacy.ts", "--remove-file", "src/user.ts", "--reason", "retire the legacy module",
    ])).toEqual({
      kind: "error",
      message: `rescope-task refused without changing state: the edit would leave a Removal's references out of scope: ${REFUSAL}`,
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses --remove-file of the importer of a file the Task already deletes", async () => {
    const statePath = installRepository({}, pendingTask("T1", ["src/t1.ts", "src/t1.test.ts", "src/legacy.ts", "src/user.ts"], { deleted_files: ["src/legacy.ts"] }));
    const before = readFileSync(statePath, "utf8");
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
      "--task", "T1", "--remove-file", "src/user.ts", "--reason", "the importer is someone else's",
    ])).toEqual({
      kind: "error",
      message: `rescope-task refused without changing state: the edit would leave a Removal's references out of scope: ${REFUSAL}`,
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("says beside a committed deletion which imports it could not resolve, and nothing of them for an edit that reads nothing", async () => {
    installRepository({ "tsconfig.json": "{ \"extends\": \"@tsconfig/base/tsconfig.json\" }\n", "src/far.ts": "import { legacy } from \"@app/legacy\";\n" });
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
        "--task", "T1", "--delete-file", "src/legacy.ts", "--reason", "retire the legacy module",
      ])).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toMatch(/\nImports not resolved: tsconfig tsconfig\.json extends .* `@app\/legacy` in src\/far\.ts names\. .*\n$/u);
      expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
        "--task", "T1", "--add-file", "src/new.ts", "--reason", "one more file",
      ])).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).not.toContain("Imports not resolved");
    } finally {
      said.mockRestore();
    }
  });

  it("commits --delete-file once the importer is in scope, and a deletion set that travels together", async () => {
    const statePath = installRepository();
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
      "--task", "T1", "--delete-file", "src/legacy.ts", "--reason", "retire the legacy module",
    ])).toEqual({ kind: "allow" });
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
      "--task", "T1", "--delete-file", "src/user.ts", "--reason", "its only importer goes too",
    ])).toEqual({ kind: "allow" });
    expect(written(statePath).tasks.find(({ id }) => id === "T1")?.deleted_files).toEqual(["src/legacy.ts", "src/user.ts"]);
  });

  it("adds a file without reading the repository, even to a graph that already leaves a reference out of scope", async () => {
    // A file the read would refuse proves --add-file never reads.
    const statePath = installRepository(
      { "src/generated.ts": "x".repeat(4 * 1024 * 1024 + 1) },
      pendingTask("T1", ["src/t1.ts", "src/t1.test.ts", "src/legacy.ts"], { deleted_files: ["src/legacy.ts"] }),
    );
    expect(await createRescopeTaskOperation(quiescentActivity, noRead)([
      "--task", "T1", "--add-file", "src/t1.helper.ts", "--reason", "T1 needs a helper",
    ])).toEqual({ kind: "allow" });
    expect(written(statePath).tasks.find(({ id }) => id === "T1")?.file_list).toContain("src/t1.helper.ts");
  });
});
