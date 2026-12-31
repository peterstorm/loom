/** The acceptance trend and window (loom#278): what completed gates observed of a contract, Wave by Wave. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptanceExpectation,
  acceptanceTrend,
  judgeAcceptance,
  renderAcceptanceStanding,
  renderUnjudgedWaves,
  unjudgedWaves,
  unprojectableFacts,
  type AcceptanceReportFacts,
  type GateAcceptanceFacts,
} from "../../src/core/acceptance-contract";
import type { ReportTestcaseOutcome } from "../../src/core/structured-test-report";
import { digest, projectedFacts } from "../fixtures/acceptance-fixtures";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";

const INGRESS = surface("ingress");
const FILE = INGRESS.acceptance;
const INGRESS_CONTRACT = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"], freeze: { state: "awaiting-red" } });

const entryOf = (name: string, anchor: string) => ({ file: FILE, name, anchors: [anchor] as const });

/** One check's report: each named test of `file` with its outcome. */
const report = (outcomes: Readonly<Record<string, ReportTestcaseOutcome>>, file = FILE) => projectedFacts(file, outcomes);
const gate = (wave: number, ...facts: readonly AcceptanceReportFacts[]): GateAcceptanceFacts => ({ wave, facts });
const trend = (...gates: readonly GateAcceptanceFacts[]) => acceptanceTrend(INGRESS_CONTRACT, gates);

const PASSING = { kind: "passing" } as const;
const FAILING = { kind: "failing" } as const;
const regressed = (passedAt: number) => ({ kind: "regressed", passedAt }) as const;
const tested = (name: string, state: ReturnType<typeof regressed> | typeof PASSING | typeof FAILING, file = FILE) => ({ file, name, state });

describe("a contract's acceptance trend", () => {
  it("gives each test's state at each gate, and names one that passed at the gate before and no longer does", () => {
    expect(trend(
      gate(1, report({ a: "failed", b: "failed" })),
      gate(2, report({ a: "passed", b: "passed" })),
      gate(3, report({ a: "failed", b: "passed" })),
      gate(4, report({ a: "failed", b: "skipped" })),
    )).toEqual([
      { wave: 1, tests: [tested("a", FAILING), tested("b", FAILING)] },
      { wave: 2, tests: [tested("a", PASSING), tested("b", PASSING)] },
      { wave: 3, tests: [tested("a", regressed(2)), tested("b", PASSING)] },
      { wave: 4, tests: [tested("a", FAILING), tested("b", regressed(3))] },
    ]);
  });

  it("compares with the last gate that ran the contract's tests, not with one that ran none of them", () => {
    expect(trend(
      gate(2, report({ a: "passed" })),
      gate(3, report({ a: "failed" }, "tests/other.acceptance.test.ts"), unprojectableFacts("project:unit", digest("b"), "not JUnit")),
      gate(4, report({ a: "failed" })),
    )).toEqual([{ wave: 2, tests: [tested("a", PASSING)] }, { wave: 4, tests: [tested("a", regressed(2))] }]);
  });

  it("tells apart tests of one name in two acceptance files", () => {
    const SECOND = "tests/second.acceptance.test.ts";
    const two = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"], freeze: { state: "awaiting-red" },
      acceptance: [{ path: FILE, anchors: ["AS-001"] }, { path: SECOND, anchors: ["AS-002"] }] });
    expect(acceptanceTrend(two, [
      gate(1, report({ a: "passed" }), report({ a: "passed" }, SECOND)),
      gate(2, report({ a: "passed" }), report({ a: "failed" }, SECOND)),
    ])[1]).toEqual({ wave: 2, tests: [tested("a", PASSING), tested("a", regressed(1), SECOND)] });
  });

  it("counts a test two checks report once, passing when either shows it passing", () => {
    for (const reports of [[report({ a: "failed" }), report({ a: "passed" })], [report({ a: "passed" }), report({ a: "failed" })]]) {
      expect(trend(gate(2, ...reports))).toEqual([{ wave: 2, tests: [tested("a", PASSING)] }]);
    }
  });

  it("counts no collection error as a test, and a renamed test as new", () => {
    const broken: AcceptanceReportFacts = {
      kind: "projected", checkId: "project:acceptance", reportDigest: digest("a"), otherFailures: 0,
      testcases: [{ file: FILE, name: FILE, outcome: "failed", failureType: null, collectionError: true }],
    };
    expect(trend(gate(1, broken))).toEqual([]);
    expect(trend(gate(1, report({ old: "passed" })), gate(2, report({ renamed: "failed" })))[1]).toEqual({ wave: 2, tests: [tested("renamed", FAILING)] });
  });

  it("shows as passing exactly the due tests the gate does not refuse as not GREEN", () => {
    const names = ["AS-001: wins", "AS-001: ties", "AS-002: loses"] as const;
    const contracted = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"], freeze: { state: "frozen", wave: 1, paths: frozenPaths(INGRESS, "a"),
      roster: [entryOf(names[0], "AS-001"), entryOf(names[1], "AS-001"), entryOf(names[2], "AS-002")] } });
    // AS-001 is due at Wave 2; AS-002 is still pending there.
    const expectation = acceptanceExpectation([contracted], [task("T1", 1, [INGRESS.types, FILE]), task("T2", 2, ["src/a.ts"], ["AS-001"]), task("T3", 3, ["src/b.ts"], ["AS-002"])], 2);
    const outcome = fc.constantFrom<ReportTestcaseOutcome>("passed", "failed", "skipped");
    fc.assert(fc.property(fc.tuple(outcome, outcome, outcome), (outcomes) => {
      const facts = report(Object.fromEntries(names.map((name, index) => [name, outcomes[index]!])));
      const notPassing = trend(gate(2, facts))[0]!.tests.filter(({ state }) => state.kind !== "passing").map(({ name }) => name);
      const refused = judgeAcceptance(expectation, [facts]).failures.flatMap((each) => each.kind === "acceptance-not-green" ? each.testcases : []);
      expect(refused.map(({ name }) => name)).toEqual(notPassing.filter((name) => name.startsWith("AS-001")));
    }));
  });

  it("holds for any history: a test is regressed exactly when it does not pass and did one standing earlier", () => {
    const outcomes = fc.dictionary(fc.constantFrom("a", "b", "c", "d"), fc.constantFrom<ReportTestcaseOutcome>("passed", "failed", "skipped"), { minKeys: 1 });
    fc.assert(fc.property(fc.array(outcomes, { maxLength: 6 }), (waves) => {
      const standings = trend(...waves.map((wave, index) => gate(index + 1, report(wave))));
      expect(standings.map(({ tests }) => tests.map(({ name }) => name))).toEqual(waves.map((wave) => Object.keys(wave)));
      standings.forEach(({ tests }, index) => tests.forEach(({ name, state }) => {
        expect(state.kind === "passing").toBe(waves[index]![name] === "passed");
        expect(state.kind === "regressed").toBe(waves[index]![name] !== "passed" && waves[index - 1]?.[name] === "passed");
      }));
    }));
  });
});

