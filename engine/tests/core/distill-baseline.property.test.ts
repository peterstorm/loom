/**
 * The distill-baseline judge (`judgeDistillBaseline`, ADR-0177): did a distill
 * pass start from code whose tests fail?
 *
 * The epochs are the I6 judge's abstract steps (`fixtures/red-then-green-epochs.ts`),
 * rendered into the same ledger facts, so this judge is read against the
 * vocabulary of the two it shares its epoch reading with. An independent
 * reference model over the abstract steps states the expected observation.
 * The byte binding (ADR-0127) is pinned on engine runs.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeDistillBaselineGap,
  distillBaselineFailureKind,
  isRedBaselineFailureKind,
  judgeDistillBaseline,
  nameRedFiles,
  parseRedBaselineFailureKind,
  type DistillBaselineGap,
  type DistillBaselineObservation,
  type DistillBaselineQuestion,
} from "../../src/core/distill-baseline";
import { nonEmpty, type NonEmpty } from "../../src/core/orchestration-contract";
import type { TestFileResult } from "../../src/core/red-then-green-types";
import { parseRunScope } from "../../src/core/run-scope";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import type { Evidence, TestRunOrigin } from "../../src/machine/types";
import { engineRunOrigin, engineRunPolicy } from "../fixtures/engine-run-policy";
import {
  allSkipped,
  collectionError,
  commandAt,
  epochArb,
  failing,
  FIXTURE,
  IMPL,
  IMPLEMENTATION_WRITES,
  NON_QUALIFYING_RUNS,
  passing,
  REPORTED_A,
  REPORTED_B,
  REPORTED_UNRELATED,
  renderAll,
  ROOT,
  TEST_A,
  TEST_B,
  testRun,
  type Step,
} from "../fixtures/red-then-green-epochs";

/** A pass over the Wave's two code files. A sibling declares TEST_A; no Task of the Wave declares TEST_B. */
const QUESTION: DistillBaselineQuestion = {
  scope: [IMPL, FIXTURE],
  waveFiles: [IMPL, FIXTURE, TEST_A],
  pendingAcceptanceFiles: [],
  rerunOwed: false,
};

const judgeEvents = (events: readonly Evidence[], overrides: Partial<DistillBaselineQuestion> = {}): DistillBaselineObservation =>
  judgeDistillBaseline(events, { ...QUESTION, ...overrides }, ROOT, AGENT_COMMAND_EVIDENCE);
const judge = (steps: readonly Step[], overrides: Partial<DistillBaselineQuestion> = {}) => judgeEvents(renderAll(steps), overrides);

const red = (index: number, ...files: NonEmpty<string>): DistillBaselineObservation =>
  ({ kind: "unproven", gap: { kind: "baseline-red", run: { index, command: commandAt(index) }, files } });
const notRed = (index: number): DistillBaselineObservation => ({ kind: "not-red", run: { index, command: commandAt(index) } });
const NO_RUN: DistillBaselineObservation = { kind: "no-baseline-run" };
const NOT_RERUN: DistillBaselineObservation = { kind: "unproven", gap: { kind: "baseline-not-rerun" } };

// --- The reference model, over abstract steps only ---

const A_FAILS: ReadonlySet<Step> = new Set(["red", "collection-red", "json-collection-red"]);
const A_PASSES: ReadonlySet<Step> = new Set(["unrelated-red", "green", "partial-green", "failing-exit-green"]);
/** Runs that count and say nothing of TEST_A: none of its testcases ran. */
const A_SILENT: ReadonlySet<Step> = new Set(["empty-green", "skipped-green"]);

