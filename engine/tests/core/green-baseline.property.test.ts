/**
 * The green-baseline judge (`judgeGreenBaseline`, ADR-0151): a refactor
 * reopening's order, green over the code before the change, then the first
 * implementation write.
 *
 * The epochs are the I6 judge's abstract steps (`fixtures/red-then-green-epochs.ts`),
 * rendered into the same ledger facts, so the two judges are read against one
 * vocabulary. An independent reference model over the abstract steps states
 * the expected observation; the judge must agree with it on every epoch, with
 * no false pass. The byte binding (ADR-0127) is pinned on engine runs, where
 * a green over bytes the attempt already rewrote cannot count.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeGreenBaselineGap,
  greenBaselineFailureKind,
  greenBaselineVerdict,
  judgeGreenBaseline,
  readGreenBaseline,
  type GreenBaselineGap,
  type GreenBaselineObservation,
  type RefactorFiles,
} from "../../src/core/green-baseline";
import { parseRunScope } from "../../src/core/run-scope";
import { AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import type { Evidence, TestRunOrigin } from "../../src/machine/types";
import { engineRunOrigin, engineRunPolicy } from "../fixtures/engine-run-policy";
import {
  commandAt,
  epochArb,
  FIXTURE,
  IMPL,
  IMPLEMENTATION_WRITES,
  NON_QUALIFYING_RUNS,
  passing,
  REPORTED_A,
  REPORTED_B,
  renderAll,
  ROOT,
  TEST_A,
  TEST_B,
  testRun,
  type Step,
} from "../fixtures/red-then-green-epochs";

const FILES: RefactorFiles = { testFiles: [TEST_A, TEST_B], implementationFiles: [IMPL, FIXTURE] };

const judge = (steps: readonly Step[], untrusted = false, policy: TestEvidencePolicy = AGENT_COMMAND_EVIDENCE) =>
  judgeGreenBaseline(renderAll(steps), FILES, ROOT, untrusted, policy);

// --- The reference model, over abstract steps only ---

/** The one step that is a green over the Task's test files: exit 0, each file ran a testcase, none failed. */
const GREEN: Step = "green";

function expected(steps: readonly Step[], untrustedEvidence: boolean): GreenBaselineObservation {
  const write = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
  const writeStep = steps[write];
  if (writeStep === undefined) return { kind: "unproven", gap: { kind: "implementation-write-missing" } };
  const green = steps.findIndex((step, index) => index < write && step === GREEN);
  if (green === -1) {
    const untrustedOnly = untrustedEvidence || steps.some((step) => NON_QUALIFYING_RUNS.has(step));
    return { kind: "unproven", gap: { kind: "green-missing", untrustedOnly } };
  }
  return {
    kind: "shown",
    green: { index: green, command: commandAt(green) },
    implementationWrite: writeStep === "write-fixture" ? FIXTURE : IMPL,
  };
}

// --- Every ordering of the two steps ---

