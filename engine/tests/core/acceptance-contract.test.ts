import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  acceptanceContractsFromPlan,
  acceptanceExpectation,
  classifyReportTestcase,
  contractDeclarationErrors,
  contractRosterErrors,
  contractClaimants,
  contractRole,
  contractWriter,
  frozenPathDrift,
  frozenPaths,
  isExpectedRedAcceptanceFailure,
  isFailedReportTestcase,
  renderFrozenPathDrift,
  runtimeSeamGaps,
  judgeAcceptance,
  observeAcceptanceFacts,
  parseAcceptanceContracts,
  parseAcceptanceExpectation,
  parseAcceptanceReportFacts,
  pendingAcceptanceFiles,
  redWindowTaskIds,
  renderAcceptanceFailure,
  stampAcceptanceFreezes,
  testcaseAcceptanceFile,
  type AcceptanceContract,
  type AcceptanceExpectation,
  type AcceptanceReportFacts,
  type ContractBindingTask,
  type FailedReportTestcase,
  type FrozenPathObservation,
} from "../../src/core/acceptance-contract";
import { classifyTestcase,
  reportedFailure, type ReportTestcase } from "../../src/core/structured-test-report";
import type { PlanContract } from "../../src/types";
import { ACCEPTANCE_RED_WINDOW } from "../../src/core/verification-policy";
import { digest, seen } from "../fixtures/acceptance-fixtures";

const observations = (entries: readonly (readonly [string, FrozenPathObservation])[]): ReadonlyMap<string, FrozenPathObservation> =>
  new Map(entries);
const REPORT = digest("e");
const ACCEPTANCE = "engine/tests/acceptance/payload.acceptance.test.ts";
const TYPES = "engine/src/core/payload-contract.ts";

const PLAN_CONTRACT: PlanContract = {
  id: "CT-1",
  title: "Payload ingestion",
  declaration: {
    kind: "declared",
    types: { kind: "file", path: TYPES },
    acceptance: [{ path: ACCEPTANCE, anchors: ["AS-003", "AS-004"] }],
    supportedDomain: ACCEPTANCE,
    entryPoint: null,
    runtimeSeams: [],
    statement: "One valid call wins.",
  },
};

// T1 writes the contract in Wave 1; T2 completes AS-003 in Wave 2 and T3
// completes AS-004 in Wave 3; T4 is unrelated work in Wave 4.
const TASKS = [
  { id: "T1", wave: 1, file_list: [TYPES, ACCEPTANCE], spec_anchors: [] },
  { id: "T2", wave: 2, file_list: ["engine/src/core/payload.ts"], spec_anchors: ["AS-003"] },
  { id: "T3", wave: 3, file_list: ["engine/src/core/payload-refusal.ts"], spec_anchors: ["AS-004"] },
  { id: "T4", wave: 4, file_list: ["engine/src/other.ts"], spec_anchors: [] },
] as const;

function contract(freeze: AcceptanceContract["freeze"] = { state: "awaiting-red" }): AcceptanceContract {
  const built = acceptanceContractsFromPlan([PLAN_CONTRACT], TASKS);
  if (!built.ok) throw new Error(built.error.join("; "));
  return { ...built.value[0]!, freeze };
}

const testcase = (
  name: string,
  outcome: ReportTestcase["outcome"],
  failureType: string | null = outcome === "failed" ? "AssertionError" : null,
  classname = "tests/acceptance/payload.acceptance.test.ts",
  failureMessage: string | null = null,
): ReportTestcase => classifyTestcase({
  file: classname,
  classname,
  name,
  skipped: outcome === "skipped",
  failure: outcome === "failed" ? reportedFailure({ type: failureType, message: failureMessage, text: "" }) : null,
});

const RED_REPORT: readonly ReportTestcase[] = [
  testcase("plain", "passed", null, "tests/core/other.test.ts"),
  testcase("payload > AS-003: one valid call wins", "failed"),
  testcase("payload > AS-004: a refused call never supplies bytes", "failed", "Error"),
];

const facts = (expectation: AcceptanceExpectation, cases: readonly ReportTestcase[]): AcceptanceReportFacts =>
  observeAcceptanceFacts(expectation, "verify", REPORT, { ok: true, value: cases });

const FROZEN_PATHS = [{ path: TYPES, sha256: digest("a") }, { path: ACCEPTANCE, sha256: digest("b") }] as const;
const ROSTER = [
  { file: ACCEPTANCE, name: "payload > AS-003: one valid call wins", anchors: ["AS-003"] },
  { file: ACCEPTANCE, name: "payload > AS-004: a refused call never supplies bytes", anchors: ["AS-004"] },
] as const;
const FROZEN: AcceptanceContract["freeze"] = { state: "frozen", wave: 1, paths: FROZEN_PATHS, roster: ROSTER };

/** Stamp against TASKS, none of which lists a support module, so no seam gap can defer. */
const stamp = (
  contracts: readonly AcceptanceContract[],
  expectation: AcceptanceExpectation,
  reported: readonly AcceptanceReportFacts[],
  observed: ReadonlyMap<string, FrozenPathObservation>,
) => stampAcceptanceFreezes(contracts, expectation, reported, observed, TASKS.map((task) => ({ ...task, status: "pending" })));

describe("acceptanceContractsFromPlan — the contract the graph persists", () => {
  it("names the one Task that writes every frozen path as the contract Task", () => {
    const built = contract();
    expect(built).toMatchObject({ schemaVersion: 1, id: "CT-1", contractTask: "T1", statement: "One valid call wins." });
    expect(frozenPaths(built)).toEqual([TYPES, ACCEPTANCE]);
  });

  it("refuses a malformed declaration or a contract no single Task writes", () => {
    const split = acceptanceContractsFromPlan([PLAN_CONTRACT], [
      { id: "T1", wave: 1, file_list: [TYPES], spec_anchors: [] },
      { id: "T2", wave: 1, file_list: [ACCEPTANCE], spec_anchors: [] },
    ]);
    // Population renders the same typed writer problems plan validation does.
    expect(split).toEqual({
      ok: false,
      error: ["CT-1: frozen paths are written by T1 and T2 — one contract task writes the types file and every acceptance file"],
    });
    const unwritten = acceptanceContractsFromPlan([PLAN_CONTRACT], [{ id: "T1", wave: 1, file_list: [TYPES], spec_anchors: [] }]);
    expect(unwritten).toEqual({
      ok: false,
      error: [`CT-1: '${ACCEPTANCE}' is in no task's file_list — decompose must emit the contract task that writes it`],
    });
    const malformed = acceptanceContractsFromPlan(
      [{ id: "CT-2", title: "X", declaration: { kind: "malformed", problems: [{ kind: "missing-statement" }] } }],
      TASKS,
    );
    expect(malformed).toMatchObject({ ok: false });
  });
});

