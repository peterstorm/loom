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
  judgeDistillBaseline,
  nameRedFiles,
  parseRedBaselineFailureKind,
  redBeforeOf,
  type DistillBaselineGap,
  type DistillBaselineObservation,
  type DistillBaselineQuestion,
  type RedBefore,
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
  redBefore: null,
};
/** What the attempt before showed: TEST_A red, or a refused baseline whose receipt names no file. */
const A_WAS_RED: RedBefore = { files: [TEST_A] };
const UNNAMED_RED: RedBefore = { files: [] };

const judgeEvents = (events: readonly Evidence[], overrides: Partial<DistillBaselineQuestion> = {}): DistillBaselineObservation =>
  judgeDistillBaseline(events, { ...QUESTION, ...overrides }, ROOT, AGENT_COMMAND_EVIDENCE);
const judge = (steps: readonly Step[], overrides: Partial<DistillBaselineQuestion> = {}) => judgeEvents(renderAll(steps), overrides);

const red = (index: number, ...files: NonEmpty<string>): DistillBaselineObservation =>
  ({ kind: "unproven", gap: { kind: "baseline-red", run: { index, command: commandAt(index) }, files } });
const notRed = (index: number): DistillBaselineObservation => ({ kind: "not-red", run: { index, command: commandAt(index) } });
const NO_RUN: DistillBaselineObservation = { kind: "no-baseline-run" };
const notRerun = (...files: readonly string[]): DistillBaselineObservation => ({ kind: "unproven", gap: { kind: "baseline-not-rerun", files } });
const runFailed = (index: number, exit = 1): DistillBaselineObservation =>
  ({ kind: "unproven", gap: { kind: "baseline-run-failed", run: { index, command: commandAt(index) }, exit } });

// --- The reference model, over abstract steps only ---

const A_FAILS: ReadonlySet<Step> = new Set(["red", "collection-red", "json-collection-red"]);
const A_PASSES: ReadonlySet<Step> = new Set(["unrelated-red", "green", "partial-green", "failing-exit-green"]);
/** Runs that count and say nothing of TEST_A: none of its testcases ran. */
const A_SILENT: ReadonlySet<Step> = new Set(["empty-green", "skipped-green"]);

/** The admitted runs that failed and reported no file. */
const CRASHED: ReadonlySet<Step> = new Set(["legacy-red", "fileless-red"]);

function expected(steps: readonly Step[], redBefore: RedBefore | null): DistillBaselineObservation {
  const write = steps.findIndex((step) => IMPLEMENTATION_WRITES.has(step));
  const before = steps.slice(0, write === -1 ? steps.length : write).map((step, index) => ({ step, index }));
  const runs = before.filter(({ step }) => A_FAILS.has(step) || A_PASSES.has(step) || A_SILENT.has(step));
  const last = runs.at(-1);
  const crash = before.findLast(({ step }) => CRASHED.has(step));
  const latestOfA = runs.findLast(({ step }) => !A_SILENT.has(step));
  if (latestOfA !== undefined && A_FAILS.has(latestOfA.step)) return red(latestOfA.index, TEST_A);
  if (crash !== undefined && crash.index > (last?.index ?? -1)) return runFailed(crash.index);
  if (last?.step === "unrelated-red") return red(last.index, REPORTED_UNRELATED);
  if (redBefore !== null && latestOfA === undefined && redBefore.files.includes(TEST_A)) return notRerun(TEST_A);
  if (last === undefined) return redBefore === null ? NO_RUN : notRerun();
  return notRed(last.index);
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

  it.each<Step>([...NON_QUALIFYING_RUNS].filter((step) => !CRASHED.has(step)))("a %s is no baseline run", (step) => {
    expect(judge([step])).toEqual(NO_RUN);
    expect(judge(["red", step])).toEqual(red(0, TEST_A));
  });
});

