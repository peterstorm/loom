import { describe, expect, it } from "vitest";
import type { AcceptanceContract, AcceptanceFailure } from "../../src/core/acceptance-contract";
import { settledBreachLines, settledBreaches, settledClaimantLines, settledConformanceProblem, settledScopes, settledSuiteBlock, settledTasks, type SettledBreach } from "../../src/core/settled-claimants";
import type { Task, TaskGraph } from "../../src/types";
import { digest } from "../fixtures/acceptance-fixtures";
import { completedWaveGateFixture, protectedGraphFixture, satisfiedProof, taskFixture } from "../fixtures/task-lifecycle";

const task = (id: string, wave: number, status: "pending" | "implemented" | "completed", anchors: readonly string[], files: readonly string[]): Task =>
  taskFixture({
    id, description: id, agent: "code-implementer-agent", wave, depends_on: [], file_list: [...files], spec_anchors: [...anchors], spec_contributions: [],
    status, ...(status === "pending" ? {} : { proof: satisfiedProof(files) }), review_status: status === "completed" ? "passed" : "pending",
  });

const contract = (id: string, contractTask: string, anchor: string, state: "frozen" | "revised"): AcceptanceContract => {
  const types = `src/${id}-types.ts`;
  const acceptance = `tests/${id}.acceptance.test.ts`;
  const paths = [{ path: types, sha256: digest("a") }, { path: acceptance, sha256: digest("b") }] as const;
  return {
    schemaVersion: 1, id, title: id, statement: "It holds.", contractTask, types: { kind: "file", path: types },
    acceptance: [{ path: acceptance, anchors: [anchor] }], supportedDomain: null,
    freeze: state === "revised" ? { state, paths } : { state, wave: 1, paths, roster: [{ file: acceptance, name: `${anchor}: holds`, anchors: [anchor] }] },
    revisions: state === "frozen" ? [] : [{ revision: 1, reason: "wrong", previous: [{ path: types, sha256: digest("c") }, paths[1]], paths, revalidatedTaskIds: [] }],
  };
};

/** Waves 1 and 2 completed, Wave 3 current. T3 of Wave 2 claims both contracts and binds a file to each; T4 lists T3's first file too. */
const graph = (overrides: Partial<TaskGraph> = {}): TaskGraph => protectedGraphFixture({
  spec_trace_version: 2, current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null, current_wave: 3, executing_tasks: [],
  tasks: [
    task("T1", 1, "completed", [], ["src/CT-1-types.ts", "tests/CT-1.acceptance.test.ts"]),
    task("T2", 1, "completed", [], ["src/CT-2-types.ts", "tests/CT-2.acceptance.test.ts"]),
    task("T3", 2, "completed", ["AS-001", "AS-002"], ["src/one.ts", "src/two.ts"]),
    task("T4", 2, "completed", [], ["src/one.ts"]),
    task("T5", 3, "pending", [], ["src/five.ts"]),
  ],
  wave_gates: {},
  wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 }), completedWaveGateFixture({ runId: "run.wave-2", wave: 2 })],
  acceptance_contracts: [contract("CT-1", "T1", "AS-001", "revised"), contract("CT-2", "T2", "AS-002", "frozen")],
  export_bindings: [
    { path: "src/one.ts", contract: "CT-1", exports: [{ name: "one", alias: "OneFn" }] },
    { path: "src/two.ts", contract: "CT-2", exports: [{ name: "two", alias: "TwoFn" }] },
  ],
  ...overrides,
});

/** `taskId` of the fixture settled `path`, which breaks `contractId`. */
const breach = (taskId: string, path: string, contractId = "CT-1"): SettledBreach => {
  const settledBy = graph().tasks.find(({ id }) => id === taskId);
  const broken = graph().acceptance_contracts?.find(({ id }) => id === contractId);
  if (settledBy === undefined || broken === undefined) throw new Error("the fixture holds no such Task or contract");
  return { contract: broken, task: settledBy, path, violations: [{ subject: "one", reason: "deleted", remedy: null }] };
};

describe("settledTasks", () => {
  it("are the Tasks of the completed Waves only", () => {
    expect(settledTasks(graph()).map(({ id }) => id)).toEqual(["T1", "T2", "T3", "T4"]);
    expect(settledTasks(graph({ wave_gate_history: undefined }))).toEqual([]);
  });
});