describe("judgeGreenBaseline: every ordering of green and implementation write", () => {
  it.each<[readonly Step[], GreenBaselineObservation]>([
    [[], { kind: "unproven", gap: { kind: "implementation-write-missing" } }],
    [["green"], { kind: "unproven", gap: { kind: "implementation-write-missing" } }],
    [["write-impl"], { kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } }],
    [["write-impl", "green"], { kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } }],
    [["green", "write-impl"], { kind: "shown", green: { index: 0, command: commandAt(0) }, implementationWrite: IMPL }],
  ])("%j", (steps, observation) => {
    expect(judge(steps)).toEqual(observation);
  });

  it("a red before the write is no baseline: a refactor of red code is a fix", () => {
    expect(judge(["red", "write-impl", "green"])).toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it.each<Step>(["partial-green", "empty-green", "skipped-green", "failing-exit-green", "unrelated-red"])(
    "a %s before the write is no green: I6's green rule decides",
    (step) => {
      expect(judge([step, "write-impl"])).toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
    },
  );

  it.each<Step>(["untrusted-green", "legacy-green", "reportless"])("a %s before the write counts for nothing, and marks the gap untrusted", (step) => {
    expect(judge([step, "write-impl"])).toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: true } });
  });

  it("a test-file write before the green does not break the order; only an implementation write does", () => {
    expect(judge(["write-test", "green", "write-impl"])).toMatchObject({ kind: "shown", green: { index: 1 } });
    expect(judge(["write-outside", "read-impl", "green", "write-fixture"])).toMatchObject({ kind: "shown", implementationWrite: FIXTURE });
  });

  it("a shell write and an absolute-path write are implementation writes too", () => {
    expect(judge(["shell-write-impl", "green"])).toMatchObject({ kind: "unproven", gap: { kind: "green-missing" } });
    expect(judge(["absolute-write-impl", "green"])).toMatchObject({ kind: "unproven", gap: { kind: "green-missing" } });
  });
});

// --- Properties over arbitrary epochs ---

describe("judgeGreenBaseline: properties over arbitrary epochs", () => {
  it("agrees with the reference model on every epoch", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, untrusted) => {
      expect(judge(steps, untrusted)).toEqual(expected(steps, untrusted));
    }), { numRuns: 2000 });
  });

  it("no false pass: a shown observation names a full green before the epoch's first implementation write", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, untrusted) => {
      const observation = judge(steps, untrusted);
      if (observation.kind !== "shown") return;
      const firstWrite = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
      expect(steps[observation.green.index]).toBe(GREEN);
      expect(observation.green.index).toBeLessThan(firstWrite);
    }), { numRuns: 1000 });
  });

  it("inserting untrusted runs never changes whether the baseline is shown", () => {
    const untrustedArb = fc.constantFrom<Step>(...NON_QUALIFYING_RUNS);
    fc.assert(fc.property(epochArb, fc.array(fc.tuple(fc.nat(), untrustedArb), { maxLength: 4 }), (steps, insertions) => {
      const noisy = [...steps];
      for (const [position, step] of insertions) noisy.splice(position % (noisy.length + 1), 0, step);
      const before = judge(steps);
      const after = judge(noisy);
      expect(after.kind).toBe(before.kind);
      if (before.kind === "unproven" && after.kind === "unproven") expect(after.gap.kind).toBe(before.gap.kind);
    }), { numRuns: 1000 });
  });

  it("a broken order stays broken: no fact appended after it repairs the epoch", () => {
    fc.assert(fc.property(epochArb, epochArb, (prefix, suffix) => {
      const steps = [...prefix, "write-impl" as const];
      if (judge(steps).kind !== "unproven") return;
      expect(judge([...steps, ...suffix]).kind).toBe("unproven");
    }), { numRuns: 1000 });
  });

  it("a shown baseline stays shown: facts appended after the first write never take it back", () => {
    fc.assert(fc.property(epochArb, epochArb, (prefix, suffix) => {
      const before = judge(prefix);
      if (before.kind !== "shown") return;
      expect(judge([...prefix, ...suffix])).toEqual(before);
    }), { numRuns: 1000 });
  });

  it("a Pi-structured result only marks a missing green untrusted; it never decides one", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const trusted = judge(steps, false);
      const untrusted = judge(steps, true);
      expect(untrusted.kind).toBe(trusted.kind);
      if (trusted.kind === "unproven" && untrusted.kind === "unproven") {
        expect(untrusted.gap.kind).toBe(trusted.gap.kind);
        if (untrusted.gap.kind === "green-missing") expect(untrusted.gap.untrustedOnly).toBe(true);
      }
    }), { numRuns: 1000 });
  });
});

// --- Where an epoch stands, step by step ---

