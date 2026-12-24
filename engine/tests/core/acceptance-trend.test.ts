/** The acceptance trend and window (loom#278): what completed gates observed of a contract, Wave by Wave. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptanceTrend,
  acceptanceWindow,
  renderAcceptanceStanding,
  renderAcceptanceWindow,
  unprojectableFacts,
  type AcceptanceReportFacts,
  type GateAcceptanceFacts,
} from "../../src/core/acceptance-contract";
import type { ReportTestcaseOutcome } from "../../src/core/structured-test-report";
import { digest, projectedFacts } from "../fixtures/acceptance-fixtures";
import { contract, surface, task } from "../fixtures/contract-status-fixtures";

const INGRESS = surface("ingress");
const FILE = INGRESS.acceptance;
const INGRESS_CONTRACT = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001", "AS-002"], freeze: { state: "awaiting-red" } });

/** One check's report: each named test of `file` with its outcome. */
const report = (outcomes: Readonly<Record<string, ReportTestcaseOutcome>>, file = FILE) => projectedFacts(file, outcomes);
const gate = (wave: number, ...facts: readonly AcceptanceReportFacts[]): GateAcceptanceFacts => ({ wave, facts });
const trend = (...gates: readonly GateAcceptanceFacts[]) => acceptanceTrend(INGRESS_CONTRACT, gates);

describe("a contract's acceptance trend", () => {
  it("counts the tests that pass at each gate, and names each one that passed at the gate before and no longer does", () => {
    expect(trend(
      gate(1, report({ a: "failed", b: "failed" })),
      gate(2, report({ a: "passed", b: "passed" })),
      gate(3, report({ a: "failed", b: "passed" })),
      gate(4, report({ a: "failed", b: "skipped" })),
    )).toEqual([
      { wave: 1, passing: 0, total: 2, regression: null },
      { wave: 2, passing: 2, total: 2, regression: null },
      { wave: 3, passing: 1, total: 2, regression: { passedAt: 2, testcases: [{ file: FILE, name: "a" }] } },
      { wave: 4, passing: 0, total: 2, regression: { passedAt: 3, testcases: [{ file: FILE, name: "b" }] } },
    ]);
  });

  it("compares with the last gate that ran the contract's tests, not with one that ran none of them", () => {
    const standings = trend(
      gate(2, report({ a: "passed" })),
      gate(3, report({ a: "failed" }, "tests/other.acceptance.test.ts"), unprojectableFacts("project:unit", digest("b"), "not JUnit")),
      gate(4, report({ a: "failed" })),
    );
    expect(standings.map(({ wave }) => wave)).toEqual([2, 4]);
    expect(standings[1]!.regression).toEqual({ passedAt: 2, testcases: [{ file: FILE, name: "a" }] });
  });

  it("counts a test two checks report once, passing when either shows it passing", () => {
    expect(trend(gate(2, report({ a: "failed" }), report({ a: "passed" })))).toEqual([{ wave: 2, passing: 1, total: 1, regression: null }]);
    expect(trend(gate(2, report({ a: "passed" }), report({ a: "failed" })))).toEqual([{ wave: 2, passing: 1, total: 1, regression: null }]);
  });

  it("counts no collection error as a test, and no test that a Contract Revision added or renamed as a regression", () => {
    const broken: AcceptanceReportFacts = {
      kind: "projected", checkId: "project:acceptance", reportDigest: digest("a"), otherFailures: 0,
      testcases: [{ file: FILE, name: FILE, outcome: "failed", failureType: null, collectionError: true }],
    };
    expect(trend(gate(1, broken))).toEqual([]);
    expect(trend(gate(1, report({ old: "passed" })), gate(2, report({ renamed: "failed" })))[1]!.regression).toBeNull();
  });

  it("holds for any history: a regression is a failing test that passed one standing earlier, and nothing else is", () => {
    const outcomes = fc.dictionary(fc.constantFrom("a", "b", "c", "d"), fc.constantFrom<ReportTestcaseOutcome>("passed", "failed", "skipped"), { minKeys: 1 });
    fc.assert(fc.property(fc.array(outcomes, { maxLength: 6 }), (waves) => {
      const standings = trend(...waves.map((wave, index) => gate(index + 1, report(wave))));
      expect(standings).toHaveLength(waves.length);
      standings.forEach(({ passing, total, regression }, index) => {
        expect(passing).toBeLessThanOrEqual(total);
        const named = new Set((regression?.testcases ?? []).map(({ name }) => name));
        expect(named.size).toBeLessThanOrEqual(total - passing);
        for (const [name, outcome] of Object.entries(waves[index]!)) {
          expect(named.has(name)).toBe(outcome !== "passed" && waves[index - 1]?.[name] === "passed");
        }
      });
    }));
  });
});

describe("a contract's window", () => {
  const T1 = task("T1", 1, [INGRESS.types, FILE], []);
  const contributing = (id: string, wave: number, anchors: readonly string[]) =>
    ({ ...task(id, wave, [`src/${id}.ts`]), spec_contributions: [...anchors] });

  it("runs from the first Wave that claims or contributes to what it covers to the first Wave whose gate judges a test", () => {
    const wired = task("T9", 7, ["src/main.ts"], ["AS-001"]);
    const later = task("T10", 8, ["src/late.ts"], ["AS-002"]);
    expect(acceptanceWindow(INGRESS_CONTRACT, [T1, contributing("T2", 2, ["AS-001"]), wired, later])).toEqual({ builtFrom: 2, judgedFrom: 7 });
    expect(acceptanceWindow(INGRESS_CONTRACT, [T1, contributing("T2", 2, ["FR-009"]), wired])).toEqual({ builtFrom: 7, judgedFrom: 7 });
  });

  it("never counts the contract Task as building toward it, and is null while nobody claims what it covers", () => {
    const writer = { ...T1, spec_contributions: ["AS-001", "AS-002"] };
    expect(acceptanceWindow(INGRESS_CONTRACT, [writer, task("T2", 3, ["src/a.ts"], ["AS-001"])])).toEqual({ builtFrom: 3, judgedFrom: 3 });
    expect(acceptanceWindow(INGRESS_CONTRACT, [writer, contributing("T2", 2, ["AS-001"])])).toBeNull();
  });
});

describe("the operator lines", () => {
  it("say how many pass, and since when the others stopped", () => {
    expect(renderAcceptanceStanding({ wave: 4, passing: 5, total: 7, regression: null })).toBe("5 of 7 acceptance tests pass at Wave 4");
    expect(renderAcceptanceStanding({ wave: 4, passing: 5, total: 7, regression: { passedAt: 3, testcases: [{ file: FILE, name: "a" }, { file: FILE, name: "b" }] } }))
      .toBe(`5 of 7 acceptance tests pass at Wave 4; passed at Wave 3 and no longer do: ${FILE} › a; ${FILE} › b`);
  });

  it("say where a contract is built unjudged, and nothing when its first building Wave is judged", () => {
    expect(renderAcceptanceWindow({ builtFrom: 2, judgedFrom: 7 })).toBe("built from Wave 2, but no gate requires an acceptance test to pass before Wave 7");
    expect(renderAcceptanceWindow({ builtFrom: 2, judgedFrom: 2 })).toBeNull();
  });
});