function expected(steps: readonly Step[], rerunOwed: boolean): DistillBaselineObservation {
  const write = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
  const runs = steps
    .slice(0, write === -1 ? steps.length : write)
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => A_FAILS.has(step) || A_PASSES.has(step) || A_SILENT.has(step));
  const last = runs.at(-1);
  if (last === undefined) return rerunOwed ? NOT_RERUN : NO_RUN;
  if (last.step === "unrelated-red") return red(last.index, REPORTED_UNRELATED);
  const latestOfA = runs.findLast(({ step }) => !A_SILENT.has(step));
  return latestOfA !== undefined && A_FAILS.has(latestOfA.step) ? red(latestOfA.index, TEST_A) : notRed(last.index);
}

describe("judgeDistillBaseline: which runs are baseline runs", () => {
  it.each<[readonly Step[], DistillBaselineObservation]>([
    [[], NO_RUN],
    [["green"], notRed(0)],
    [["red"], red(0, TEST_A)],
    [["collection-red"], red(0, TEST_A)],
    [["json-collection-red"], red(0, TEST_A)],
    [["red", "write-impl", "green"], red(0, TEST_A)],
    [["red", "green"], notRed(1)],
    [["red", "green", "write-impl", "red"], notRed(1)],
    [["write-impl", "red"], NO_RUN],
    [["shell-write-impl", "red"], NO_RUN],
    [["absolute-write-impl", "red"], NO_RUN],
    [["write-outside", "read-impl", "red"], red(2, TEST_A)],
  ])("%j", (steps, observation) => {
    expect(judge(steps)).toEqual(observation);
  });

  it.each<Step>([...NON_QUALIFYING_RUNS])("a %s is no baseline run", (step) => {
    expect(judge([step])).toEqual(NO_RUN);
    expect(judge(["red", step])).toEqual(red(0, TEST_A));
  });
});

describe("judgeDistillBaseline: which failing file counts", () => {
  const run = (index: number, ...results: readonly TestFileResult[]): Evidence =>
    testRun(commandAt(index), results.some(({ failed, collectionError: broken }) => failed > 0 || broken) ? 1 : 0, results);

  it("a Wave-declared red file stays red when a narrower run leaves it out", () => {
    expect(judgeEvents([run(0, failing(REPORTED_A), passing(REPORTED_B)), run(1, passing(REPORTED_B))])).toEqual(red(0, TEST_A));
  });

  it("a run that skipped a file's every testcase does not clear it; one that passes it does", () => {
    expect(judgeEvents([run(0, failing(REPORTED_A)), run(1, allSkipped(REPORTED_A))])).toEqual(red(0, TEST_A));
    expect(judgeEvents([run(0, failing(REPORTED_A)), run(1, passing(REPORTED_A))])).toEqual(notRed(1));
  });

  it("an unrelated failure is red in the last baseline run, and dropped by a covering run after it", () => {
    const full = run(0, passing(REPORTED_A), failing(REPORTED_B), collectionError(REPORTED_UNRELATED));
    expect(judgeEvents([full])).toEqual(red(0, REPORTED_UNRELATED, REPORTED_B));
    expect(judgeEvents([full, run(1, passing(REPORTED_A))])).toEqual(notRed(1));
  });

  it("names both kinds together, with the latest run that shows one failing", () => {
    expect(judgeEvents([run(0, failing(REPORTED_A)), run(1, failing(REPORTED_B))])).toEqual(red(1, TEST_A, REPORTED_B));
  });

  it("names an undeclared file by its repository path when the report gives an absolute one", () => {
    expect(judgeEvents([run(0, failing(`${ROOT}/${TEST_B}`))])).toEqual(red(0, TEST_B));
    expect(judgeEvents([run(0, failing("/elsewhere/x.test.ts"))])).toEqual(red(0, "/elsewhere/x.test.ts"));
  });

  it("names a file once when a report spells it with and without surrounding blanks", () => {
    expect(judgeEvents([run(0, failing(REPORTED_B), failing(` ${REPORTED_B} `))])).toEqual(red(0, REPORTED_B));
  });

  it("leaves out a pending acceptance file, whether or not a sibling declares it", () => {
    const events = [run(0, failing(REPORTED_A), passing(REPORTED_B))];
    expect(judgeEvents(events, { pendingAcceptanceFiles: [TEST_A] })).toEqual(notRed(0));
    expect(judgeEvents(events, { waveFiles: [IMPL], pendingAcceptanceFiles: [`./${TEST_A}`] })).toEqual(notRed(0));
    expect(judgeEvents([run(0, failing(REPORTED_A), failing(REPORTED_B))], { pendingAcceptanceFiles: [TEST_A] })).toEqual(red(0, REPORTED_B));
  });

  it("credits a file two siblings declare once: naming it twice makes no report ambiguous", () => {
    expect(judgeEvents([run(0, failing(REPORTED_A))], { waveFiles: [TEST_A, `./${TEST_A}`, TEST_A] })).toEqual(red(0, TEST_A));
  });

  it("owes a run when the attempt before was red, and is satisfied by any baseline run that is not red", () => {
    expect(judge([], { rerunOwed: true })).toEqual(NOT_RERUN);
    expect(judge(["write-impl", "green"], { rerunOwed: true })).toEqual(NOT_RERUN);
    expect(judge(["green"], { rerunOwed: true })).toEqual(notRed(0));
    expect(judge(["red"], { rerunOwed: true })).toEqual(red(0, TEST_A));
  });
});