describe("redWindowTaskIds — the Tasks a red acceptance suite would fail", () => {
  it("covers every Task from the contract Wave through the Wave that completes its last anchor", () => {
    expect([...redWindowTaskIds([contract()], TASKS)].sort()).toEqual(["T1", "T2", "T3"]);
    expect(ACCEPTANCE_RED_WINDOW).toBe("acceptance-red-window");
  });
});

const MALFORMED_CONTRACT: PlanContract = {
  id: "CT-0", title: "Slice", declaration: { kind: "malformed", problems: [{ kind: "missing-types" }, { kind: "missing-statement" }] },
};

describe("contractDeclarationErrors — what a plan's contracts get wrong whatever the Tasks", () => {
  const again = (id: string, path: string): PlanContract => ({
    id, title: "Again",
    declaration: {
      kind: "declared", types: { kind: "file", path }, acceptance: [{ path: `tests/${id}.acceptance.test.ts`, anchors: ["AS-005"] }],
      supportedDomain: null, entryPoint: null, runtimeSeams: [], statement: "s",
    },
  });

  it("finds nothing in contracts that freeze different paths", () => {
    expect(contractDeclarationErrors([PLAN_CONTRACT, again("CT-2", "src/other-contract.ts")])).toEqual([]);
  });

  it("names every problem of a malformed contract, and still judges the others", () => {
    expect(contractDeclarationErrors([MALFORMED_CONTRACT, PLAN_CONTRACT, again("CT-2", TYPES)])).toEqual([
      expect.stringMatching(/^CT-0 \("Slice"\): no '\*\*Types file:\*\*' declared/u),
      expect.stringMatching(/^CT-0 \("Slice"\): no '\*\*Statement:\*\*'/u),
      expect.stringContaining(`CT-2 ("Again"): '${TYPES}' is frozen by CT-1 and CT-2`),
    ]);
  });

  it("names the first contract that froze a path, however each spells it", () => {
    expect(contractDeclarationErrors([again("CT-1", TYPES), again("CT-2", `./${TYPES}`), again("CT-3", TYPES)])).toEqual([
      `CT-2 ("Again"): '${TYPES}' is frozen by CT-1 and CT-2 — a frozen path belongs to one contract`,
      `CT-3 ("Again"): '${TYPES}' is frozen by CT-1 and CT-3 — a frozen path belongs to one contract`,
    ]);
  });
});

describe("contractRosterErrors — the Task graph binds every contract", () => {
  const view = (id: string, overrides: Partial<ContractBindingTask> = {}): ContractBindingTask =>
    ({ id, file_list: [], spec_anchors: [], depends_on: [], newTestWaiver: null, ...overrides });
  const bound = [
    view("T1", { file_list: [TYPES, ACCEPTANCE] }),
    view("T2", { spec_anchors: ["AS-003"], depends_on: ["T1"] }),
    view("T3", { spec_anchors: ["AS-004"], depends_on: ["T2"], newTestWaiver: "covered-by-acceptance-contract" }),
  ];

  it("accepts a graph where every claimant waits for the contract Task, directly or transitively", () => {
    expect(contractRosterErrors([PLAN_CONTRACT], bound)).toEqual([]);
  });

  it("names a claimant that does not wait for the contract Task, and a covered Requirement no Task claims", () => {
    const errors = contractRosterErrors([PLAN_CONTRACT], [bound[0]!, view("T2", { spec_anchors: ["AS-003"] })]);
    expect(errors).toEqual([
      expect.stringContaining("T2 claims AS-003, which CT-1 covers, but does not depend on its contract task T1"),
      expect.stringContaining("AS-004 is decided by CT-1's acceptance tests but no task claims it"),
    ]);
  });

  it("leaves a malformed contract to its declaration, and still binds the others", () => {
    expect(contractRosterErrors([MALFORMED_CONTRACT, PLAN_CONTRACT], bound.slice(1))).toEqual([
      expect.stringContaining(`CT-1 ("Payload ingestion"): '${TYPES}' is in no task's file_list`),
      expect.stringContaining(`CT-1 ("Payload ingestion"): '${ACCEPTANCE}' is in no task's file_list`),
      expect.stringContaining("T3 waives new tests as covered-by-acceptance-contract"),
    ]);
  });
});

describe("contractRole — the one rule for a Task's part in a contract", () => {
  const extra = { id: "T5", wave: 2, file_list: ["engine/src/bystander.ts"], spec_anchors: [] } as const;
  const tasks = [...TASKS, extra];

  it.each([
    ["the contract Task", "T1", { kind: "contract-task" }],
    ["a claimant, with the anchors it completes", "T2", { kind: "claimant", anchors: ["AS-003"] }],
    ["a Task inside the red window", "T5", { kind: "red-window" }],
    ["a Task after the red window", "T4", { kind: "none" }],
  ])("names %s", (_name, id, role) => {
    expect(contractRole(contract(), tasks.find((task) => task.id === id)!, tasks)).toEqual(role);
  });

  it("agrees with redWindowTaskIds on who runs inside the window", () => {
    const window = redWindowTaskIds([contract()], tasks);
    for (const task of tasks) {
      expect(contractRole(contract(), task, tasks).kind !== "none").toBe(window.has(task.id));
    }
  });

  it("gives the pending acceptance files to a Task inside the red window only", () => {
    const pendingFor = (id: string) => pendingAcceptanceFiles([contract()], tasks.find((task) => task.id === id)!, tasks);
    expect(tasks.map(({ id }) => [id, pendingFor(id)])).toEqual([["T1", []], ["T2", []], ["T3", []], ["T4", []], ["T5", [ACCEPTANCE]]]);
  });

  it("agrees with contractClaimants on who is a claimant", () => {
    const claimants = new Set(contractClaimants(contract(), tasks).map(({ id }) => id));
    for (const task of tasks) {
      expect(contractRole(contract(), task, tasks).kind === "claimant").toBe(claimants.has(task.id));
    }
  });
});