describe("judgeDistillBaseline: a baseline run that failed and reported no file", () => {
  const crashed = (index: number): Evidence => testRun(commandAt(index), 2, null);
  const run = (index: number, ...results: readonly TestFileResult[]): Evidence =>
    testRun(commandAt(index), results.some(({ failed }) => failed > 0) ? 1 : 0, results);

  it("refuses the baseline, with no report at all, one without per-file results or one that lists no file", () => {
    expect(judgeEvents([crashed(0)])).toEqual(runFailed(0, 2));
    expect(judge(["legacy-red"])).toEqual(runFailed(0));
    expect(judge(["fileless-red"])).toEqual(runFailed(0));
  });

  it("stands until a later baseline run reports its files, and refuses one that passed before it", () => {
    expect(judge(["legacy-red", "green"])).toEqual(notRed(1));
    expect(judge(["green", "legacy-red"])).toEqual(runFailed(1));
  });

  it("is cleared by no run that itself shows nothing: a pass with no results, or a run with no known exit", () => {
    for (const silent of ["reportless", "legacy-green", "fileless-green", "untrusted-green"] as const) {
      expect(judge(["legacy-red", silent])).toEqual(runFailed(0));
    }
    expect(judge(["legacy-red", "fileless-red"])).toEqual(runFailed(1));
  });

  it("decides nothing after the first scope write, nor with an unknown exit", () => {
    expect(judge(["green", "write-impl", "legacy-red"])).toEqual(notRed(0));
    expect(judgeEvents([testRun(commandAt(0), null, null)])).toEqual(NO_RUN);
  });

  it("does not hide a red file the Wave declares, and drops an unrelated failure from the run before it", () => {
    expect(judge(["red", "legacy-red"])).toEqual(red(0, TEST_A));
    expect(judgeEvents([run(0, passing(REPORTED_A), failing(REPORTED_B)), crashed(1)])).toEqual(runFailed(1, 2));
  });

  it("comes before what a retry still owes", () => {
    expect(judge(["legacy-red"], { redBefore: A_WAS_RED })).toEqual(runFailed(0));
  });
});

