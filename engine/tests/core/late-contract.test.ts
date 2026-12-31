/** Late Contracts (loom#278, ADR-0227): which contracts a plan builds for two or more Waves untested, and the reasons that answer them. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptanceContractsFromPlan,
  lateContractProblems,
  parseAcceptanceContracts,
  parseLateContractReasons,
  renderLateContractProblem,
  type LateContractReason,
  type PlanContract,
} from "../../src/core/acceptance-contract";

type PlannedTask = Readonly<{ id: string; wave: number; file_list: readonly string[]; spec_anchors: readonly string[]; spec_contributions: readonly string[] }>;

const planned = (id: string, title: string, anchors: readonly [string, ...string[]]): PlanContract => ({
  id, title,
  declaration: {
    kind: "declared", types: { kind: "file", path: `src/${id}-types.ts` },
    acceptance: [{ path: `tests/${id}.acceptance.test.ts`, anchors }],
    supportedDomain: null, entryPoint: null, runtimeSeams: [], statement: "Wins.",
  },
});
const writer = (task: string, wave: number, id: string, contributes: readonly string[]): PlannedTask =>
  ({ id: task, wave, file_list: [`src/${id}-types.ts`, `tests/${id}.acceptance.test.ts`], spec_anchors: [], spec_contributions: contributes });
const building = (id: string, wave: number, spec_contributions: readonly string[], spec_anchors: readonly string[] = []): PlannedTask =>
  ({ id, wave, file_list: [`src/${id}.ts`], spec_anchors, spec_contributions });

const INGRESS = planned("CT-1", "Ingress", ["AS-001", "AS-002"]);
const T1 = writer("T1", 1, "CT-1", ["AS-001", "AS-002"]);
const WIRED = building("T9", 5, [], ["AS-001", "AS-002"]);
const LATE = [T1, building("T2", 2, ["AS-001"]), building("T3", 3, ["AS-002"]), WIRED];
const REASON: LateContractReason = { contract: "CT-1", reason: "The broker it runs against is delivered in Wave 5" };

const kinds = (tasks: readonly PlannedTask[], reasons: readonly LateContractReason[] = [], contracts = [INGRESS]) =>
  lateContractProblems(contracts, tasks, reasons).map(({ kind, contract }) => `${contract} ${kind}`);

describe("a contract two or more Waves build toward before any gate can require one of its tests", () => {
  it("is refused without a reason, naming those Waves, and admitted with one", () => {
    expect(lateContractProblems([INGRESS], LATE, [])).toEqual([
      { kind: "unexplained", contract: "CT-1", title: "Ingress", unjudged: { waves: [2, 3], judgedFrom: 5 } },
    ]);
    expect(kinds(LATE, [REASON])).toEqual([]);
  });

  it("is late from the second such Wave on: one Wave, or many Tasks in one, is not", () => {
    expect(kinds([T1, building("T2", 2, ["AS-001"]), WIRED])).toEqual([]);
    expect(kinds([T1, building("T2", 2, ["AS-001"]), building("T3", 2, ["AS-002"]), WIRED])).toEqual([]);
  });

  it("is not late once one of its Requirements is completed by the second Wave that builds it", () => {
    const thin = [T1, building("T2", 2, ["AS-001"]), building("T3", 3, ["AS-002"], ["AS-001"]), building("T4", 4, ["AS-002"]), building("T9", 5, [], ["AS-002"])];
    expect(kinds(thin)).toEqual([]);
  });

  it("counts no Wave that contributes to nothing it covers, nor one that only writes a contract's tests", () => {
    expect(kinds([T1, building("T2", 2, ["AS-001"]), building("T3", 3, ["FR-009"]), WIRED])).toEqual([]);
    const second = planned("CT-2", "Egress", ["AS-002"]);
    expect(kinds([T1, building("T2", 2, ["AS-001"]), writer("T3", 3, "CT-2", ["AS-002"]), WIRED], [], [INGRESS, second])).toEqual([]);
  });

  it("refuses a reason for a contract that is not late, and for one the plan does not declare", () => {
    expect(kinds([T1, WIRED], [REASON])).toEqual(["CT-1 not-late"]);
    expect(kinds(LATE, [REASON, { ...REASON, contract: "CT-9" }])).toEqual(["CT-9 undeclared"]);
  });

  it("says nothing of a contract whose Task cannot be told, which plan binding refuses, and still judges the others", () => {
    const second = planned("CT-2", "Egress", ["AS-002"]);
    expect(kinds(LATE, [], [INGRESS, second])).toEqual(["CT-1 unexplained"]);
    expect(kinds(LATE.slice(1), [REASON])).toEqual([]);
    expect(kinds(LATE, [], [{ id: "CT-1", title: "Ingress", declaration: { kind: "malformed", problems: [{ kind: "missing-statement" }] } }])).toEqual([]);
  });

  it("does not depend on the order of the Tasks, and one reason answers it exactly when it is late", () => {
    const anchors = fc.subarray(["AS-001", "AS-002"]);
    const middle = fc.array(fc.tuple(fc.integer({ min: 2, max: 6 }), anchors), { maxLength: 6 })
      .map((entries) => entries.map(([wave, contributes], index) => building(`T${index + 20}`, wave, contributes)));
    const roster = middle.chain((tasks) => fc.shuffledSubarray([T1, ...tasks, building("T9", 7, [], ["AS-001", "AS-002"])], { minLength: tasks.length + 2 })
      .map((shuffled) => ({ shuffled, ordered: [T1, ...tasks, building("T9", 7, [], ["AS-001", "AS-002"])] })));
    fc.assert(fc.property(roster, ({ shuffled, ordered }) => {
      const unanswered = kinds(ordered);
      expect(kinds(shuffled)).toEqual(unanswered);
      expect(kinds(ordered, [REASON])).toEqual(unanswered.length === 0 ? ["CT-1 not-late"] : []);
    }));
  });
});

describe("what the decompose agent is told", () => {
  it("names the Waves, the last Wave that would do, and the answer to give", () => {
    const [problem] = lateContractProblems([INGRESS], LATE, []);
    expect(renderLateContractProblem(problem!)).toBe(
      "CT-1 (\"Ingress\"): built in Waves 2, 3, but no gate requires an acceptance test to pass before Wave 5. Complete one of the " +
      "Requirements it covers in Wave 3 or earlier, by a thin path through the real entry point, or say in late_contracts why no Wave " +
      "before 5 can: {\"contract\":\"CT-1\",\"reason\":\"…\"}. Keep every contribution: leaving one out hides the gap and closes nothing");
  });

  it("says which reason answers nothing", () => {
    expect(renderLateContractProblem({ kind: "not-late", contract: "CT-1" })).toBe(
      "late_contracts gives a reason for CT-1, but at most one Wave builds toward it before a gate can require one of its tests; remove the entry");
    expect(renderLateContractProblem({ kind: "undeclared", contract: "CT-9" })).toBe(
      "late_contracts gives a reason for CT-9, which the plan does not declare; remove the entry");
  });
});

describe("the late_contracts answer", () => {
  const errors = (raw: unknown): readonly string[] => {
    const parsed = parseLateContractReasons(raw);
    return parsed.ok ? [] : parsed.errors;
  };

  it("is read as given, [] for none", () => {
    expect(parseLateContractReasons([])).toEqual({ ok: true, value: [] });
    expect(parseLateContractReasons([REASON])).toEqual({ ok: true, value: [REASON] });
  });

  it("is required, and names every entry that is no reason", () => {
    expect(errors(undefined)).toEqual(["Missing required field: late_contracts (use [] when the plan has no late contract)"]);
    for (const raw of [null, {}, "CT-1"]) expect(errors(raw)).toEqual(["Field 'late_contracts' must be an array of {contract, reason}"]);
    expect(errors([7, { ...REASON, wave: 2 }, { ...REASON, contract: "AD-1" }, { contract: "CT-2" }, REASON, REASON])).toEqual([
      "late_contracts[0] must be an object {contract, reason}, got 7",
      "late_contracts[1] carries exactly contract and reason; found 'wave'",
      "late_contracts[2].contract must be CT-n, got \"AD-1\"",
      "late_contracts[3].reason must be one trimmed line saying why no earlier Wave can complete a Requirement the contract covers",
      "late_contracts names CT-1 twice",
    ]);
  });

  it("takes no blank, padded or many-line reason", () => {
    for (const reason of ["", "  ", " padded", "padded ", "two\nlines", "two\rlines", 7]) {
      expect(errors([{ contract: "CT-1", reason }]), JSON.stringify(reason)).toHaveLength(1);
    }
  });
});

describe("the reason on the persisted contract", () => {
  const stored = (reasons: readonly LateContractReason[]) => {
    const built = acceptanceContractsFromPlan([INGRESS], LATE, reasons);
    if (!built.ok) throw new Error(built.error.join("; "));
    return built.value;
  };

  it("is stamped on its own contract and survives a load; a contract without one keeps its bytes", () => {
    expect(stored([REASON])[0]!.lateReason).toBe(REASON.reason);
    expect(parseAcceptanceContracts(JSON.parse(JSON.stringify(stored([REASON]))))).toEqual({ ok: true, value: stored([REASON]) });
    expect(Object.keys(stored([]))).toEqual(Object.keys(stored([{ ...REASON, contract: "CT-2" }])));
    expect(stored([])[0]).not.toHaveProperty("lateReason");
    expect(parseAcceptanceContracts(JSON.parse(JSON.stringify(stored([]))))).toEqual({ ok: true, value: stored([]) });
  });

  it("is refused at load when it is no reason", () => {
    for (const lateReason of ["", " x", "a\nb", 7, null]) {
      expect(parseAcceptanceContracts([{ ...stored([])[0], lateReason }]), JSON.stringify(lateReason))
        .toEqual({ ok: false, error: "acceptance_contracts[0].lateReason must be one trimmed line" });
    }
  });
});