describe("settledScopes", () => {
  it("are the settled files a revised contract judges, narrowed to that contract", () => {
    const scopes = settledScopes(graph());
    expect(scopes.map(({ task: { id }, contract: { id: judgedBy }, scope }) => [id, judgedBy, ...scope.contracts.map((owed) => owed.id)])).toEqual([["T3", "CT-1", "CT-1"], ["T4", "CT-1", "CT-1"]]);
    expect(scopes[0]?.scope.bindings.map(({ path }) => path)).toEqual(["src/one.ts"]);
    expect(scopes[0]?.scope.files.map(({ path }) => path)).toEqual(["src/one.ts", "src/two.ts"]);
  });

  it("are one for each revised contract a settled Task owes", () => {
    const both = graph({ acceptance_contracts: [contract("CT-1", "T1", "AS-001", "revised"), contract("CT-2", "T2", "AS-002", "revised")] });
    expect(settledScopes(both).map(({ task: { id }, scope }) => [id, scope.contracts.map((owed) => owed.id).join(), scope.bindings.map(({ path }) => path)])).toEqual([
      ["T3", "CT-1", ["src/one.ts"]], ["T4", "CT-1", ["src/one.ts"]], ["T3", "CT-2", ["src/two.ts"]],
    ]);
  });

  it("never judge another contract's types file as code, though the Task that wrote it owes the revised contract", () => {
    const base = graph();
    const files = ["src/CT-2-types.ts", "tests/CT-2.acceptance.test.ts", "src/extra.ts"];
    const boundToRevised = (base.export_bindings ?? []).filter(({ contract: id }) => id === "CT-1").map((binding) => ({ ...binding, path: "src/extra.ts" }));
    const bound = graph({
      tasks: base.tasks.map((entry) => entry.id === "T2" ? task("T2", 1, "completed", [], files) : entry),
      export_bindings: [...base.export_bindings ?? [], ...boundToRevised],
    });
    const written = settledScopes(bound).find(({ task: { id } }) => id === "T2");
    expect(written?.scope.files.map(({ path }) => path)).toEqual(["src/extra.ts"]);
  });

  it("are none while no contract is revised, or the graph stamps no bindings", () => {
    expect(settledScopes(graph({ acceptance_contracts: [contract("CT-1", "T1", "AS-001", "frozen")], export_bindings: [] }))).toEqual([]);
    expect(settledScopes(graph({ acceptance_contracts: undefined, export_bindings: undefined }))).toEqual([]);
    expect(settledScopes(graph({ export_bindings: undefined }))).toEqual([]);
  });
});

describe("settledBreaches", () => {
  it("names the Task, its Wave and the contract of each violated file", () => {
    const [settled] = settledScopes(graph());
    if (settled === undefined) throw new Error("the fixture owes a scope");
    const { violations } = breach("T3", "src/one.ts");
    expect(settledBreaches(settled, { kind: "judged", violations: new Map([["src/one.ts", violations]]) })).toEqual([breach("T3", "src/one.ts")]);
    expect(settledBreaches(settled, { kind: "not-owed" })).toEqual([]);
  });
});

describe("settledBreachLines", () => {
  it("names a file two Tasks settled once, by the last of them, with the command that takes sealed code", () => {
    expect(settledBreachLines(graph(), [breach("T3", "src/one.ts"), breach("T4", "src/one.ts")])).toEqual([
      "CT-1: src/one.ts:\n  - one: deleted (settled by T4 in Wave 2): " +
      "helper orchestration add-task --sealed-file 'src/one.ts' --description '<the change>' --reason '<why>'",
    ]);
  });

  it("knows one file by either spelling, and names it once for each contract it breaks", () => {
    const lines = settledBreachLines(graph(), [breach("T3", "src/one.ts"), breach("T4", "./src/one.ts"), breach("T3", "src/one.ts", "CT-2")]);
    expect(lines.map((line) => line.split(" ").slice(0, 2).join(" ").split("\n")[0])).toEqual(["CT-1: ./src/one.ts:", "CT-2: src/one.ts:"]);
  });

  it("names each file on its own line", () => {
    expect(settledBreachLines(graph(), [breach("T3", "src/one.ts"), breach("T3", "src/two.ts")])).toHaveLength(2);
  });

  it("names the current Wave's Task when it already lists the file", () => {
    const base = graph();
    const repairing = graph({ tasks: [...base.tasks, task("T6", 3, "implemented", [], ["src/one.ts"])] });
    expect(settledBreachLines(repairing, [breach("T3", "src/one.ts")])[0]).toContain("helper orchestration reopen-task --wave 3 --task T6");
  });
});