describe("judgeDistillBaseline: properties over arbitrary epochs", () => {
  it("agrees with the reference model on every epoch", () => {
    fc.assert(fc.property(epochArb, fc.boolean(), (steps, rerunOwed) => {
      expect(judge(steps, { rerunOwed })).toEqual(expected(steps, rerunOwed));
    }), { numRuns: 2000 });
  });

  it("nothing after the first scope write changes the verdict", () => {
    fc.assert(fc.property(epochArb, epochArb, fc.boolean(), (before, after, rerunOwed) => {
      const steps: readonly Step[] = [...before, "write-impl"];
      expect(judge([...steps, ...after], { rerunOwed })).toEqual(judge(steps, { rerunOwed }));
    }), { numRuns: 1000 });
  });

  it("a baseline run that passes every file clears whatever came before it", () => {
    const beforeWrite = epochArb.map((steps) => steps.filter((step) => !IMPLEMENTATION_WRITES.has(step)));
    fc.assert(fc.property(beforeWrite, (steps) => {
      expect(judge([...steps, "green"])).toEqual(notRed(steps.length));
    }), { numRuns: 500 });
  });

  it("an owed rerun changes only the verdict on an epoch with no baseline run", () => {
    fc.assert(fc.property(epochArb, (steps) => {
      const free = judge(steps);
      expect(judge(steps, { rerunOwed: true })).toEqual(free.kind === "no-baseline-run" ? NOT_RERUN : free);
    }), { numRuns: 1000 });
  });
});

describe("judgeDistillBaseline: an engine run is bound to the bytes it ran over (ADR-0127)", () => {
  const DIGEST = "d".repeat(64);
  const POLICY = engineRunPolicy(ROOT, DIGEST, QUESTION.scope);
  const engineRed = (origin: TestRunOrigin, index: number): Evidence => {
    const run = testRun(commandAt(index), 1, [failing(REPORTED_A)]);
    if (run.kind !== "TestRun") throw new Error("fixture run must be a TestRun");
    return { ...run, origin };
  };
  const scoped = (raw: unknown): TestRunOrigin =>
    ({ kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST, scope: parseRunScope(raw) });
  const BOUND = engineRunOrigin(ROOT, DIGEST, QUESTION.scope);
  const REWRITTEN = scoped({
    kind: "steady",
    artifacts: [
      { artifact: IMPL, snapshot: { kind: "sha256", digest: "e".repeat(64) } },
      { artifact: FIXTURE, snapshot: { kind: "missing" } },
    ],
  });
  const judgeEngine = (events: readonly Evidence[]) => judgeDistillBaseline(events, QUESTION, ROOT, POLICY);

  it("counts a red over the starting bytes", () => {
    expect(judgeEngine([engineRed(BOUND, 0)])).toEqual(red(0, TEST_A));
  });

  it("counts none over bytes the pass had changed by a write the ledger never saw, nor one after the change was put back", () => {
    expect(judgeEngine([engineRed(REWRITTEN, 0)])).toEqual(NO_RUN);
    expect(judgeEngine([engineRed(REWRITTEN, 0), engineRed(BOUND, 1)])).toEqual(NO_RUN);
  });

  it("counts none whose bytes were not observed, and no command the agent ran itself", () => {
    expect(judgeEngine([engineRed(scoped({ kind: "unobserved", reason: "old receipt" }), 0)])).toEqual(NO_RUN);
    expect(judgeEngine(renderAll(["red"]))).toEqual(NO_RUN);
  });
});

