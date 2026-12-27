/**
 * I6 judge (`judgeRedThenGreen`): permutation and property tests (SC-001).
 *
 * Every epoch is generated as a sequence of abstract steps (a behavioral red,
 * an implementation write, a green run, a collection-only red, untrusted
 * runs, legacy facts, ...). Each step is rendered into the ledger fact the
 * recorder writes, the judge sees the rendered facts, and an independent
 * reference model over the abstract steps states the expected observation.
 * The judge must agree with the model on every sequence: no false pass, and
 * the expected gap each time. The steps and the model are shared with the
 * in-flight feedback's tests (`fixtures/red-then-green-epochs.ts`).
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { judgeRedThenGreen, readImplementationEpoch } from "../../src/core/red-then-green";
import type {
  JudgeRedThenGreenFn,
  TestFileClassification,
  TestFileResult,
} from "../../src/core/red-then-green-types";
import type { Evidence } from "../../src/machine/types";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import { classifiedFiles, suffixed } from "../fixtures/classified-files";
import { operatorManifest } from "../fixtures/i6-runner-manifest";
import {
  CLASSIFIED,
  CREATES_IMPL,
  FIXTURE,
  IMPL,
  IMPLEMENTATION_WRITES,
  NON_QUALIFYING_RUNS,
  NO_TEST_FILES,
  REPORTED_A,
  REPORTED_B,
  REPORTED_UNRELATED,
  ROOT,
  TEST_A,
  TEST_B,
  classifiedFor,
  collectionError,
  epochArb,
  expected,
  failing,
  jsonCollectionError,
  passing,
  redSteps,
  renderAll,
  testRun,
  type Step,
} from "../fixtures/red-then-green-epochs";

// The judge satisfies the frozen CT-1 signature.
const judge: JudgeRedThenGreenFn = judgeRedThenGreen;


// --- Exhaustive permutations of the three steps ---

const CORE_STEPS = ["red", "write-impl", "green"] as const;

function orderings(): readonly (readonly Step[])[] {
  const result: Step[][] = [[]];
  const extend = (prefix: readonly Step[], remaining: readonly Step[]): void => {
    remaining.forEach((step, index) => {
      const next = [...prefix, step];
      result.push(next);
      extend(next, remaining.filter((_, other) => other !== index));
    });
  };
  extend([], CORE_STEPS);
  return result;
}

describe("judgeRedThenGreen: every ordering of red, implementation write and green", () => {
  const cases = orderings();

  it("covers all 16 orderings of the three steps and their subsets", () => {
    expect(cases).toHaveLength(16);
  });

  it.each(cases.map((steps) => ({ steps, label: steps.join(" → ") || "(empty epoch)" })))(
    "FR-006 / FR-009: $label",
    ({ steps }) => {
      expect(judge(renderAll(steps), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE)).toEqual(expected(steps, CLASSIFIED, false));
    },
  );

  it("FR-006: only red → write → green is shown", () => {
    const shown = cases.filter((steps) => judge(renderAll(steps), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE).kind === "shown");
    expect(shown).toEqual([["red", "write-impl", "green"]]);
  });

  it("FR-009: the gaps of the orderings are the named, distinct failures", () => {
    const gaps = new Map(cases.map((steps) => {
      const observation = judge(renderAll(steps), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE);
      return [steps.join(","), observation.kind === "unproven" ? observation.gap : "shown"] as const;
    }));
    expect(gaps.get("")).toEqual({ kind: "implementation-write-missing" });
    expect(gaps.get("red,green")).toEqual({ kind: "implementation-write-missing" });
    expect(gaps.get("write-impl,green")).toEqual({ kind: "red-missing", untrustedOnly: false });
    expect(gaps.get("write-impl,red,green")).toEqual({ kind: "red-after-first-implementation-write" });
    expect(gaps.get("red,write-impl")).toEqual({ kind: "green-missing", untrustedOnly: false });
    expect(gaps.get("red,green,write-impl")).toEqual({ kind: "green-missing", untrustedOnly: false });
    expect(gaps.get("red,write-impl,green")).toBe("shown");
  });
});

describe("judgeRedThenGreen: properties over arbitrary epochs (SC-001)", () => {
  it("FR-006..FR-009 / FR-007a: agrees with the reference model on every epoch, created files or none", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), fc.boolean(), (steps, untrusted, creates) => {
      expect(judge(renderAll(steps), classifiedFor(creates), ROOT, untrusted, AGENT_COMMAND_EVIDENCE))
        .toEqual(expected(steps, CLASSIFIED, untrusted, creates));
    }), { numRuns: 2000 });
  });

  it("FR-006: no false pass — a shown observation names a behavioral red, then the first implementation write, then a full green", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), fc.boolean(), (steps, untrusted, creates) => {
      const observation = judge(renderAll(steps), classifiedFor(creates), ROOT, untrusted, AGENT_COMMAND_EVIDENCE);
      if (observation.kind !== "shown") return;
      const firstWrite = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
      expect(redSteps(creates).has(steps[observation.red.index]!)).toBe(true);
      expect(observation.red.index).toBeLessThan(firstWrite);
      expect(steps[observation.green.index]).toBe("green");
      expect(observation.green.index).toBeGreaterThan(firstWrite);
    }), { numRuns: 1000 });
  });

  it("FR-008: inserting untrusted runs never changes whether I6 is shown", () => {
    const untrustedArb = fc.constantFrom<Step>(...NON_QUALIFYING_RUNS);
    fc.assert(fc.property(
      epochArb,
      fc.array(fc.tuple(fc.nat(), untrustedArb), { maxLength: 4 }),
      (steps, insertions) => {
        const noisy = [...steps];
        for (const [position, step] of insertions) noisy.splice(position % (noisy.length + 1), 0, step);
        const before = judge(renderAll(steps), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE);
        const after = judge(renderAll(noisy), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE);
        expect(after.kind).toBe(before.kind);
        if (before.kind === "unproven" && after.kind === "unproven") expect(after.gap.kind).toBe(before.gap.kind);
      },
    ), { numRuns: 1000 });
  });

  it("FR-012 / AS-014: the judgment is deterministic over the same facts", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), fc.boolean(), (steps, untrusted, creates) => {
      const events = renderAll(steps);
      const classification = classifiedFor(creates);
      expect(judge(events, classification, ROOT, untrusted, AGENT_COMMAND_EVIDENCE)).toEqual(judge(events, classification, ROOT, untrusted, AGENT_COMMAND_EVIDENCE));
    }), { numRuns: 500 });
  });

  it("AS-013: a classification with no test files is always the no-test-files gap", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, untrusted) => {
      expect(judge(renderAll(steps), NO_TEST_FILES, ROOT, untrusted, AGENT_COMMAND_EVIDENCE))
        .toEqual({ kind: "unproven", gap: { kind: "no-test-files" } });
    }), { numRuns: 300 });
  });

  it("AS-011: Pi-structured provenance marks an unmet red or green step untrusted-only, and never satisfies one", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const trusted = judge(renderAll(steps), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE);
      const pi = judge(renderAll(steps), CLASSIFIED, ROOT, true, AGENT_COMMAND_EVIDENCE);
      expect(pi.kind).toBe(trusted.kind);
      if (pi.kind === "unproven" && (pi.gap.kind === "red-missing" || pi.gap.kind === "green-missing")) {
        expect(pi.gap.untrustedOnly).toBe(true);
      }
    }), { numRuns: 500 });
  });
});

describe("judgeRedThenGreen: worked cases", () => {
  it("AS-005: a red, an implementation write and a green are shown with their indices and commands", () => {
    expect(judge(renderAll(["write-test", "red", "read-impl", "write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE)).toEqual({
      kind: "shown",
      red: { index: 1, command: "npm test #1" },
      implementationWrite: IMPL,
      green: { index: 4, command: "npm test #4" },
    });
  });

  it("AS-009: a collection-only red is not red in a Task that creates no implementation file", () => {
    expect(judge(renderAll(["collection-red", "write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: false } });
    expect(judge(renderAll(["json-collection-red", "write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: false } });
  });

  it.each(["json-collection-red", "collection-red"] as const)(
    "AS-042: a Task test file that cannot load the module the Task creates is red (%s)",
    (collectionRed) => {
      expect(judge(renderAll(["write-test", collectionRed, "write-impl", "green"]), CREATES_IMPL, ROOT, false, AGENT_COMMAND_EVIDENCE)).toEqual({
        kind: "shown",
        red: { index: 1, command: "npm test #1" },
        implementationWrite: IMPL,
        green: { index: 3, command: "npm test #3" },
      });
    },
  );

  it("FR-007a: a collection error after the first implementation write is still red out of order", () => {
    expect(judge(renderAll(["write-impl", "json-collection-red", "green"]), CREATES_IMPL, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-after-first-implementation-write" } });
  });

  it("FR-007a: a collection error never greens, even in a Task that creates a file", () => {
    expect(judge(renderAll(["json-collection-red", "write-impl", "json-collection-red"]), CREATES_IMPL, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it("FR-007a: a collection error in a file outside the Task is never red", () => {
    const events: readonly Evidence[] = [
      testRun("unrelated", 1, [passing(REPORTED_A), passing(REPORTED_B), jsonCollectionError(REPORTED_UNRELATED)], "vitest-json"),
      { kind: "FileWrite", path: IMPL, via: "tool" },
      testRun("green", 0, [passing(REPORTED_A), passing(REPORTED_B)]),
    ];
    expect(judge(events, CREATES_IMPL, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: false } });
  });

  it("FR-007: a collection error in one Task test file beside a failing testcase in another is red", () => {
    const events: readonly Evidence[] = [
      testRun("red", 1, [collectionError(REPORTED_B), failing(REPORTED_A)]),
      { kind: "FileWrite", path: IMPL, via: "tool" },
      testRun("green", 0, [passing(REPORTED_A), passing(REPORTED_B)]),
    ];
    expect(judge(events, CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE)).toMatchObject({ kind: "shown", red: { index: 0, command: "red" } });
  });

  it("FR-006: a green with a collection error in a Task test file is not green", () => {
    const events: readonly Evidence[] = [
      testRun("red", 1, [failing(REPORTED_A), passing(REPORTED_B)]),
      { kind: "FileWrite", path: IMPL, via: "tool" },
      testRun("not green", 0, [passing(REPORTED_A), { file: REPORTED_B, executed: 1, failed: 1, skipped: 0, collectionError: true }]),
    ];
    // exit 0 with a failing synthetic testcase is contradictory but representable; it must not green.
    expect(judge(events, CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it("FR-006: a green whose Task test file skipped every testcase is not green", () => {
    // Red, implement, then skip the failing test: the file declares testcases
    // and fails none, yet runs none, so the order is not shown.
    expect(judge(renderAll(["red", "write-impl", "skipped-green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
    const partlySkipped: TestFileResult = { file: REPORTED_A, executed: 2, failed: 0, skipped: 1, collectionError: false };
    expect(judge([...renderAll(["red", "write-impl"]), testRun("green", 0, [partlySkipped, passing(REPORTED_B)])], CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toMatchObject({ kind: "shown" });
  });

  it("AS-010: a fixture write before the red is the first implementation write", () => {
    expect(judge(renderAll(["write-fixture", "red", "write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-after-first-implementation-write" } });
  });

  it("AS-005: an absolute write beneath the repository root is an implementation write, one outside it is not", () => {
    expect(judge(renderAll(["red", "absolute-write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toMatchObject({ kind: "shown", implementationWrite: IMPL });
    expect(judge(renderAll(["red", "foreign-absolute-write", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "implementation-write-missing" } });
  });

  it("AS-005: absolute report identities beneath the repository root attribute to the Task's test files", () => {
    const events: readonly Evidence[] = [
      testRun("red", 1, [failing(`${ROOT}/${TEST_A}`), passing(`${ROOT}/${TEST_B}`)]),
      { kind: "FileWrite", path: `${ROOT}/${IMPL}`, via: "tool" },
      testRun("green", 0, [passing(`${ROOT}/${TEST_A}`), passing(`${ROOT}/${TEST_B}`)]),
    ];
    expect(judge(events, CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE)).toEqual({
      kind: "shown",
      red: { index: 0, command: "red" },
      implementationWrite: IMPL,
      green: { index: 2, command: "green" },
    });
  });

  it("AS-018: JVM class identities attribute to the Task's JVM test file", () => {
    const test = "src/test/java/com/example/LedgerTest.java";
    const main = "src/main/java/com/example/Ledger.java";
    const jvm = classifiedFiles([test, main], { testFiles: suffixed("Test.java") });
    const events: readonly Evidence[] = [
      testRun("mvn test", 1, [failing("com.example.LedgerTest")]),
      { kind: "FileWrite", path: main, via: "tool" },
      testRun("mvn test", 0, [passing("com.example.LedgerTest")]),
    ];
    expect(judge(events, jvm, ROOT, false, AGENT_COMMAND_EVIDENCE)).toMatchObject({ kind: "shown", implementationWrite: main });
  });

  it("FR-008: a red met only by a run without an exit code reports untrusted-only", () => {
    expect(judge(renderAll(["untrusted-red", "write-impl", "green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: true } });
  });

  it("FR-008: a green met only by a legacy fact reports untrusted-only", () => {
    expect(judge(renderAll(["red", "write-impl", "legacy-green"]), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: true } });
  });
});

// --- The epoch reading the three judges share ---

describe("readImplementationEpoch: a run that shows no file never qualifies, and is never silent", () => {
  const read = (steps: readonly Step[]) =>
    readImplementationEpoch(renderAll(steps), { reportTargets: [TEST_A, TEST_B], firstWriteTargets: [IMPL] }, ROOT, AGENT_COMMAND_EVIDENCE);

  it.each<[Step, readonly { index: number; exit: number }[]]>([
    ["legacy-red", [{ index: 0, exit: 1 }]],
    ["legacy-green", []],
    ["fileless-red", [{ index: 0, exit: 1 }]],
    ["fileless-green", []],
    ["untrusted-red", []],
  ])("%s is an untrusted run, a failure only when it is known to have failed", (step, failures) => {
    const epoch = read([step]);
    expect(epoch.qualifyingRuns).toEqual([]);
    expect(epoch.holdsUntrustedRun).toBe(true);
    expect(epoch.unreportedFailures.map(({ ref, exit }) => ({ index: ref.index, exit }))).toEqual(failures);
  });

  it("a qualifying run is neither", () => {
    expect(read(["red", "green"])).toMatchObject({ holdsUntrustedRun: false, unreportedFailures: [] });
  });
});

// --- ADR-0152: a write to a Test Support File is never an implementation write ---

describe("loom#379, ADR-0152: a Test Support File write leaves the I6 order untouched", () => {
  /** The same Task under a frozen support root: its fixture is a Test Support File, not an implementation file. */
  const { testFiles } = operatorManifest({ schemaVersion: 2, testSupportRoots: ["engine/tests/fixtures"] });
  const SUPPORTED = classifiedFiles([TEST_A, TEST_B, IMPL, FIXTURE], { testFiles });
  const judged = (steps: readonly Step[], classification: TestFileClassification) =>
    judge(renderAll(steps), classification, ROOT, false, AGENT_COMMAND_EVIDENCE);
  /** What the order reads of an observation, without the run positions a removed step shifts. */
  const orderOf = (observation: ReturnType<typeof judged>) =>
    observation.kind === "shown" ? { kind: "shown", implementationWrite: observation.implementationWrite } : observation;

  it("a fixture written before the red is no first implementation write: the order still shows", () => {
    const steps: readonly Step[] = ["write-fixture", "red", "write-impl", "green"];
    expect(judged(steps, SUPPORTED)).toMatchObject({ kind: "shown", implementationWrite: IMPL });
    expect(judged(steps, CLASSIFIED).kind).toBe("unproven");
  });

  it("a fixture written alone is no implementation write: a red then green without one still owes it", () => {
    expect(judged(["red", "write-fixture", "green"], SUPPORTED))
      .toEqual(judged(["red", "green"], SUPPORTED));
  });

  it("property: judging any epoch reads exactly as the same epoch with its fixture writes removed", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const withoutFixture = steps.filter((step) => step !== "write-fixture");
      expect(orderOf(judged(steps, SUPPORTED))).toEqual(orderOf(judged(withoutFixture, SUPPORTED)));
    }), { numRuns: 500 });
  });
});