describe("testcaseAcceptanceFile — attributing a JUnit testcase to a declared acceptance file", () => {
  it.each([
    ["a Vitest path relative to the project root", "tests/acceptance/payload.acceptance.test.ts", ACCEPTANCE],
    ["the exact repository path", ACCEPTANCE, ACCEPTANCE],
    ["a Surefire class name", "com.acme.PayloadAcceptanceTest", "svc/src/test/java/com/acme/PayloadAcceptanceTest.java"],
    ["a nested Surefire class", "com.acme.PayloadAcceptanceTest$Refusals", "svc/src/test/java/com/acme/PayloadAcceptanceTest.java"],
  ])("matches %s", (_name, classname, file) => {
    expect(testcaseAcceptanceFile([file], classname)).toBe(file);
  });

  it("never matches a different file that shares a suffix segment", () => {
    expect(testcaseAcceptanceFile([ACCEPTANCE], "load.acceptance.test.ts")).toBeNull();
    expect(testcaseAcceptanceFile([ACCEPTANCE], "tests/core/other.test.ts")).toBeNull();
  });

  it("prefers an exact path, and leaves a testcase two files suffix-match unattributed", () => {
    expect(testcaseAcceptanceFile(["b/a/x.acceptance.test.ts", "a/x.acceptance.test.ts"], "a/x.acceptance.test.ts"))
      .toBe("a/x.acceptance.test.ts");
    expect(testcaseAcceptanceFile(["engine/a/x.acceptance.test.ts", "svc/a/x.acceptance.test.ts"], "a/x.acceptance.test.ts"))
      .toBeNull();
  });
});

describe("contractWriter — the one Task that writes every frozen path", () => {
  const paths = [TYPES, ACCEPTANCE] as const;
  const task = (id: string, file_list: readonly string[]) => ({ id, file_list });

  it("names the one Task listing every frozen path exactly", () => {
    expect(contractWriter(paths, [task("T1", [TYPES, `./${ACCEPTANCE}`]), task("T2", ["src/other.ts"])]))
      .toEqual({ ok: true, value: "T1" });
  });

  it("refuses a Task that lists only a deeper path ending in the frozen one: the freeze hashes the declared path", () => {
    expect(contractWriter(paths, [task("T1", [TYPES, `repo/${ACCEPTANCE}`])])).toEqual({
      ok: false,
      error: [{ kind: "unwritten", path: ACCEPTANCE }],
    });
  });

  it("refuses a frozen path two Tasks list, and frozen paths split across Tasks", () => {
    expect(contractWriter(paths, [task("T1", [TYPES, ACCEPTANCE]), task("T2", [ACCEPTANCE])])).toEqual({
      ok: false,
      error: [{ kind: "shared", path: ACCEPTANCE, taskIds: ["T1", "T2"] }],
    });
    expect(contractWriter(paths, [task("T1", [TYPES]), task("T2", [ACCEPTANCE])])).toEqual({
      ok: false,
      error: [{ kind: "split", taskIds: ["T1", "T2"] }],
    });
  });
});

describe("acceptanceExpectation — what each Wave Gate owes a contract", () => {
  it("owes nothing before the contract Wave, RED in it, and GREEN by anchor after it", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    expect(red.contracts).toEqual([
      { contract: "CT-1", phase: "red", files: contract().acceptance, dueWave: { "AS-003": 2, "AS-004": 3 } },
    ]);
    // RED carries no roster on the wire either: the parser refuses one.
    const withRoster = { ...red, contracts: [{ ...red.contracts[0], roster: null }] };
    expect(parseAcceptanceExpectation(JSON.parse(JSON.stringify(red)))).toEqual({ ok: true, value: red });
    expect(parseAcceptanceExpectation(withRoster)).toMatchObject({ ok: false, error: expect.stringContaining("contracts[0].roster is not allowed") });
    expect(acceptanceExpectation([contract(FROZEN)], TASKS, 2).contracts).toMatchObject([
      { contract: "CT-1", phase: "green", roster: ROSTER },
    ]);
  });

  it("fails closed when a later Wave finds a contract whose RED was never observed", () => {
    expect(acceptanceExpectation([contract()], TASKS, 2)).toMatchObject({
      contracts: [],
      unobservable: [{ contract: "CT-1" }],
    });
  });
});