describe("the Waves that build a contract before any gate judges it", () => {
  const T1 = task("T1", 1, [INGRESS.types, FILE], []);
  const contributing = (id: string, wave: number, anchors: readonly string[]) =>
    ({ ...task(id, wave, [`src/${id}.ts`]), spec_contributions: [...anchors] });
  const wired = task("T9", 7, ["src/main.ts"], ["AS-001"]);

  it("are each Wave that claims or contributes to what it covers before the first due Wave, once and ascending", () => {
    const later = task("T10", 8, ["src/late.ts"], ["AS-002"]);
    const tasks = [T1, contributing("T5", 10, ["AS-002"]), contributing("T4", 4, ["AS-002"]), contributing("T2", 2, ["AS-001"]),
      contributing("T3", 2, ["AS-002"]), contributing("T6", 3, ["FR-009"]), wired, later];
    expect(unjudgedWaves(INGRESS_CONTRACT, { tasks })).toEqual({ waves: [2, 4], judgedFrom: 7 });
  });

  it("are none when its first building Wave is judged, and none while nobody claims what it covers", () => {
    expect(unjudgedWaves(INGRESS_CONTRACT, { tasks: [T1, contributing("T2", 2, ["FR-009"]), wired] })).toBeNull();
    expect(unjudgedWaves(INGRESS_CONTRACT, { tasks: [T1, contributing("T2", 2, ["AS-001"])] })).toBeNull();
  });

  it("hold no contract Task's contribution, which is the tests it writes, for this contract or another", () => {
    const writer = { ...T1, spec_contributions: ["AS-001", "AS-002"] };
    expect(unjudgedWaves(INGRESS_CONTRACT, { tasks: [writer, wired] })).toBeNull();
    const second = contributing("T2", 2, ["AS-001"]);
    expect(unjudgedWaves(INGRESS_CONTRACT, { tasks: [writer, second, wired] })).toEqual({ waves: [2], judgedFrom: 7 });
    expect(unjudgedWaves(INGRESS_CONTRACT, { acceptance_contracts: [INGRESS_CONTRACT, { contractTask: "T2" }], tasks: [writer, second, wired] })).toBeNull();
  });

  it("once frozen, end where every Requirement some test names is due, not where one of them is", () => {
    type Named = readonly [string, ...string[]];
    const entry = (anchors: Named) => ({ file: FILE, name: anchors.join(": "), anchors });
    const frozen = (first: Named, ...rest: readonly Named[]) => contract({
      id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"],
      freeze: { state: "frozen", wave: 1, paths: frozenPaths(INGRESS, "a"), roster: [entry(first), ...rest.map(entry)] },
    });
    const tasks = [T1, task("T2", 2, ["src/a.ts"], ["AS-001"]), task("T3", 5, ["src/b.ts"], ["AS-002"])];
    expect(unjudgedWaves(frozen(["AS-001", "AS-002"]), { tasks })).toEqual({ waves: [2], judgedFrom: 5 });
    expect(unjudgedWaves(frozen(["AS-001", "AS-002"], ["AS-001"]), { tasks })).toBeNull();
    // A test naming a Requirement nobody claims is never required.
    expect(unjudgedWaves(frozen(["AS-001", "AS-002"]), { tasks: tasks.slice(0, 2) })).toBeNull();
  });
});

describe("the operator lines", () => {
  it("say how many pass, and since when the others stopped", () => {
    expect(renderAcceptanceStanding({ wave: 4, tests: [tested("a", PASSING), tested("b", FAILING)] })).toBe("1 of 2 acceptance tests pass at Wave 4");
    expect(renderAcceptanceStanding({ wave: 4, tests: [tested("a", regressed(3)), tested("b", PASSING), tested("c", regressed(3))] }))
      .toBe(`1 of 3 acceptance tests pass at Wave 4; no longer passing: ${FILE} › a (passed at Wave 3); ${FILE} › c (passed at Wave 3)`);
  });

  it("name the Waves nothing judges", () => {
    expect(renderUnjudgedWaves({ waves: [2], judgedFrom: 7 })).toBe("built in Wave 2, but no gate requires an acceptance test to pass before Wave 7");
    expect(renderUnjudgedWaves({ waves: [2, 4], judgedFrom: 7 })).toBe("built in Waves 2, 4, but no gate requires an acceptance test to pass before Wave 7");
  });
});