describe("settledConformanceProblem", () => {
  it("is none when clear, and otherwise says whether code breaks the contract or could not be judged", () => {
    expect(settledConformanceProblem({ kind: "clear" })).toBeNull();
    expect(settledConformanceProblem({ kind: "breached", lines: ["one", "two"] })).toBe(
      "code of completed Waves breaks a contract revised since, so the revision cannot be frozen:\n  - one\n  - two");
    expect(settledConformanceProblem({ kind: "unobservable", reason: "EIO" })).toBe(
      "the files completed Waves settled could not be judged against the revised contracts: EIO");
  });
});

describe("settledSuiteBlock", () => {
  it("is none when clear", () => {
    expect(settledSuiteBlock({ kind: "clear" })).toBeNull();
  });

  it("blames broken code on the Wave's artifacts, and says the repairs wait for the run to be abandoned", () => {
    const breached = { kind: "breached", lines: ["one"] } as const;
    expect(settledSuiteBlock(breached)).toEqual({
      category: "artifact",
      message: `${settledConformanceProblem(breached)}\nAbandon this Wave Gate run first; no command above is accepted while it is live.`,
    });
  });

  it("blames files it cannot judge on the infrastructure, and says what to do when a contract file itself is the cause", () => {
    const unobservable = { kind: "unobservable", reason: "src/CT-1-types.ts does not parse" } as const;
    expect(settledSuiteBlock(unobservable)).toEqual({
      category: "infrastructure",
      message: `${settledConformanceProblem(unobservable)}\nResume this Wave Gate run once they can be judged. If a contract's own file is the cause, ` +
        "abandon the run first: `helper revise-contract` is refused while it is live.",
    });
  });
});

describe("settledClaimantLines", () => {
  const notGreen = (id: string, name: string): AcceptanceFailure =>
    ({ kind: "acceptance-not-green", contract: id, testcases: [{ file: `tests/${id}.acceptance.test.ts`, name }] });

  it("names who settled the anchor a failing testcase decides, and the repair of each of its files", () => {
    const add = (file: string) => `${file}: helper orchestration add-task --sealed-file '${file}' --description '<the change>' --reason '<why>'`;
    expect(settledClaimantLines(graph(), [notGreen("CT-1", "AS-001: holds")])).toEqual([
      `CT-1: T3 claimed it in completed Wave 2. Abandon this Wave Gate run, then change the file that is wrong: ${add("src/one.ts")}; ${add("src/two.ts")}`,
    ]);
  });

  it("says a claimant that lists no production file has none to change", () => {
    const base = graph();
    const testsOnly = graph({
      tasks: base.tasks.map((entry) => entry.id === "T3" ? task("T3", 2, "completed", ["AS-001", "AS-002"], ["tests/one.test.ts"]) : entry), export_bindings: [],
    });
    expect(settledClaimantLines(testsOnly, [notGreen("CT-1", "AS-001: holds")])).toEqual([
      "CT-1: T3 claimed it in completed Wave 2. Abandon this Wave Gate run, then add a Task for the file that is wrong; this one lists no production file",
    ]);
  });

  it("names nobody when no settled Task claimed the anchor, the contract is unknown, or the failure is of another kind", () => {
    expect(settledClaimantLines(graph({ wave_gate_history: [] }), [notGreen("CT-1", "AS-001: holds")])).toEqual([]);
    expect(settledClaimantLines(graph(), [notGreen("CT-1", "no anchor at all")])).toEqual([]);
    expect(settledClaimantLines(graph(), [notGreen("CT-9", "AS-001: holds")])).toEqual([]);
    expect(settledClaimantLines(graph({ acceptance_contracts: undefined, export_bindings: undefined }), [notGreen("CT-1", "AS-001: holds")])).toEqual([]);
    expect(settledClaimantLines(graph(), [{ kind: "acceptance-testcase-missing", contract: "CT-1", testcases: [{ file: "tests/CT-1.acceptance.test.ts", name: "AS-001: holds" }] }])).toEqual([]);
  });
});