describe("judgeAcceptance — RED in the contract Wave", () => {
  const expectation = acceptanceExpectation([contract()], TASKS, 1);

  it("accepts every acceptance testcase failing, and excuses the check's non-zero exit", () => {
    expect(judgeAcceptance(expectation, [facts(expectation, RED_REPORT)])).toEqual({ failures: [], excusedCheckIds: ["verify"] });
  });

  it("refuses an acceptance testcase that already passes", () => {
    const judged = judgeAcceptance(expectation, [facts(expectation, [RED_REPORT[1]!, testcase("payload > AS-004: refuses", "passed")])]);
    expect(judged.failures).toEqual([{ kind: "acceptance-not-red", contract: "CT-1", testcases: [{ file: ACCEPTANCE, name: "payload > AS-004: refuses" }] }]);
  });

  it("refuses a file that never loaded: its synthetic testcase is not a behavioral RED", () => {
    const broken = testcase("tests/acceptance/payload.acceptance.test.ts", "failed", "Error");
    const judged = judgeAcceptance(expectation, [facts(expectation, [broken])]);
    expect(judged.failures).toContainEqual({ kind: "acceptance-file-not-collected", contract: "CT-1", file: ACCEPTANCE });
    expect(judged.excusedCheckIds).toEqual([]);
  });

  it("refuses an unanchored testcase and an anchor no testcase decides", () => {
    const judged = judgeAcceptance(expectation, [facts(expectation, [RED_REPORT[1]!, testcase("payload > refuses garbage", "failed")])]);
    expect(judged.failures).toEqual([
      { kind: "acceptance-testcase-unanchored", contract: "CT-1", file: ACCEPTANCE, name: "payload > refuses garbage", anchors: ["AS-003", "AS-004"] },
      { kind: "acceptance-anchor-untested", contract: "CT-1", file: ACCEPTANCE, anchor: "AS-004" },
    ]);
  });

  it("loom#320: refuses the alert-bridge labels — a non-coverable id, an id with no colon after it, and another file's Requirement", () => {
    const labels = ["payload > SC-010: one valid call wins", "payload > FR-052, SC-010: one valid call wins", "payload > FR-046: one valid call wins"];
    const judged = judgeAcceptance(expectation, [facts(expectation, [...RED_REPORT, ...labels.map((name) => testcase(name, "failed"))])]);
    expect(judged.failures).toEqual(labels.map((name) =>
      ({ kind: "acceptance-testcase-unanchored", contract: "CT-1", file: ACCEPTANCE, name, anchors: ["AS-003", "AS-004"] })));
  });

  it("loom#320: the unanchored diagnostic names the file's declared anchors and the required form", () => {
    const [failure] = judgeAcceptance(expectation, [facts(expectation, [...RED_REPORT, testcase("payload > SC-010: wins", "failed")])]).failures;
    expect(failure && renderAcceptanceFailure(failure)).toBe(
      `CT-1: testcase 'payload > SC-010: wins' in ${ACCEPTANCE} names none of its file's declared anchors (AS-003, AS-004): ` +
      "the name must hold one of them immediately followed by a colon, '<ANCHOR>: …' (e.g. 'AS-003: …')");
  });

  it("loom#320: the per-testcase classifier refuses exactly the testcases the gate refuses as unanchored, with their observed outcome", () => {
    const report = [...RED_REPORT, testcase("payload > FR-052, SC-010: wins", "failed"), testcase("payload > NFR-024: fast", "passed")];
    const gate = judgeAcceptance(expectation, [facts(expectation, report)]).failures
      .filter((failure) => failure.kind === "acceptance-testcase-unanchored")
      .map(({ kind: _kind, ...unanchored }) => unanchored);
    const classified = report.map((reported) => classifyReportTestcase(expectation, reported));
    expect(classified.flatMap((judged) => judged.kind === "unanchored" ? [judged] : [])).toEqual(
      gate.map((unanchored, index) => ({ kind: "unanchored", outcome: index === 0 ? "failed" : "passed", ...unanchored })));
    expect(gate).toHaveLength(2);
  });

  it("never excuses a failure outside the acceptance files", () => {
    const judged = judgeAcceptance(expectation, [facts(expectation, [...RED_REPORT, testcase("breaks", "failed", "AssertionError", "tests/core/other.test.ts")])]);
    expect(judged).toEqual({ failures: [], excusedCheckIds: [] });
  });

  it("loom#280: a class-level setup error in another class is one other failure, never a misattributed acceptance diagnostic", () => {
    const classLevel = testcase(
      "",
      "failed",
      "org.testcontainers.containers.ContainerLaunchException",
      "dk.acme.infra.ReaderIT",
      "Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
    );
    const fact = facts(expectation, [...RED_REPORT, classLevel]);
    expect(fact).toMatchObject({ kind: "projected", otherFailures: 1 });
    // The contract is judged on its own testcases; the suite's exit is not excused.
    expect(judgeAcceptance(expectation, [fact])).toEqual({ failures: [], excusedCheckIds: [] });
  });

  it("loom#280: a class-level setup error in the acceptance class is a collection error: the file ran no test", () => {
    const classLevel = testcase("", "failed", "java.lang.IllegalStateException", undefined, "Failed to load ApplicationContext");
    const fact = facts(expectation, [classLevel]);
    expect(fact).toMatchObject({ kind: "projected", testcases: [{ file: ACCEPTANCE, name: "", outcome: "failed", collectionError: true }] });
    expect(judgeAcceptance(expectation, [fact]).failures).toContainEqual({ kind: "acceptance-file-not-collected", contract: "CT-1", file: ACCEPTANCE });
    expect(parseAcceptanceReportFacts(JSON.parse(JSON.stringify(fact)))).toEqual({ ok: true, value: fact });
  });

  it("loom#264: a file-level entry with no failure (a zero-test class) is not observed: it is neither a test nor a collection error", () => {
    const zeroTests = testcase("tests/acceptance/payload.acceptance.test.ts", "passed");
    const fact = facts(expectation, [...RED_REPORT, zeroTests]);
    expect(fact).toEqual(facts(expectation, RED_REPORT));
    expect(judgeAcceptance(expectation, [fact])).toEqual({ failures: [], excusedCheckIds: ["verify"] });
  });

  it("refuses a report the engine could not project, naming why", () => {
    const unprojectable = observeAcceptanceFacts(expectation, "verify", REPORT, {
      ok: false,
      error: { kind: "invalid-structured-test-report", reason: "unrecognized-format", message: "Vitest JSON" },
    });
    expect(judgeAcceptance(expectation, [unprojectable]).failures).toEqual([
      { kind: "acceptance-not-observed", contract: "CT-1", reasons: ["verify: Vitest JSON"] },
    ]);
  });
});