describe("distill-baseline gaps as receipts and messages", () => {
  const MAX = 4_096;
  const redGap = (...files: NonEmpty<string>): DistillBaselineGap =>
    ({ kind: "baseline-red", run: { index: 3, command: "npx vitest run" }, files });

  it.each<[DistillBaselineGap, string, string]>([
    [redGap("a.test.ts", "b.test.ts"), 'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":["a.test.ts","b.test.ts"]}', "baseline-red (a.test.ts, b.test.ts)"],
    [{ kind: "baseline-not-rerun" }, "proof:distill-baseline-unproven:baseline-not-rerun", "baseline-not-rerun"],
    [{ kind: "ledger-unavailable" }, "proof:distill-baseline-unproven:ledger-unavailable", "ledger-unavailable"],
  ])("mints one receipt kind and one message for %j", (gap, kind, message) => {
    expect(distillBaselineFailureKind(gap, MAX)).toBe(kind);
    expect(describeDistillBaselineGap(gap)).toBe(message);
    expect(isRedBaselineFailureKind(kind)).toBe(gap.kind === "baseline-red");
  });

  it("property: a red receipt stays within its bound and reads back as a prefix of the files and a count of the rest", () => {
    const file = fc.string({ minLength: 1, maxLength: 300 }).filter((text) => text.trim() !== "");
    fc.assert(fc.property(fc.uniqueArray(file, { minLength: 1, maxLength: 60 }), fc.integer({ min: 200, max: MAX }), (names, bound) => {
      const files = nonEmpty(names);
      if (files === null) throw new Error("fixture: no file");
      const kind = distillBaselineFailureKind(redGap(...files), bound);
      expect(kind.length).toBeLessThanOrEqual(bound);
      const entry = parseRedBaselineFailureKind(kind);
      expect(entry).toEqual({ shown: names.slice(0, entry?.shown.length), omitted: names.length - (entry?.shown.length ?? 0) });
    }), { numRuns: 300 });
  });

  it.each([
    "proof:distill-baseline-unproven:baseline-not-rerun",
    "proof:distill-baseline-unproven:baseline-red not json",
    "proof:distill-baseline-unproven:baseline-red []",
    'proof:distill-baseline-unproven:baseline-red {"shown":["a"]}',
    'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":[]}',
    'proof:distill-baseline-unproven:baseline-red {"omitted":-1,"shown":["a"]}',
    'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":[" "]}',
    'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":["a"],"more":1}',
  ])("reads no entry from %s", (kind) => {
    expect(parseRedBaselineFailureKind(kind)).toBeNull();
  });

  it("names at most twenty files, on one line, and counts the rest", () => {
    const files = Array.from({ length: 22 }, (_, index) => `t${index}.test.ts`);
    expect(nameRedFiles(files)).toBe(`${files.slice(0, 20).join(", ")} and 2 more`);
    expect(nameRedFiles(["a\nb"])).toBe("a b");
  });
});