describe("readGreenBaseline: the progress of one epoch", () => {
  const progress = (steps: readonly Step[]) => readGreenBaseline(renderAll(steps), FILES, ROOT, AGENT_COMMAND_EVIDENCE);

  it("owes the green, then opens the change, then is shown or broken at the first write", () => {
    expect(progress([])).toEqual({ kind: "green-owed", untrustedRunSeen: false });
    expect(progress(["green"])).toEqual({ kind: "implementation-open", green: { index: 0, command: commandAt(0) } });
    expect(progress(["green", "write-impl"])).toEqual({ kind: "shown", green: { index: 0, command: commandAt(0) }, implementationWrite: IMPL });
    expect(progress(["write-impl"])).toEqual({ kind: "order-broken", implementationWrite: IMPL, untrustedRunSeen: false });
  });

  it("carries a run that could not count on the stages still missing a green", () => {
    expect(progress(["untrusted-green"])).toEqual({ kind: "green-owed", untrustedRunSeen: true });
    expect(progress(["untrusted-green", "write-impl"])).toEqual({ kind: "order-broken", implementationWrite: IMPL, untrustedRunSeen: true });
  });

  it("marks a stage untrusted exactly when the epoch so far holds a run that could not count", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const stage = progress(steps);
      if (stage.kind !== "green-owed" && stage.kind !== "order-broken") return;
      expect(stage.untrustedRunSeen).toBe(steps.some((step) => NON_QUALIFYING_RUNS.has(step)));
    }), { numRuns: 1000 });
  });

  it("gives the verdict the judge gives, for every progress", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, untrusted) => {
      expect(greenBaselineVerdict(progress(steps), untrusted)).toEqual(judge(steps, untrusted));
    }), { numRuns: 500 });
  });
});

// --- The byte binding on engine runs (ADR-0127) ---