describe("judgeAcceptance — GREEN by anchor after the contract Wave", () => {
  it("excuses a testcase whose anchor completes in a later Wave, and requires the due one to pass", () => {
    const expectation = acceptanceExpectation([contract(FROZEN)], TASKS, 2);
    const wave2 = [testcase(ROSTER[0].name, "passed"), testcase(ROSTER[1].name, "failed")];
    expect(judgeAcceptance(expectation, [facts(expectation, wave2)])).toEqual({ failures: [], excusedCheckIds: ["verify"] });
    const regressed = [testcase(ROSTER[0].name, "failed"), testcase(ROSTER[1].name, "failed")];
    expect(judgeAcceptance(expectation, [facts(expectation, regressed)])).toEqual({
      failures: [{ kind: "acceptance-not-green", contract: "CT-1", testcases: [{ file: ACCEPTANCE, name: ROSTER[0].name }] }],
      excusedCheckIds: [],
    });
  });

  it("refuses a frozen testcase the report no longer runs", () => {
    const expectation = acceptanceExpectation([contract(FROZEN)], TASKS, 4);
    const judged = judgeAcceptance(expectation, [facts(expectation, [testcase(ROSTER[0].name, "passed")])]);
    expect(judged.failures).toEqual([
      { kind: "acceptance-not-green", contract: "CT-1", testcases: [{ file: ACCEPTANCE, name: ROSTER[1].name }] },
    ]);
  });

  it("property: a gate never excuses a check whose failures leave the acceptance files", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.array(fc.record({ outcome: fc.constantFrom("passed", "failed", "skipped") as fc.Arbitrary<ReportTestcase["outcome"]>, anchor: fc.constantFrom("AS-003", "AS-004") }), { maxLength: 6 }),
      (wave, cases) => {
        const expectation = acceptanceExpectation([contract(wave === 1 ? { state: "awaiting-red" } : FROZEN)], TASKS, wave);
        const report = [
          ...cases.map(({ outcome, anchor }, index) => testcase(`p > ${anchor}: case ${index}`, outcome)),
          testcase("outside", "failed", "AssertionError", "tests/core/other.test.ts"),
        ];
        return judgeAcceptance(expectation, [facts(expectation, report)]).excusedCheckIds.length === 0;
      },
    ));
  });
});

describe("isExpectedRedAcceptanceFailure — the one expected-RED rule the gate and I7 share", () => {
  const observed = (name: string, outcome: ReportTestcase["outcome"], collectionError = false) =>
    ({ file: ACCEPTANCE, name, outcome, collectionError });

  it("holds for a collected failure in the RED Wave, and for a pending one after it, never for a due one", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    expect(isExpectedRedAcceptanceFailure(red, observed(ROSTER[0].name, "failed"))).toBe(true);
    const wave2 = acceptanceExpectation([contract(FROZEN)], TASKS, 2);
    expect(isExpectedRedAcceptanceFailure(wave2, observed(ROSTER[1].name, "failed"))).toBe(true);
    expect(isExpectedRedAcceptanceFailure(wave2, observed(ROSTER[0].name, "failed"))).toBe(false);
  });

  it("fails closed for a collection error, a passing or unanchored testcase, a foreign file and an unobservable contract", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    expect(isExpectedRedAcceptanceFailure(red, observed(ACCEPTANCE, "failed", true))).toBe(false);
    expect(isExpectedRedAcceptanceFailure(red, observed(ROSTER[0].name, "passed"))).toBe(false);
    expect(isExpectedRedAcceptanceFailure(red, { ...observed(ROSTER[0].name, "failed"), file: "tests/core/other.test.ts" })).toBe(false);
    const wave2 = acceptanceExpectation([contract(FROZEN)], TASKS, 2);
    expect(isExpectedRedAcceptanceFailure(wave2, observed("payload > unanchored", "failed"))).toBe(false);
    const unobservable = acceptanceExpectation([contract()], TASKS, 2);
    expect(isExpectedRedAcceptanceFailure(unobservable, observed(ROSTER[1].name, "failed"))).toBe(false);
  });

  it("property: the gate excuses a check exactly when its report fails only testcases the classifier calls expected RED", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      fc.array(fc.record({
        name: fc.constantFrom(ROSTER[0].name, ROSTER[1].name, "payload > unanchored", "tests/acceptance/payload.acceptance.test.ts"),
        outcome: fc.constantFrom("passed", "failed", "skipped") as fc.Arbitrary<ReportTestcase["outcome"]>,
        outside: fc.boolean(),
      }), { maxLength: 6 }),
      (wave, frozen, cases) => {
        const expectation = acceptanceExpectation([contract(frozen ? FROZEN : { state: "awaiting-red" })], TASKS, wave);
        const report = cases.map(({ name, outcome, outside }) =>
          testcase(name, outcome, undefined, outside ? "tests/core/other.test.ts" : undefined));
        const failing = report.filter(({ outcome }) => outcome === "failed");
        const ruleHolds = failing.length > 0 &&
          failing.every((failed) => classifyReportTestcase(expectation, failed).kind === "expected-red");
        expect(judgeAcceptance(expectation, [facts(expectation, report)]).excusedCheckIds).toEqual(ruleHolds ? ["verify"] : []);
      },
    ));
  });

  it("an unanchored failure outranks expected RED: the contract Wave's exit is not excused for it", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    const judged = judgeAcceptance(red, [facts(red, [...RED_REPORT, testcase("payload > refuses garbage", "failed")])]);
    expect(judged.excusedCheckIds).toEqual([]);
    expect(judged.failures.map(({ kind }) => kind)).toEqual(["acceptance-testcase-unanchored"]);
  });
});