describe("judgeDistillBaseline: what a retry of a refused baseline owes", () => {
  const other = testRun(commandAt(0), 0, [passing(REPORTED_B)]);

  it("owes a run whatever the attempt before named, and names the red files still undecided", () => {
    for (const steps of [[], ["write-impl", "green"], ["reportless"], ["fileless-green"]] as const) {
      expect(judge(steps, { redBefore: A_WAS_RED })).toEqual(notRerun(TEST_A));
      expect(judge(steps, { redBefore: UNNAMED_RED })).toEqual(notRerun());
    }
  });

  it("is not satisfied by a green run that leaves a red file out", () => {
    expect(judgeEvents([other], { redBefore: A_WAS_RED })).toEqual(notRerun(TEST_A));
    expect(judgeEvents([other], { redBefore: { files: [`./${TEST_A}`] } })).toEqual(notRerun(TEST_A));
    expect(judge(["skipped-green"], { redBefore: A_WAS_RED })).toEqual(notRerun(TEST_A));
  });

  it("is satisfied by a run that passes the file, and red again by one that fails it", () => {
    expect(judge(["green"], { redBefore: A_WAS_RED })).toEqual(notRed(0));
    expect(judge(["red"], { redBefore: A_WAS_RED })).toEqual(red(0, TEST_A));
  });

  it("lets a covering run drop a red file no Task of the Wave declares, or one now pending", () => {
    expect(judge(["green"], { redBefore: { files: [REPORTED_UNRELATED] } })).toEqual(notRed(0));
    expect(judgeEvents([other], { redBefore: A_WAS_RED, waveFiles: [IMPL] })).toEqual(notRed(0));
    expect(judgeEvents([other], { redBefore: A_WAS_RED, pendingAcceptanceFiles: [TEST_A] })).toEqual(notRed(0));
  });

  it("names every undecided file, sorted, and only those", () => {
    const waveFiles = [IMPL, TEST_B, TEST_A];
    const redBefore = { files: [TEST_B, TEST_A] };
    expect(judge([], { waveFiles, redBefore })).toEqual(notRerun(...[TEST_A, TEST_B].sort()));
    expect(judgeEvents([other], { waveFiles, redBefore })).toEqual(notRerun(TEST_A));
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

  it("leaves out a reported path that could be a pending acceptance file or another declared one", () => {
    const files = { waveFiles: ["web/tests/pay.test.ts"], pendingAcceptanceFiles: ["api/tests/pay.test.ts"] };
    expect(judgeEvents([run(0, failing("tests/pay.test.ts"))], files)).toEqual(notRed(0));
    expect(judgeEvents([run(0, failing("tests/pay.test.ts"), failing("tests/tax.test.ts"))], files)).toEqual(red(0, "tests/tax.test.ts"));
    expect(judgeEvents([run(0, failing("web/tests/pay.test.ts"))], files)).toEqual(red(0, "web/tests/pay.test.ts"));
  });

  it("credits a file two siblings declare once: naming it twice makes no report ambiguous", () => {
    expect(judgeEvents([run(0, failing(REPORTED_A))], { waveFiles: [TEST_A, `./${TEST_A}`, TEST_A] })).toEqual(red(0, TEST_A));
  });
});

describe("judgeDistillBaseline: properties over arbitrary epochs", () => {
  const redBeforeArb = fc.constantFrom<RedBefore | null>(null, A_WAS_RED, UNNAMED_RED, { files: [REPORTED_UNRELATED] });

  it("agrees with the reference model on every epoch", () => {
    fc.assert(fc.property(epochArb, redBeforeArb, (steps, redBefore) => {
      expect(judge(steps, { redBefore })).toEqual(expected(steps, redBefore));
    }), { numRuns: 3000 });
  });

  it("nothing after the first scope write changes the verdict", () => {
    fc.assert(fc.property(epochArb, epochArb, redBeforeArb, (before, after, redBefore) => {
      const steps: readonly Step[] = [...before, "write-impl"];
      expect(judge([...steps, ...after], { redBefore })).toEqual(judge(steps, { redBefore }));
    }), { numRuns: 1000 });
  });

  it("a baseline run that passes every file clears whatever came before it", () => {
    const beforeWrite = epochArb.map((steps) => steps.filter((step) => !IMPLEMENTATION_WRITES.has(step)));
    fc.assert(fc.property(beforeWrite, (steps) => {
      expect(judge([...steps, "green"])).toEqual(notRed(steps.length));
    }), { numRuns: 500 });
  });

  it("a retry is never judged more kindly: what it owes only turns a verdict that refused nothing into a refusal", () => {
    fc.assert(fc.property(epochArb, redBeforeArb, (steps, redBefore) => {
      const free = judge(steps);
      const owed = judge(steps, { redBefore });
      if (free.kind === "unproven") expect(owed).toEqual(free);
      else if (owed.kind === "unproven") expect(owed.gap.kind).toBe("baseline-not-rerun");
      else expect(owed).toEqual(free);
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

  it("binds a run that failed and reported no file the same way", () => {
    const crashed = (origin: TestRunOrigin): Evidence => ({ kind: "TestRun", origin, command: commandAt(0), exit: 1, report: null });
    expect(judgeEngine([crashed(BOUND)])).toEqual(runFailed(0));
    expect(judgeEngine([crashed(REWRITTEN)])).toEqual(NO_RUN);
    expect(judgeEngine([crashed(scoped({ kind: "unobserved", reason: "old receipt" }))])).toEqual(NO_RUN);
    expect(judgeEngine(renderAll(["legacy-red"]))).toEqual(NO_RUN);
  });
});

describe("distill-baseline gaps as receipts and messages", () => {
  const MAX = 4_096;
  const redGap = (...files: NonEmpty<string>): DistillBaselineGap =>
    ({ kind: "baseline-red", run: { index: 3, command: "npx vitest run" }, files });

  it.each<[DistillBaselineGap, string, string]>([
    [redGap("a.test.ts", "b.test.ts"), 'proof:distill-baseline-unproven:baseline-red {"omitted":0,"shown":["a.test.ts","b.test.ts"]}', "baseline-red (a.test.ts, b.test.ts)"],
    [{ kind: "baseline-run-failed", run: { index: 3, command: "npx vitest run" }, exit: 2 }, "proof:distill-baseline-unproven:baseline-run-failed", "baseline-run-failed (exit 2, no test results)"],
    [{ kind: "baseline-not-rerun", files: [] }, "proof:distill-baseline-unproven:baseline-not-rerun", "baseline-not-rerun"],
    [{ kind: "baseline-not-rerun", files: ["a.test.ts"] }, "proof:distill-baseline-unproven:baseline-not-rerun", "baseline-not-rerun (a.test.ts)"],
    [{ kind: "ledger-unavailable" }, "proof:distill-baseline-unproven:ledger-unavailable", "ledger-unavailable"],
  ])("mints one receipt kind and one message for %j", (gap, kind, message) => {
    expect(distillBaselineFailureKind(gap, MAX)).toBe(kind);
    expect(describeDistillBaselineGap(gap)).toBe(message);
    expect(parseRedBaselineFailureKind(kind) !== null).toBe(gap.kind === "baseline-red" || gap.kind === "baseline-run-failed");
  });

  it("property: a red receipt stays within its bound and reads back as a prefix of the files and a count of the rest", () => {
    const file = fc.string({ minLength: 1, maxLength: 300 }).filter((text) => text.trim() !== "");
    fc.assert(fc.property(fc.uniqueArray(file, { minLength: 1, maxLength: 60 }), fc.integer({ min: 200, max: MAX }), (names, bound) => {
      const files = nonEmpty(names);
      if (files === null) throw new Error("fixture: no file");
      const kind = distillBaselineFailureKind(redGap(...files), bound);
      expect(kind.length).toBeLessThanOrEqual(bound);
      const record = parseRedBaselineFailureKind(kind);
      if (record?.kind !== "red-files") throw new Error("a minted red baseline reads back as one");
      const { shown, omitted } = record.entry;
      expect(shown).toEqual(names.slice(0, shown.length));
      expect(shown.length + omitted).toBe(names.length);
      expect(redBeforeOf(["proof:task-completed", kind])).toEqual({ files: shown });
    }), { numRuns: 300 });
  });

  const PREFIX = "proof:distill-baseline-unproven:baseline-red ";

  it.each([
    "not json",
    "[]",
    '{"shown":["a"]}',
    '{"omitted":0,"shown":[]}',
    '{"omitted":-1,"shown":["a"]}',
    '{"omitted":0.5,"shown":["a"]}',
    '{"omitted":"1","shown":["a"]}',
    '{"omitted":null,"shown":["a"]}',
    '{"omitted":-1,"shown":[]}',
    '{"omitted":0,"shown":"a"}',
    '{"omitted":0,"shown":[" "]}',
    '{"omitted":0,"shown":["a",1]}',
    '{"omitted":0,"shown":["a"],"more":1}',
  ])("says so of a red entry it cannot read, which still owes a run: %s", (json) => {
    expect(parseRedBaselineFailureKind(`${PREFIX}${json}`)).toEqual({ kind: "unreadable" });
    expect(redBeforeOf([`${PREFIX}${json}`])).toEqual({ files: [] });
  });

  it("reads an entry too long to name any file, which still owes a run", () => {
    const kind = distillBaselineFailureKind(redGap("a".repeat(MAX)), MAX);
    expect(parseRedBaselineFailureKind(kind)).toEqual({ kind: "red-files", entry: { shown: [], omitted: 1 } });
    expect(redBeforeOf([kind])).toEqual({ files: [] });
  });

  it("records a failed run as a refused baseline that names no file", () => {
    expect(parseRedBaselineFailureKind("proof:distill-baseline-unproven:baseline-run-failed")).toEqual({ kind: "run-failed" });
    expect(redBeforeOf(["proof:distill-baseline-unproven:baseline-run-failed"])).toEqual({ files: [] });
  });

  it("reads no refused baseline from any other kind, even one whose tail would read as an entry", () => {
    const entry = '{"omitted":0,"shown":["a"]}';
    for (const kind of ["proof:distill-baseline-unproven:baseline-not-rerun", entry, `${"x".repeat(PREFIX.length)}${entry}`]) {
      expect(parseRedBaselineFailureKind(kind)).toBeNull();
      expect(redBeforeOf([kind])).toBeNull();
    }
    expect(redBeforeOf([])).toBeNull();
  });

  it("names at most twenty files, on one line, and counts the rest", () => {
    const files = Array.from({ length: 22 }, (_, index) => `t${index}.test.ts`);
    expect(nameRedFiles(files)).toBe(`${files.slice(0, 20).join(", ")} and 2 more`);
    expect(nameRedFiles(["a\nb"])).toBe("a b");
  });
});