describe("judgeGreenBaseline: an engine-run green is bound to the code before the change", () => {
  const DIGEST = "d".repeat(64);
  const POLICY = engineRunPolicy(ROOT, DIGEST, FILES.implementationFiles);
  const engineGreen = (origin: TestRunOrigin, index: number): Evidence => {
    const run = testRun(commandAt(index), 0, [passing(REPORTED_A), passing(REPORTED_B)]);
    if (run.kind !== "TestRun") throw new Error("fixture run must be a TestRun");
    return { ...run, origin };
  };
  const BOUND = engineRunOrigin(ROOT, DIGEST, FILES.implementationFiles);
  /** A run over an implementation file the attempt had already given other bytes. */
  const REWRITTEN: TestRunOrigin = {
    kind: "engine-run",
    repositoryRoot: ROOT,
    manifestDigest: DIGEST,
    scope: parseRunScope({
      kind: "steady",
      artifacts: [
        { artifact: IMPL, snapshot: { kind: "sha256", digest: "e".repeat(64) } },
        { artifact: FIXTURE, snapshot: { kind: "missing" } },
      ],
    }),
  };
  const writeImpl: Evidence = { kind: "FileWrite", path: IMPL, via: "tool" };

  it("shows a green over the pre-implementation bytes", () => {
    expect(judgeGreenBaseline([engineGreen(BOUND, 0), writeImpl], FILES, ROOT, false, POLICY))
      .toEqual({ kind: "shown", green: { index: 0, command: commandAt(0) }, implementationWrite: IMPL });
  });

  it("refuses a green over bytes the attempt already rewrote: the rewrite is the first implementation write (loom#397)", () => {
    expect(readGreenBaseline([engineGreen(REWRITTEN, 0), writeImpl], FILES, ROOT, POLICY))
      .toEqual({ kind: "order-broken", implementationWrite: IMPL, untrustedRunSeen: false });
    expect(judgeGreenBaseline([engineGreen(REWRITTEN, 0), writeImpl], FILES, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it("a green over restored bytes after a rewrite still follows the first implementation write", () => {
    expect(judgeGreenBaseline([engineGreen(REWRITTEN, 0), engineGreen(BOUND, 1), writeImpl], FILES, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it("loom#397: a refactor made outside Edit/Write is witnessed by the next run's bytes", () => {
    expect(judgeGreenBaseline([engineGreen(BOUND, 0), engineGreen(REWRITTEN, 1)], FILES, ROOT, false, POLICY))
      .toEqual({ kind: "shown", green: { index: 0, command: commandAt(0) }, implementationWrite: IMPL });
  });

  it("a green over unobserved bytes is untrusted before the write and witnesses no write", () => {
    const UNOBSERVED: TestRunOrigin = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST, scope: parseRunScope({ kind: "unobserved", reason: "old receipt" }) };
    expect(readGreenBaseline([engineGreen(UNOBSERVED, 0)], FILES, ROOT, POLICY)).toEqual({ kind: "green-owed", untrustedRunSeen: true });
    expect(judgeGreenBaseline([engineGreen(BOUND, 0), engineGreen(UNOBSERVED, 1)], FILES, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "implementation-write-missing" } });
  });

  it("does not count an agent-command green under the engine-run policy", () => {
    expect(judgeGreenBaseline([...renderAll(["green"]), writeImpl], FILES, ROOT, false, POLICY))
      .toMatchObject({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: true } });
  });
});

// --- Receipt kinds and the operator's words ---

describe("green-baseline gaps as receipts and messages", () => {
  const GAPS: readonly GreenBaselineGap[] = [
    { kind: "implementation-write-missing" },
    { kind: "green-missing", untrustedOnly: false },
    { kind: "green-missing", untrustedOnly: true },
    { kind: "ledger-unavailable" },
  ];

  it.each(GAPS)("mints its own receipt kind for %j", (gap) => {
    expect(greenBaselineFailureKind(gap)).toBe(`proof:green-baseline-unproven:${gap.kind}`);
  });

  it("names the gap, marking one seen only in untrusted runs", () => {
    expect(GAPS.map(describeGreenBaselineGap)).toEqual([
      "implementation-write-missing",
      "green-missing",
      "green-missing (only untrusted runs)",
      "ledger-unavailable",
    ]);
  });
});

// --- ADR-0152: a write to a Test Support File is never an implementation write ---

describe("loom#379, ADR-0152: a Test Support File write leaves the green-baseline order untouched", () => {
  /** A refactor scope lists no Test Support File: the fixture is in neither list. */
  const SCOPED: RefactorFiles = { testFiles: [TEST_A, TEST_B], implementationFiles: [IMPL] };
  const judged = (steps: readonly Step[], files: RefactorFiles) =>
    judgeGreenBaseline(renderAll(steps), files, ROOT, false, AGENT_COMMAND_EVIDENCE);
  /** What the order reads of an observation, without the run positions a removed step shifts. */
  const orderOf = (observation: GreenBaselineObservation) =>
    observation.kind === "shown" ? { kind: "shown", implementationWrite: observation.implementationWrite } : observation;

  it("a fixture written before the green is no first implementation write: the baseline still shows", () => {
    const steps: readonly Step[] = ["write-fixture", "green", "write-impl"];
    expect(judged(steps, SCOPED)).toMatchObject({ kind: "shown", implementationWrite: IMPL });
    expect(judged(steps, FILES)).toEqual({ kind: "unproven", gap: { kind: "green-missing", untrustedOnly: false } });
  });

  it("a fixture changed alone is no implementation change: the refactor still owes its implementation write", () => {
    expect(judged(["green", "write-fixture"], SCOPED)).toEqual({ kind: "unproven", gap: { kind: "implementation-write-missing" } });
  });

  it("property: judging any epoch reads exactly as the same epoch with its fixture writes removed", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const withoutFixture = steps.filter((step) => step !== "write-fixture");
      expect(orderOf(judged(steps, SCOPED))).toEqual(orderOf(judged(withoutFixture, SCOPED)));
    }), { numRuns: 500 });
  });
});