describe("classifyReportTestcase — the one per-testcase classification the gate and I7 share", () => {
  const failed = (name: string, classname?: string): FailedReportTestcase => {
    const report = testcase(name, "failed", undefined, classname);
    if (!isFailedReportTestcase(report)) throw new Error("fixture is not failed");
    return report;
  };

  it("names an attributed failure by its declared acceptance path, whether excused or blocking", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    expect(classifyReportTestcase(red, failed(ROSTER[0].name)))
      .toEqual({
        kind: "expected-red", contract: "CT-1", phase: "red", file: ACCEPTANCE, name: ROSTER[0].name,
        failure: { type: "AssertionError", message: null, sign: "assertion" },
      });
    const wave2 = acceptanceExpectation([contract(FROZEN)], TASKS, 2);
    const due = failed(ROSTER[0].name);
    expect(classifyReportTestcase(wave2, due)).toEqual({ kind: "blocking", file: ACCEPTANCE, failed: due });
    const uncollected = failed("tests/acceptance/payload.acceptance.test.ts");
    expect(classifyReportTestcase(red, uncollected)).toEqual({ kind: "blocking", file: ACCEPTANCE, failed: uncollected });
  });

  it("names an unattributed failure by its reported classname, and it always blocks", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    for (const report of [failed("plain", "tests/core/other.test.ts"), failed("tests/core/other.test.ts", "tests/core/other.test.ts"), failed("", "com.acme.ReaderIT")]) {
      expect(classifyReportTestcase(red, report)).toEqual({ kind: "blocking", file: report.classname, failed: report });
    }
  });

  it("refuses an unanchored testcase whatever its outcome while the gate records the roster, and never a collection error", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    for (const outcome of ["passed", "failed", "skipped"] as const) {
      expect(classifyReportTestcase(red, testcase("payload > SC-010: wins", outcome))).toEqual({
        kind: "unanchored", outcome, contract: "CT-1", file: ACCEPTANCE, name: "payload > SC-010: wins", anchors: ["AS-003", "AS-004"],
      });
    }
    expect(classifyReportTestcase(red, failed("tests/acceptance/payload.acceptance.test.ts")).kind).toBe("blocking");
    // A frozen roster is the authority after its own gate: the name is no longer judged.
    expect(classifyReportTestcase(acceptanceExpectation([contract(FROZEN)], TASKS, 2), testcase("payload > SC-010: wins", "passed")))
      .toEqual({ kind: "clear" });
  });

  it("is clear for anything that did not fail and is not refused", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    expect(classifyReportTestcase(acceptanceExpectation([contract(FROZEN)], TASKS, 2), testcase(ROSTER[0].name, "passed"))).toEqual({ kind: "clear" });
    expect(classifyReportTestcase(red, testcase("plain", "skipped", null, "tests/core/other.test.ts"))).toEqual({ kind: "clear" });
  });

  it("loom#250: refuses a testcase that did not fail in its contract's RED Wave, as the gate does", () => {
    const red = acceptanceExpectation([contract()], TASKS, 1);
    for (const outcome of ["passed", "skipped"] as const) {
      expect(classifyReportTestcase(red, testcase(ROSTER[0].name, outcome)))
        .toEqual({ kind: "not-red", contract: "CT-1", file: ACCEPTANCE, name: ROSTER[0].name, outcome });
    }
  });

  it("narrows only failed testcases", () => {
    expect(isFailedReportTestcase(testcase(ROSTER[0].name, "passed"))).toBe(false);
    expect(isFailedReportTestcase(testcase(ROSTER[0].name, "skipped"))).toBe(false);
  });

  it("property: it agrees with the gate's facts, its unanchored refusal and its excuse for a check running that testcase alone", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      fc.constantFrom(ROSTER[0].name, ROSTER[1].name, "payload > unanchored", "tests/acceptance/payload.acceptance.test.ts"),
      fc.constantFrom("passed", "failed", "skipped") as fc.Arbitrary<ReportTestcase["outcome"]>,
      fc.boolean(),
      (wave, frozen, name, outcome, outside) => {
        const expectation = acceptanceExpectation([contract(frozen ? FROZEN : { state: "awaiting-red" })], TASKS, wave);
        const report = testcase(name, outcome, undefined, outside ? "tests/core/other.test.ts" : undefined);
        const fact = facts(expectation, [report]);
        const judged = judgeAcceptance(expectation, [fact]);
        const observed = fact.kind === "projected" ? fact.testcases[0] : undefined;
        const classified = classifyReportTestcase(expectation, report);
        if (classified.kind !== "clear") expect(classified.file).toBe(observed?.file ?? report.classname);
        expect(classified.kind === "unanchored")
          .toBe(judged.failures.some(({ kind }) => kind === "acceptance-testcase-unanchored"));
        expect(classified.kind === "expected-red").toBe(judged.excusedCheckIds.length > 0);
        const refusedNotRed = judged.failures.some(({ kind }) => kind === "acceptance-not-red");
        expect(classified.kind === "not-red").toBe(refusedNotRed && classified.kind !== "unanchored");
        expect(classified.kind === "clear").toBe(outcome !== "failed" && classified.kind !== "unanchored" && !refusedNotRed);
      },
    ));
  });
});

describe("Bun-shaped testcases — the gate attributes by file, never by the describe chain", () => {
  // Bun writes the describe chain (empty at top level) as classname and the
  // test file as `file`; reading classname would attribute nothing.
  const bun = (name: string, classname: string, file = "tests/acceptance/payload.acceptance.test.ts"): ReportTestcase =>
    classifyTestcase({ file, classname, name, skipped: false, failure: reportedFailure({ type: "AssertionError", message: null, text: "" }) });
  it("observes, judges and classifies a describe-titled and a top-level testcase by their file", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const cases = [bun(ROSTER[0].name, "payload"), bun(ROSTER[1].name, "")];
    const fact = facts(expectation, cases);
    expect(fact.kind === "projected" ? fact.testcases.map(({ file }) => file) : []).toEqual([ACCEPTANCE, ACCEPTANCE]);
    expect(judgeAcceptance(expectation, [fact])).toEqual({ failures: [], excusedCheckIds: ["verify"] });
    expect(classifyReportTestcase(expectation, cases[1]!))
      .toMatchObject({ kind: "expected-red", file: ACCEPTANCE, name: ROSTER[1].name });
  });

  it("renders an unattributed Bun testcase by its reported file, not its describe title", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const unattributed = bun("breaks", "other", "tests/core/other.test.ts");
    expect(classifyReportTestcase(expectation, unattributed))
      .toEqual({ kind: "blocking", file: "tests/core/other.test.ts", failed: unattributed });
  });
});

