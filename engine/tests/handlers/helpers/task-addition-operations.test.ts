/**
 * The `helper orchestration add-task` and `withdraw-task` shells (ADR-0086):
 * route traits, the quiescence protocol, a committed change the loader
 * accepts, and refusals that leave the State File untouched. The decisions
 * themselves are pinned in tests/core/task-addition.test.ts.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAddTaskOperation, createWithdrawTaskOperation } from "../../../src/handlers/helpers/task-addition-operations";
import { armImplementationAttestation } from "../../../src/core/implementation-lifecycle";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { orchestrationHandler } from "../../../src/handlers/helpers/orchestration";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../../src/handler-routes";
import { parseTaskGraph } from "../../../src/state-file-wire";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { value } from "../../fixtures/parse-result";
import { printedBy } from "../../fixtures/printed";
import { mixedManifest } from "../../fixtures/second-toolchain";
import { sealedWaveGraph, waveTask, withTask } from "../../fixtures/sealed-wave";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import type { TaskGraph } from "../../../src/types";
import { collectingAllBut, collectionUndetermined, engineRunGraph } from "../../fixtures/test-collection";

const cleanup: string[] = [];
let previousStatePath: string | undefined;
afterEach(() => {
  if (previousStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousStatePath;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function installState(graph: TaskGraph = sealedWaveGraph()): string {
  previousStatePath = process.env.LOOM_STATE_PATH;
  const root = canonicalTempDir("loom-add-task-");
  cleanup.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const ARGS = [
  "--sealed-file", "src/serve.ts", "--before", "T3",
  "--description", "Stop re-parsing selected leads", "--reason", "T3's budget test fails on src/serve.ts",
] as const;
const loaded = (statePath: string) => parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8")) as unknown);

describe("add-task and withdraw-task route traits", () => {
  it.each(["add-task", "withdraw-task"] as const)("%s takes only flags, requires the Pi runtime handshake and is parent-only", (operation) => {
    expect(ORCHESTRATION_OPERATIONS[operation]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
    expect(routeConsumesStdin("helper", "orchestration", [operation, ...ARGS])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "orchestration", [operation, ...ARGS])).toBe(true);
  });

  it("no longer routes the retired Forward Fix operations", () => {
    expect(Object.keys(ORCHESTRATION_OPERATIONS)).not.toContain("add-forward-fix");
    expect(Object.keys(ORCHESTRATION_OPERATIONS)).not.toContain("withdraw-forward-fix");
  });
});

describe("add-task shell", () => {
  it("commits the Task, its edge and its edit, and the loader accepts the result", async () => {
    const statePath = installState();
    expect(await createAddTaskOperation(quiescentActivity)([...ARGS])).toEqual({ kind: "allow" });
    const graph = loaded(statePath);
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    expect(graph.value.tasks.map(({ id, wave, status, depends_on }) => [id, wave, status, depends_on])).toEqual([
      ["T1", 1, "completed", []], ["T2", 1, "completed", []], ["T3", 2, "pending", ["T5"]], ["T4", 2, "pending", []], ["T5", 2, "pending", []],
    ]);
    expect(graph.value.wave_plan_edits).toEqual([{
      schemaVersion: 1, kind: "task-added", wave: 2, taskId: "T5", files: ["src/serve.ts"], sealed: ["src/serve.ts"],
      dependsOn: [], dependents: ["T3"], reason: "T3's budget test fails on src/serve.ts", abandonedRunId: null,
    }]);
  });

  it("takes a waiting Task armed for attestation out of the mode and says so", async () => {
    const statePath = installState(withTask(sealedWaveGraph(), "T3", (task) => value(armImplementationAttestation(task, { executing: false })).task));
    const { result, printed } = await printedBy(() => createAddTaskOperation(quiescentActivity)([...ARGS]));
    expect(result).toEqual({ kind: "allow" });
    expect(printed).toContain("T3 now waits for it. Dispatch it from helper orchestration brief.\nLeft attestation mode: T3. The verification policy attest replaced is back");
    expect(value(loaded(statePath)).tasks.find(({ id }) => id === "T3")?.implementation_attestation).toBeUndefined();
  });

  it("replays an identical request without writing", async () => {
    const statePath = installState();
    await createAddTaskOperation(quiescentActivity)([...ARGS]);
    const after = readFileSync(statePath, "utf8");
    expect(await createAddTaskOperation(quiescentActivity)([...ARGS])).toEqual({ kind: "allow" });
    expect(readFileSync(statePath, "utf8")).toBe(after);
  });

  it("refuses malformed arguments before reading any graph", async () => {
    const result = await createAddTaskOperation(quiescentActivity)(["--description", "d", "--reason", "r"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("add-task: name at least one --file or --sealed-file") });
  });

  it("refuses without writing while a subagent is active", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createAddTaskOperation(heldActivity)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("Adding a Task refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const { probe, observations } = appearsUnderTheLock();
    const result = await createAddTaskOperation(probe)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("became active before adding a Task could commit") });
    expect(observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses a precondition without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createAddTaskOperation(quiescentActivity)(["--file", "src/serve.ts", "--description", "d", "--reason", "r"]);
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("add-task refused without changing state (path-not-addable): src/serve.ts belongs to T1"),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reports a non-refusal failure as a failed operation, never as a refusal", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    let calls = 0;
    // Quiet before the lock; the probe then fails under it, which is no refusal.
    const result = await createAddTaskOperation(() => {
      calls += 1;
      if (calls > 1) throw new Error("ledger unreadable");
      return { kind: "quiescent" };
    })([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("add-task failed;") });
    if (result.kind === "error") {
      expect(result.message).toContain("ledger unreadable");
      expect(result.message).not.toContain("refused without changing state");
    }
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});

describe("add-task asks whether the affected runner collects its test files (ADR-0175)", () => {
  const WITH_TEST = ["--file", "src/serve.ts", "--file", "src/serve.test.ts", "--description", "Serve leads", "--reason", "the plan forgot it"] as const;
  const engineRunState = (): string => installState(engineRunGraph(["src/t1.ts", "src/t1.test.ts"]));

  it("refuses an uncollected test file its Task must run, without writing", async () => {
    const statePath = engineRunState();
    const before = readFileSync(statePath, "utf8");
    const { probe, asked } = collectingAllBut("src/serve.test.ts");
    expect(await createAddTaskOperation(quiescentActivity, probe)([...WITH_TEST])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("add-task refused without changing state (test-file-uncollected): Task T2 (Wave 1) declares the test file `src/serve.test.ts`"),
    });
    expect(asked).toEqual([["src/serve.test.ts"]]);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("loom#322: commits a Task whose only test is a second toolchain's, and refuses one no toolchain owns", async () => {
    const adding = (...files: readonly string[]) => [...files.flatMap((file) => ["--file", file]), "--description", "Find the tests", "--reason", "the plan forgot it"];
    const mixedState = (): string => installState(engineRunGraph(["src/main/java/a/A.java", "src/test/java/a/ATest.java"], mixedManifest()));
    const statePath = mixedState();
    const { probe, asked } = collectingAllBut();
    expect(await createAddTaskOperation(quiescentActivity, probe)(adding("scripts/find.ts", "scripts/find.test.ts"))).toEqual({ kind: "allow" });
    expect(asked).toEqual([["scripts/find.test.ts"]]);
    const added = value(loaded(statePath)).tasks.find(({ id }) => id === "T2");
    expect(added).toMatchObject({ file_list: ["scripts/find.ts", "scripts/find.test.ts"], status: "pending" });
    expect(added?.proof?.obligations.map(({ kind }) => kind)).toContain("red-then-green");

    const refusing = mixedState();
    const before = readFileSync(refusing, "utf8");
    expect(await createAddTaskOperation(quiescentActivity, probe)(adding("web/find.ts", "web/find.test.ts"))).toMatchObject({
      kind: "error", message: expect.stringContaining("beneath scripts: .test.ts"),
    });
    expect(readFileSync(refusing, "utf8")).toBe(before);
  });

  it("commits a collected one, and says what it could not determine", async () => {
    engineRunState();
    expect(await createAddTaskOperation(quiescentActivity, collectingAllBut().probe)([...WITH_TEST])).toEqual({ kind: "allow" });
    engineRunState();
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createAddTaskOperation(quiescentActivity, collectionUndetermined("no report").probe)([...WITH_TEST])).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toContain("Test collection: Loom could not tell whether the affectedRunner collects `src/serve.test.ts`: no report.\n");
    } finally {
      said.mockRestore();
    }
  });
});

describe("withdraw-task", () => {
  const WITHDRAW = ["--task", "T5", "--reason", "the fix belongs in T4"] as const;
  const dispatch = (args: readonly string[]) => orchestrationHandler(() => {
    throw new Error("add-task and withdraw-task advance no program and need no emission");
  })("", [...args]);

  /** A State File holding a committed, never-dispatched added Task T5, and its bytes. */
  const installAdded = async (): Promise<Readonly<{ statePath: string; before: string }>> => {
    const statePath = installState();
    expect(await createAddTaskOperation(quiescentActivity)([...ARGS])).toEqual({ kind: "allow" });
    return { statePath, before: readFileSync(statePath, "utf8") };
  };

  it("adds and withdraws through the dispatcher, names the released Tasks, and the loader accepts the result", async () => {
    const statePath = installState();
    expect(await dispatch(["add-task", ...ARGS])).toEqual({ kind: "allow" });
    const written: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      expect(await dispatch(["withdraw-task", ...WITHDRAW])).toEqual({ kind: "allow" });
    } finally {
      process.stdout.write = write;
    }
    expect(written.join("")).toContain("Wave 2: T5 withdrawn; T3 no longer waits for it.");
    const graph = loaded(statePath);
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    expect(graph.value.tasks.some(({ id }) => id === "T5")).toBe(false);
    expect(graph.value.tasks.find(({ id }) => id === "T3")?.depends_on).toEqual([]);
    expect(graph.value.wave_plan_edits?.map(({ kind, taskId }) => [kind, taskId])).toEqual([["task-added", "T5"], ["task-withdrawn", "T5"]]);
  });

  it("refuses a Task add-task did not append, without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createWithdrawTaskOperation(quiescentActivity)(["--task", "T4", "--reason", "r"]);
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("withdraw-task refused without changing state (not-an-added-task)"),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("replays a committed withdrawal without writing", async () => {
    const { statePath } = await installAdded();
    expect(await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW])).toEqual({ kind: "allow" });
    const after = readFileSync(statePath, "utf8");
    expect(await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW])).toEqual({ kind: "allow" });
    expect(readFileSync(statePath, "utf8")).toBe(after);
  });

  it("refuses malformed arguments before reading any graph", async () => {
    const result = await createWithdrawTaskOperation(quiescentActivity)(["--task", "T5"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("withdraw-task: --reason must say why") });
  });

  it("reports a missing task graph", async () => {
    const statePath = installState();
    rmSync(statePath);
    const result = await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("withdraw-task: No task graph at") });
  });

  it("refuses without writing while a subagent is active", async () => {
    const { statePath, before } = await installAdded();
    const result = await createWithdrawTaskOperation(heldActivity)([...WITHDRAW]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("Withdrawing a Task refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const { statePath, before } = await installAdded();
    const { probe, observations } = appearsUnderTheLock();
    const result = await createWithdrawTaskOperation(probe)([...WITHDRAW]);
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("refused without changing state (subagent-active): A subagent became active before withdrawing a Task could commit"),
    });
    expect(observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});

describe("add-task and withdraw-task keep a Declared Deletion's references in scope (loom#365, ADR-0143)", () => {
  /**
   * Wave 2's T4 deletes src/legacy.ts, which the sealed src/serve.ts imports:
   * a reference the stored graph already leaves out of scope, as a graph
   * populated before the rule may. `files` are written to the repository.
   */
  function installDeletion(files: Readonly<Record<string, string>>): string {
    const statePath = installState();
    const root = join(statePath, "..", "..", "..");
    writeFileSync(statePath, JSON.stringify(sealedWaveGraph({
      tasks: [...sealedWaveGraph().tasks.slice(0, 3), waveTask("T4", 2, ["src/other.ts", "src/legacy.ts"], { deleted_files: ["src/legacy.ts"] })],
    })));
    for (const [path, text] of Object.entries({ "src/legacy.ts": "export const legacy = 1;\n", "src/serve.ts": "import { legacy } from \"./legacy.js\";\n", ...files })) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return statePath;
  }

  const ADD_BEFORE_T4 = [
    "--sealed-file", "src/serve.ts", "--before", "T4",
    "--description", "Drop the legacy import", "--reason", "T4 deletes src/legacy.ts, which src/serve.ts imports",
  ] as const;
  const WITHDRAW_T5 = ["--task", "T5", "--reason", "T4 takes the import itself"] as const;

  it("adds a Task to a graph that already leaves a reference out of scope, reading nothing: an added Task only grows scopes", async () => {
    // A repository the read would refuse proves add-task never reads it.
    const statePath = installDeletion({ "src/generated.ts": "x".repeat(4 * 1024 * 1024 + 1) });
    expect(await createAddTaskOperation(quiescentActivity)([...ADD_BEFORE_T4])).toEqual({ kind: "allow" });
    expect(await createAddTaskOperation(quiescentActivity)([
      "--file", "src/unrelated.ts", "--description", "Unrelated", "--reason", "an unrelated fix", "--new-tests", "existing-tests-sufficient",
    ])).toEqual({ kind: "allow" });
    const graph = loaded(statePath);
    expect(graph.ok && graph.value.tasks.map(({ id }) => id)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6"]);
  });

  it("refuses withdrawing the added Task that held the importer for the deleting Task, without writing", async () => {
    const statePath = installDeletion({});
    expect(await createAddTaskOperation(quiescentActivity)([...ADD_BEFORE_T4])).toEqual({ kind: "allow" });
    const before = readFileSync(statePath, "utf8");
    expect(await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW_T5])).toEqual({
      kind: "error",
      message: "withdraw-task refused without changing state (references-out-of-scope): the edit would leave a Removal's " +
        "references out of scope: Task T4 deletes 'src/legacy.ts', but src/serve.ts references it and is in no file_list of " +
        "T4 or a pending Task it depends on, and deleted by no Task of Wave 2 or earlier: the Task would leave that file broken outside " +
        "its scope. Add each to T4's file_list (or to a pending Task T4 depends on), or, when it goes too, declare it deleted in the " +
        "deleted_files of a Task of Wave 2 or earlier that lists it",
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("says beside a committed withdrawal which imports it could not resolve", async () => {
    installDeletion({ "tsconfig.json": "{ \"extends\": \"@tsconfig/base/tsconfig.json\" }\n", "src/serve.ts": "import { legacy } from \"@app/legacy\";\n" });
    expect(await createAddTaskOperation(quiescentActivity)([...ADD_BEFORE_T4])).toEqual({ kind: "allow" });
    const said = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW_T5])).toEqual({ kind: "allow" });
      expect(said.mock.calls.at(-1)?.[0]).toMatch(/\nImports not resolved: .* `@app\/legacy` in src\/serve\.ts names\. .*\n$/u);
    } finally {
      said.mockRestore();
    }
  });

  it("fails closed without writing when the repository cannot be read for the withdrawal", async () => {
    const statePath = installDeletion({});
    expect(await createAddTaskOperation(quiescentActivity)([...ADD_BEFORE_T4])).toEqual({ kind: "allow" });
    writeFileSync(join(statePath, "..", "..", "..", "src", "generated.ts"), "x".repeat(4 * 1024 * 1024 + 1));
    const before = readFileSync(statePath, "utf8");
    expect(await createWithdrawTaskOperation(quiescentActivity)([...WITHDRAW_T5])).toEqual({
      kind: "error",
      message: "withdraw-task could not run, and nothing changed: the repository cannot be read for the TaskGraph's Declared " +
        "Deletions: file src/generated.ts is larger than 4194304 bytes and cannot be scanned",
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});