describe("stampAcceptanceFreezes — the Acceptance Freeze", () => {
  const digests = observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"))]]);

  it("freezes the observed-red bytes and roster at the contract Wave's accepted gate, idempotently", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const stamped = stamp([contract()], expectation, [facts(expectation, RED_REPORT)], digests);
    expect(stamped).toEqual({ ok: true, value: [contract(FROZEN)] });
    const again = stamp([contract(FROZEN)], expectation, [facts(expectation, RED_REPORT)], digests);
    expect(again).toEqual({ ok: true, value: [contract(FROZEN)] });
  });

  it("refuses the freeze while an acceptance file does not reference a declared runtime seam (ADR-0088)", () => {
    const seamed = (): AcceptanceContract => ({ ...contract(), runtimeSeams: [{ symbol: "encodeNodeCheckpoint", source: "@fuguejs/host" }] });
    const expectation = acceptanceExpectation([seamed()], TASKS, 1);
    const bypassing = observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"), "const out = dag.run(input);")]]);
    expect(stamp([seamed()], expectation, [facts(expectation, RED_REPORT)], bypassing)).toEqual({
      ok: false,
      error: `CT-1: acceptance tests must run through the production path; '${ACCEPTANCE}' does not reference runtime seam ` +
        "encodeNodeCheckpoint (@fuguejs/host)",
    });
    const through = observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"), "restore(encodeNodeCheckpoint(output))")]]);
    const stamped = stamp([seamed()], expectation, [facts(expectation, RED_REPORT)], through);
    expect(stamped.ok && stamped.value[0]?.freeze.state).toBe("frozen");
  });

  it("counts only a whole-identifier reference as reaching a seam", () => {
    const seams = { acceptance: contract().acceptance, runtimeSeams: [{ symbol: "encode", source: null }] as const };
    const gaps = (text: string) => runtimeSeamGaps(seams, observations([[ACCEPTANCE, seen(digest("b"), text)]])).length;
    expect(gaps("encodeNodeCheckpoint(x)")).toBe(1);
    expect(gaps("x.encode(y)")).toBe(0);
    expect(gaps("import { encode } from 'host'")).toBe(0);
    expect(runtimeSeamGaps({ acceptance: contract().acceptance }, observations([[ACCEPTANCE, seen(digest("b"), "")]]))).toEqual([]);
  });

  it("refuses to restamp a frozen contract with different bytes", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const changed = observations([[TYPES, seen(digest("c"))], [ACCEPTANCE, seen(digest("b"))]]);
    expect(stamp([contract(FROZEN)], expectation, [facts(expectation, RED_REPORT)], changed)).toMatchObject({ ok: false });
  });

  it("names each frozen path it could not read, and why, instead of stamping", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const unreadable = observations([[TYPES, { kind: "unreadable", reason: "ELOOP: refusing to follow a link" }]]);
    expect(stamp([contract()], expectation, [facts(expectation, RED_REPORT)], unreadable)).toEqual({
      ok: false,
      error: `CT-1: frozen paths could not be read to stamp the freeze: '${TYPES}' (ELOOP: refusing to follow a link), ` +
        `'${ACCEPTANCE}' (not observed)`,
    });
  });

  it("re-records the roster green at the first gate after a Contract Revision", () => {
    const revised = contract({ state: "revised", paths: FROZEN_PATHS });
    const expectation = acceptanceExpectation([revised], TASKS, 3);
    const green = [testcase(ROSTER[0].name, "passed"), testcase(ROSTER[1].name, "passed")];
    expect(stamp([revised], expectation, [facts(expectation, green)], digests)).toEqual({
      ok: true,
      value: [contract({ state: "frozen", wave: 3, paths: FROZEN_PATHS, roster: ROSTER })],
    });
  });

  it("refuses to re-record a revised contract green while its acceptance file bypasses a runtime seam (ADR-0109)", () => {
    const revised: AcceptanceContract = {
      ...contract({ state: "revised", paths: FROZEN_PATHS }),
      runtimeSeams: [{ symbol: "encodeNodeCheckpoint", source: null }],
    };
    const expectation = acceptanceExpectation([revised], TASKS, 3);
    const green = [testcase(ROSTER[0].name, "passed"), testcase(ROSTER[1].name, "passed")];
    const bypassing = observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"), "const out = dag.run(input);")]]);
    expect(stamp([revised], expectation, [facts(expectation, green)], bypassing)).toEqual({
      ok: false,
      error: `CT-1: acceptance tests must run through the production path; '${ACCEPTANCE}' does not reference runtime seam ` +
        "encodeNodeCheckpoint",
    });
    const through = observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"), "restore(encodeNodeCheckpoint(output))")]]);
    const stamped = stamp([revised], expectation, [facts(expectation, green)], through);
    expect(stamped.ok && stamped.value[0]?.freeze.state).toBe("frozen");
  });

  it("re-records a revised contract green when a support module its acceptance file imports names the seam (ADR-0109)", () => {
    const SUPPORT = "engine/tests/acceptance/support/world.ts";
    const revised: AcceptanceContract = {
      ...contract({ state: "revised", paths: FROZEN_PATHS }),
      runtimeSeams: [{ symbol: "encodeNodeCheckpoint", source: null }],
    };
    const expectation = acceptanceExpectation([revised], TASKS, 3);
    const green = [testcase(ROSTER[0].name, "passed"), testcase(ROSTER[1].name, "passed")];
    const world = (text: string) => observations([
      [TYPES, seen(digest("a"))],
      [ACCEPTANCE, seen(digest("b"), 'import { runWorld } from "./support/world.js";\nrunWorld();')],
      [SUPPORT, seen(digest("f"), text)],
    ]);
    const stamped = stamp([revised], expectation, [facts(expectation, green)], world("restore(encodeNodeCheckpoint(output))"));
    expect(stamped.ok && stamped.value[0]?.freeze.state).toBe("frozen");
    expect(stamp([revised], expectation, [facts(expectation, green)], world("// encodeNodeCheckpoint\nrestore(output)"))).toEqual({
      ok: false,
      error: `CT-1: acceptance tests must run through the production path; '${ACCEPTANCE}' and its support modules ('${SUPPORT}') ` +
        "do not reference runtime seam encodeNodeCheckpoint",
    });
  });
});

describe("frozenPathDrift — bytes that changed outside any Task", () => {
  it("names every frozen path whose bytes differ, cannot be read, or were not observed", () => {
    expect(frozenPathDrift([contract(FROZEN)], observations([[TYPES, seen(digest("a"))], [ACCEPTANCE, seen(digest("b"))]]))).toEqual([]);
    const unreadable: FrozenPathObservation = { kind: "unreadable", reason: "ENOENT: no such file" };
    const drift = frozenPathDrift([contract(FROZEN)], observations([[TYPES, seen(digest("f"))], [ACCEPTANCE, unreadable]]));
    expect(drift).toEqual([
      { contract: "CT-1", path: TYPES, expected: digest("a"), actual: seen(digest("f")) },
      { contract: "CT-1", path: ACCEPTANCE, expected: digest("b"), actual: unreadable },
    ]);
    expect(renderFrozenPathDrift(drift)).toContain(`CT-1 '${ACCEPTANCE}' is missing or unreadable (ENOENT: no such file)`);
    expect(renderFrozenPathDrift(frozenPathDrift([contract(FROZEN)], observations([[TYPES, seen(digest("a"))]]))))
      .toContain(`CT-1 '${ACCEPTANCE}' was not observed`);
    expect(frozenPathDrift([contract()], new Map())).toEqual([]);
  });
});

describe("wire parsers — contracts and report facts round-trip exactly", () => {
  it("round-trips every freeze state and refuses surplus or contradictory fields", () => {
    for (const freeze of [{ state: "awaiting-red" } as const, FROZEN]) {
      const value = [contract(freeze)];
      expect(parseAcceptanceContracts(JSON.parse(JSON.stringify(value)))).toEqual({ ok: true, value });
    }
    // A revised freeze is only ever the product of a recorded revision.
    const revised: AcceptanceContract = {
      ...contract({ state: "revised", paths: FROZEN_PATHS }),
      revisions: [{ revision: 1, reason: "AS-003 was wrong", previous: FROZEN_PATHS, paths: FROZEN_PATHS, revalidatedTaskIds: [] }],
    };
    expect(parseAcceptanceContracts(JSON.parse(JSON.stringify([revised])))).toEqual({ ok: true, value: [revised] });
    expect(parseAcceptanceContracts([{ ...contract(), surplus: true }])).toMatchObject({ ok: false });
    expect(parseAcceptanceContracts([contract(), contract()])).toMatchObject({ ok: false });
    expect(parseAcceptanceContracts([{ ...contract(), freeze: { state: "frozen", wave: 1, paths: [], roster: ROSTER } }])).toMatchObject({ ok: false });
  });

  it.each(["id", "title", "statement", "contractTask"])("refuses a contract whose %s is no text, by the name of the field", (field) => {
    for (const value of [7, null, ""]) {
      expect(parseAcceptanceContracts([{ ...contract(), [field]: value }]), JSON.stringify(value))
        .toEqual({ ok: false, error: expect.stringContaining(`[0].${field} `) });
    }
  });

  it.each<readonly [string, Readonly<Record<string, unknown>>, string]>([
    ["a version it does not know", { schemaVersion: 2 }, "schemaVersion must be 1"],
    ["types of no known kind", { types: { kind: "folder", path: TYPES } }, "types.kind must be file or none"],
    ["a types file with no path", { types: { kind: "file", path: "" } }, "types.path "],
    ["no acceptance file", { acceptance: [] }, "acceptance "],
    ["a domain that is no acceptance file", { supportedDomain: TYPES }, "supportedDomain must be null or one of the acceptance files"],
    ["a freeze of no known state", { freeze: { state: "thawed" } }, "freeze"],
    ["revisions that are no list", { revisions: null }, "revisions"],
  ])("refuses a contract with %s, by the name of the field", (_case, fields, named) => {
    expect(parseAcceptanceContracts([{ ...contract(), ...fields }]))
      .toEqual({ ok: false, error: expect.stringContaining(`[0].${named}`) });
  });

  it("refuses an anchor named twice in an acceptance file or a roster entry, as the plan grammar does", () => {
    const twiceInFile = { ...contract(), acceptance: [{ path: ACCEPTANCE, anchors: ["AS-003", "AS-003", "AS-004"] }] };
    expect(parseAcceptanceContracts([twiceInFile])).toMatchObject({
      ok: false,
      error: expect.stringContaining("anchors names an anchor more than once"),
    });
    const twiceInRoster = contract({ ...FROZEN, roster: [{ ...ROSTER[0], anchors: ["AS-003", "AS-003"] }, ROSTER[1]] });
    expect(parseAcceptanceContracts([twiceInRoster])).toMatchObject({
      ok: false,
      error: expect.stringContaining("anchors names an anchor more than once"),
    });
  });

  it("round-trips projected and unprojectable facts", () => {
    const expectation = acceptanceExpectation([contract()], TASKS, 1);
    const projected = facts(expectation, RED_REPORT);
    expect(projected).toMatchObject({ kind: "projected", otherFailures: 0 });
    expect(parseAcceptanceReportFacts(JSON.parse(JSON.stringify(projected)))).toEqual({ ok: true, value: projected });
    expect(parseAcceptanceReportFacts({ ...projected, otherFailures: -1 })).toMatchObject({ ok: false });
    if (projected.kind !== "projected") throw new Error("fixture facts must project");
    const passedWithFailure = {
      ...projected,
      testcases: [{ ...projected.testcases[0]!, outcome: "passed", failureType: "AssertionError" }],
    };
    expect(parseAcceptanceReportFacts(passedWithFailure)).toMatchObject({
      ok: false,
      error: expect.stringContaining("failureType is recorded only for a failed testcase"),
    });
    // An empty name is a file-level entry: recorded only as a collection error.
    const unnamedTest = { ...projected, testcases: [{ ...projected.testcases[0]!, name: "", collectionError: false }] };
    expect(parseAcceptanceReportFacts(unnamedTest)).toMatchObject({ ok: false });
  });
});
