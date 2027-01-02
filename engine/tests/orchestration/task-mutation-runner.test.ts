/**
 * The Task mutation check's shells (ADR-0071):
 * - `runFileMutants`, the sequencing policy over one file, with a scripted
 *   runner port and clock: baseline first, mutants in plan order, and no
 *   launch the deadline cannot hold;
 * - the record store: what is written is what is read, absence is `not-run`,
 *   and anything else is a named failure;
 * - `runTaskMutationCheck` and `helper mutation-check` over a real repository
 *   whose runner really executes the Task's tests: survivors, a clean run, an
 *   untested file, a red baseline, and that the real workspace is only read.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { applyMutant, MUTANT_CAP_PER_CHANGE, MUTANT_CAP_PER_TASK, taskMutants } from "../../src/core/owner-verification/mutation-plan";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import type { FileRunner } from "../../src/core/verification-manifest";
import {
  KILLING_TEST,
  mutantsByFile,
  recordedTaskMutation,
  taskMutationDuty,
  taskMutationMutants,
  taskMutationUnavailable,
  type FileMutants,
  type OwedTaskMutation,
  type TaskMutationResult,
} from "../../src/core/task-mutation-check";
import { createMutationCheckHandler, type MutationCheckPorts } from "../../src/handlers/helpers/mutation-check";
import { PRODUCTION_STOP_CHECK_PORTS } from "../../src/handlers/subagent-stop/acceptance-stop-check";
import type { DirectTests } from "../../src/orchestration/direct-test-stage";
import { runOnce, type ExecuteMatrixTest, type RunTaskFile } from "../../src/orchestration/mutation-run-steps";
import type { OwnerVariant } from "../../src/orchestration/owner-mutation-workspace";
import {
  observeTaskMutation,
  observeTaskMutationDigest,
  readTaskMutationRecord,
  taskMutationRecordPath,
  writeTaskMutationRecord,
} from "../../src/orchestration/task-mutation-record";
import { admitQuickTests, runChangedLineMutation, runFileMutants, runFileMutantsQuickFirst, runTaskMutationCheck, type ChangedLineAnswer, type ChangedLineMutation, type MutationOrder, type TaskMutationBudget } from "../../src/orchestration/task-mutation-runner";
import { taskIdFileSegment } from "../../src/orchestration/task-record-file";
import type { HookResult } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { gitResult } from "../fixtures/git-repository";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { junitReport, mutationManifest, talliedResult, type JunitCase } from "../fixtures/task-mutation";
import { RUN_ROOT } from "../fixtures/mocha-report";
import {
  cleanupTaskMutationRepos,
  GUARDED_IMPL,
  LEDGER,
  ledgerRunner,
  ledgerTestText,
  taskMutationRepo,
  type TaskMutationRepo,
  type TaskMutationRepoOptions,
} from "../fixtures/task-mutation-repo";
import { TASK_RECORD_CHECK_DEADLINE_MS, TASK_RECORD_NOT_RUN } from "../../src/core/task-record";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  cleanupTaskMutationRepos();
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
});

function tempDir(): string {
  const directory = canonicalTempDir("loom-task-mutation-records-");
  temporary.push(directory);
  return directory;
}

// --- runFileMutants ---

const NO_CONTRACTS = emptyAcceptanceExpectation(1);
const TEST_FILE = "src/ledger.test.ts";
const SOURCE = [
  "export function debit(balance: number, amount: number): number {",
  "  if (amount <= 0) throw new RangeError();",
  "  if (amount > balance) return balance;",
  "  return balance - amount;",
  "}",
  "",
].join("\n");

/** Every mutant of `SOURCE`'s body, as one file's plan. */
function sourceMutants(): FileMutants {
  const planned = taskMutants([{ path: "src/ledger.ts", text: SOURCE, changedLines: new Set([2, 3, 4]) }], MUTANT_CAP_PER_TASK);
  if (!planned.ok) throw new Error("the fixture source parses");
  const [file] = mutantsByFile(planned.value.mutants);
  if (file === undefined) throw new Error("the fixture source holds mutation sites");
  return file;
}

const FILE = sourceMutants();
const passing: JunitCase = { file: TEST_FILE, name: "debits", outcome: "passed" };
const failing: JunitCase = { file: TEST_FILE, name: "refuses zero", outcome: "failed" };
const reported = (cases: readonly JunitCase[]): Extract<MatrixTestRun, { kind: "exited" }> =>
  ({ kind: "exited", exitCode: cases.some(({ outcome }) => outcome === "failed") ? 1 : 0, signal: null, report: { kind: "produced", bytes: junitReport(cases), runRoot: RUN_ROOT } });
const GREEN = reported([passing]);
const KILLED = reported([passing, failing]);
/** What a test file that cannot be loaded leaves: one failing testcase named after the file. */
const BROKEN = reported([{ file: TEST_FILE, name: TEST_FILE, outcome: "failed" }]);
const TIMED_OUT: MatrixTestRun = { kind: "timed-out", elapsedMs: 1_000 };
const NO_REPORT: MatrixTestRun = { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } };
/** Every reported test passed, and the runner still exited as failed. */
const CRASHED: MatrixTestRun = { ...GREEN, exitCode: 1 };

/** A runner port that answers each launch from `answer` and records the variant and the limit it was given; each launch takes `msPerRun`. */
function scripted(answer: (variant: OwnerVariant, launch: number) => MatrixTestRun, msPerRun = 0) {
  const variants: OwnerVariant[] = [];
  const limits: number[] = [];
  const clock = { ms: 0 };
  const run = async (variant: OwnerVariant, limitMs: number): Promise<MatrixTestRun> => {
    variants.push(variant);
    limits.push(limitMs);
    clock.ms += msPerRun;
    return answer(variant, variants.length - 1);
  };
  const budget = (deadlineMs: number, longestRunMs: number): TaskMutationBudget => ({ deadlineMs, now: () => clock.ms, longestRunMs });
  return { run, variants, limits, budget };
}

const AMPLE = (port: ReturnType<typeof scripted>): TaskMutationBudget => port.budget(TASK_RECORD_CHECK_DEADLINE_MS, 1_000);

describe("runFileMutantsQuickFirst", () => {
  const [first, ...others] = FILE.mutants;
  const isFirst = (variant: OwnerVariant): boolean => variant.kind === "mutant" && variant.text === applyMutant(SOURCE, first);
  const killsAll = () => scripted((variant) => variant.kind === "baseline" ? GREEN : KILLED);
  const killsNone = () => scripted(() => GREEN);
  type Port = ReturnType<typeof scripted>;
  const quickFirst = (quick: readonly Port[], affected: Port, budget = AMPLE(affected)) =>
    runFileMutantsQuickFirst({ quick: quick.map(({ run }, index) => ({ path: `q${index}`, run, limitMs: budget.longestRunMs })), affected: affected.run }, FILE, SOURCE, NO_CONTRACTS, budget);
  const ALL_KILLED = { ok: true, value: FILE.mutants.map((mutant) => ({ mutant, outcome: "killed" })) };

  it("asks the wide run only about the mutants every quick run lets live", async () => {
    const quick = scripted((variant) => isFirst(variant) ? KILLED : GREEN);
    const wide = killsAll();
    expect(await quickFirst([quick], wide)).toMatchObject(ALL_KILLED);
    expect(quick.variants).toHaveLength(FILE.mutants.length);
    expect(wide.variants).toEqual([{ kind: "baseline" }, ...others.map((mutant) => ({ kind: "mutant", text: applyMutant(SOURCE, mutant) }))]);
  });

  it("never launches the wide run once every mutant is killed, and tries the last killer first", async () => {
    const [idle, killer, wide] = [killsNone(), killsAll(), killsNone()];
    expect(await quickFirst([idle, killer], wide)).toMatchObject(ALL_KILLED);
    expect(wide.variants).toEqual([]);
    expect(idle.variants).toHaveLength(1);
    expect(killer.variants).toHaveLength(FILE.mutants.length);
  });

  it("loom#469: a mutant that makes the runner exit as failed is no evidence, keeps how it exited, and the next one is still judged", async () => {
    const wide = scripted((variant) => variant.kind === "baseline" ? GREEN : isFirst(variant) ? CRASHED : KILLED);
    expect(await quickFirst([], wide)).toMatchObject({ ok: true, value: [{ mutant: first, outcome: "invalid", exit: "the runner exited with code 1 and signal null" },...others.map((mutant) => ({ mutant, outcome: "killed" }))] });
  });

  it("loom#469: an unmutated run that exits as failed ends the check and says why, and no mutant is run", async () => {
    const wide = scripted(() => CRASHED);
    expect(await quickFirst([], wide)).toEqual({ ok: false, error: { judged: [], letLive: [], reason:
      "the unmutated run of src/ledger.ts could not be observed: no reported test failed, but the runner exited with code 1 and signal null, so one may be missing from the report" } });
    expect(wide.variants).toEqual([{ kind: "baseline" }]);
  });

  it.each<[string, MatrixTestRun]>([["gives no report", NO_REPORT], ["runs nothing", reported([])], ["lets it live", GREEN], ["exits as failed", CRASHED]])(
    "settles nothing by a quick run that %s", async (_label, answer) => {
      expect(await quickFirst([scripted(() => answer)], killsNone()))
        .toEqual(await runFileMutants(killsNone().run, FILE, SOURCE, NO_CONTRACTS, AMPLE(killsNone())));
    });

  it("settles a mutant that breaks a quick test's collection as invalid, without the wide run", async () => {
    const wide = killsNone();
    expect(await quickFirst([scripted(() => BROKEN)], wide)).toEqual({ ok: true, value: FILE.mutants.map((mutant) => ({ mutant, outcome: "invalid", exit: null })) });
    expect(wide.variants).toEqual([]);
  });

  it("still counts it as killed when another quick test kills it, whichever is asked first", async () => {
    const breaks = () => scripted(() => BROKEN);
    expect(await quickFirst([breaks(), killsAll()], killsNone())).toMatchObject(ALL_KILLED);
    expect(await quickFirst([killsAll(), breaks()], killsNone())).toMatchObject(ALL_KILLED);
    expect(await quickFirst([breaks(), killsNone()], killsNone())).toMatchObject({ ok: true, value: FILE.mutants.map(() => ({ outcome: "invalid" })) });
  });

  it("leaves a mutant open when time runs out before every quick test was asked about it", async () => {
    const [breaks, unasked, wide] = [scripted(() => BROKEN, 600), killsAll(), killsNone()];
    expect(await quickFirst([breaks, unasked], wide, breaks.budget(1_000, 500))).toMatchObject({ ok: false, error: { reason: expect.stringContaining("cannot hold another run"), judged: [] } });
    expect([breaks.variants.length, unasked.variants, wide.variants]).toEqual([1, [], []]);
  });

  it("property: quick runs change what a verdict costs, and never whether a mutant survives", async () => {
    const answer = fc.constantFrom("kills", "breaks", "lives");
    const answers = fc.array(fc.array(answer, { minLength: FILE.mutants.length, maxLength: FILE.mutants.length }), { maxLength: 4 });
    const RUNS: Readonly<Record<string, MatrixTestRun>> = { kills: KILLED, breaks: BROKEN, lives: GREEN };
    const port = (row: readonly string[]) => scripted((variant) => {
      const index = FILE.mutants.findIndex((mutant) => variant.kind === "mutant" && variant.text === applyMutant(SOURCE, mutant));
      return RUNS[row[index] ?? "lives"] ?? GREEN;
    });
    await fc.assert(fc.asyncProperty(answers, async (rows) => {
      // The affected run holds every quick test, so it kills what one of them kills, and else breaks where one of them breaks.
      const wide = FILE.mutants.map((_mutant, index) => ["kills", "breaks"].find((said) => rows.some((row) => row[index] === said)) ?? "lives");
      // Alone, that run names no killer; every outcome is the same.
      const outcomes = async (quick: readonly Port[]) => {
        const ran = await quickFirst(quick, port(wide));
        if (!ran.ok) throw new Error(ran.error.reason);
        return ran.value.map(({ mutant, outcome }) => ({ mutant, outcome }));
      };
      expect(await outcomes(rows.map(port))).toEqual(await outcomes([]));
    }));
  });

  it("launches no quick run the deadline cannot hold, and decides nothing without a wide answer", async () => {
    const [quick, wide] = [killsAll(), killsAll()];
    expect(await quickFirst([quick], wide, wide.budget(999, 1_000))).toMatchObject({ ok: false, error: { reason: expect.stringContaining("cannot hold another run"), judged: [] } });
    expect([...quick.variants, ...wide.variants]).toEqual([]);
    expect(await quickFirst([killsNone()], scripted(() => TIMED_OUT))).toMatchObject({ ok: false, error: { reason: expect.stringContaining("exceeded its time limit"), judged: [] } });
  });

  it("keeps what the quick runs killed and what the wide run judged when it stops, in plan order", async () => {
    const [last] = FILE.mutants.slice(-1);
    if (last === undefined) throw new Error("the fixture file holds mutants");
    const quick = scripted((variant) => variant.kind === "mutant" && variant.text === applyMutant(SOURCE, last) ? KILLED : GREEN);
    // The wide run answers its baseline and one mutant; the next leaves no report.
    const wide = scripted((_variant, launch) => launch < 2 ? GREEN : NO_REPORT);
    expect(await quickFirst([quick], wide)).toEqual({ ok: false, error: {
      reason: expect.stringContaining("a mutant run of src/ledger.ts could not be observed"),
      judged: [{ mutant: first, outcome: "survived" }, { mutant: last, outcome: "killed", by: "q0" }],
      // The wide run judged the first one, so the quick runs' word on it is no longer the last.
      letLive: others.filter((mutant) => mutant !== last),
    } });
  });

  it.each<[string, MatrixTestRun]>([["gives no report", NO_REPORT], ["runs nothing", reported([])], ["exits as failed", CRASHED]])(
    "never names a mutant as let live on the word of a quick run that %s, and still counts one another breaks on as invalid", async (_label, answer) => {
      const unsure = () => scripted(() => answer);
      const [breaks, unseen] = [() => scripted(() => BROKEN), scripted(() => TIMED_OUT)];
      expect(await quickFirst([killsNone(), unsure(), killsNone()], unseen)).toMatchObject({ ok: false, error: { judged: [], letLive: [] } });
      expect(await quickFirst([breaks(), unsure()], unseen)).toMatchObject({ ok: true, value: FILE.mutants.map(() => ({ outcome: "invalid" })) });
    });

  it("names a mutant as let live only when every quick run was asked about it", async () => {
    const unseen = () => scripted(() => TIMED_OUT);
    expect(await quickFirst([killsNone(), killsNone()], unseen())).toMatchObject({ ok: false, error: { judged: [], letLive: FILE.mutants } });
    expect(await quickFirst([], unseen())).toMatchObject({ ok: false, error: { letLive: [] } });
    // Two runs ask about the first mutant; then the time left holds only one more.
    const [slow, second] = [scripted(() => GREEN, 500), killsNone()];
    expect(await quickFirst([slow, second], unseen(), slow.budget(1_500, 1_000))).toMatchObject({ ok: false, error: { letLive: [first] } });
    expect([slow.variants.length, second.variants.length]).toEqual([2, 1]);
  });

  it("asks the direct tests about exactly what the quick runs left open, and the wide run about the rest", async () => {
    const [direct, ...rest] = others;
    if (direct === undefined) throw new Error("the fixture file holds several mutants");
    const quick = scripted((variant) => isFirst(variant) ? KILLED : GREEN);
    const asked: unknown[] = [];
    const wide = scripted(() => TIMED_OUT);
    const answer = await runFileMutantsQuickFirst({
      quick: [{ path: "changed.test.ts", run: quick.run, limitMs: 1_000 }], affected: wide.run,
      direct: async (open) => { asked.push(open); return new Map([[direct, "direct.test.ts"]]); },
    }, FILE, SOURCE, NO_CONTRACTS, AMPLE(wide));
    expect(asked).toEqual([{ path: FILE.path, mutants: others }]);
    expect(answer).toMatchObject({ ok: false, error: {
      judged: [{ mutant: first, outcome: "killed", by: "changed.test.ts" }, { mutant: direct, outcome: "killed", by: "direct.test.ts" }],
      letLive: rest,
    } });
  });

  it("asks no direct test once the quick runs settled every mutant", async () => {
    const wide = killsNone();
    await runFileMutantsQuickFirst({ quick: [{ path: "q", run: killsAll().run, limitMs: 1_000 }], affected: wide.run, direct: () => { throw new Error("not needed"); } }, FILE, SOURCE, NO_CONTRACTS, AMPLE(wide));
    expect(wide.variants).toEqual([]);
  });

  it.each<[string, RunTaskFile | null, string]>([
    ["throws", async () => { throw new Error("the disk is full"); }, "the check failed while it ran: the disk is full"],
    ["may not be asked any more", null, "src/ledger.ts got no affected run after that"],
  ])("keeps what the shorter runs killed when the wide run %s", async (_how, affected, reason) => {
    const quick = scripted((variant) => isFirst(variant) ? KILLED : GREEN);
    expect(await runFileMutantsQuickFirst({ quick: [{ path: "q", run: quick.run, limitMs: 1_000 }], affected }, FILE, SOURCE, NO_CONTRACTS, AMPLE(quick)))
      .toEqual({ ok: false, error: { reason, judged: [{ mutant: first, outcome: "killed", by: "q" }], letLive: others } });
  });

  it("keeps what the quick runs settled, and let live, before one of them throws, and asks nobody else about the file", async () => {
    const [second, third] = others;
    if (second === undefined || third === undefined) throw new Error("the fixture file holds several mutants");
    // It kills the first mutant, lets the second live and throws over the third.
    const quick = scripted((_variant, launch) => {
      if (launch === 2) throw new Error("the disk is full");
      return launch === 0 ? KILLED : GREEN;
    });
    const wide = killsAll();
    const answer = await runFileMutantsQuickFirst({
      quick: [{ path: "q", run: quick.run, limitMs: 1_000 }], affected: wide.run, direct: () => { throw new Error("not asked"); },
    }, FILE, SOURCE, NO_CONTRACTS, AMPLE(wide));
    expect(answer).toEqual({ ok: false, error: {
      reason: "the check failed while it ran: the disk is full", judged: [{ mutant: first, outcome: "killed", by: "q" }], letLive: [second],
    } });
    expect([quick.variants.length, wide.variants]).toEqual([3, []]);
  });

  it("keeps the mutants judged before the deadline", async () => {
    const port = scripted((variant) => variant.kind === "baseline" ? GREEN : KILLED, 1_000);
    expect(await runFileMutants(port.run, FILE, SOURCE, NO_CONTRACTS, port.budget(4_000, 1_000))).toEqual({ ok: false, error: {
      reason: expect.stringContaining("cannot hold another run"),
      // The affected run names no test.
      judged: FILE.mutants.slice(0, 3).map((mutant) => ({ mutant, outcome: "killed", by: null })),
      letLive: [],
    } });
  });
});

describe("the limits runs get (ADR-0172)", () => {
  const kills = (msPerRun: number) => scripted((variant) => variant.kind === "baseline" ? GREEN : KILLED, msPerRun);
  const judge = (port: ReturnType<typeof scripted>, budget: TaskMutationBudget) => runFileMutants(port.run, FILE, SOURCE, NO_CONTRACTS, budget);
  const eachMutant = (limitMs: number): readonly number[] => FILE.mutants.map(() => limitMs);

  it("gives the unmutated run the runner's own limit, and each mutant three times what that run took", async () => {
    const port = kills(15_000);
    expect((await judge(port, port.budget(10_000_000, 240_000))).ok).toBe(true);
    expect(port.limits).toEqual([240_000, ...eachMutant(45_000)]);
  });

  it("cuts the unmutated run, and no mutant's, to what the deadline leaves", async () => {
    const port = kills(20_000);
    const ran = await judge(port, port.budget(100_000, 240_000));
    // 20 s of 100 s went to the unmutated run; a mutant needs 60 s, so two fit and the third does not.
    expect(port.limits).toEqual([100_000, 60_000, 60_000]);
    expect(ran).toMatchObject({ ok: false, error: { reason: "its deadline cannot hold another run (40000 ms left, it needs 60000 ms)" } });
  });

  it("says the deadline stopped an unmutated run it had cut, and not one the runner's own limit stopped", async () => {
    const reasonWithin = async (deadlineMs: number) => {
      const port = scripted(() => TIMED_OUT);
      return judge(port, port.budget(deadlineMs, 240_000));
    };
    expect(await reasonWithin(100_000)).toMatchObject({ ok: false, error: { reason: expect.stringContaining("the check's own deadline left it no more") } });
    expect(await reasonWithin(240_000)).toMatchObject({ ok: false, error: { reason: expect.stringMatching(/exceeded its time limit after 1000 ms$/) } });
  });

  it("starts no unmutated run with less than the shortest limit left, and says how much is left", async () => {
    const [late, just] = [kills(1), kills(1)];
    expect(await judge(late, late.budget(29_999, 240_000)))
      .toEqual({ ok: false, error: { reason: "its deadline cannot hold another run (29999 ms left, it needs 30000 ms)", judged: [], letLive: [] } });
    await judge(just, just.budget(30_000, 240_000));
    expect([late.limits, just.limits]).toEqual([[], [30_000]]);
  });

  it("asks a quick test under that test's own limit, once a first run without it has built the worktree", async () => {
    const [quick, wide] = [kills(1), kills(1)];
    await runFileMutantsQuickFirst({ quick: [{ path: "q", run: quick.run, limitMs: 31_000 }], affected: wide.run }, FILE, SOURCE, NO_CONTRACTS, wide.budget(10_000_000, 240_000));
    expect(quick.limits).toEqual([240_000, ...eachMutant(31_000).slice(1)]);
    const tight = kills(1);
    await runFileMutantsQuickFirst({ quick: [{ path: "q", run: tight.run, limitMs: 31_000 }], affected: tight.run }, FILE, SOURCE, NO_CONTRACTS, tight.budget(239_999, 240_000));
    expect(tight.limits[0]).toBe(239_999);
  });

  it("hands an admitted quick test what it took alone", async () => {
    let clock = 0;
    const admitted = await admitQuickTests(
      [{ path: "a", use: (unmutatedMs: number) => unmutatedMs, runAlone: async () => { clock += 700; return GREEN; } }],
      NO_CONTRACTS, { limitMs: 1_000, togetherMs: 1_500, untilMs: 60_000, now: () => clock });
    expect(admitted).toEqual({ admitted: [700], leftOut: [] });
  });
});

describe("admitQuickTests", () => {
  /** A test left out by what it did, and one that only time kept out. */
  const refused = (path: string, reason: unknown) => ({ path, reason, deferred: false });
  const deferred = (path: string, reason: unknown) => ({ path, reason, deferred: true });
  /** Candidates that each need `ms` of one shared clock and then leave `run`; one still running at its limit is stopped there. `untilMs` counts from the start. */
  const admit = async (tests: readonly Readonly<{ path: string; ms: number; run?: MatrixTestRun }>[], limitMs = 1_000, untilMs = 60_000) => {
    const start = 1_000_000;
    let clock = start;
    const tried: (readonly [string, number])[] = [];
    const result = await admitQuickTests(tests.map(({ path, ms, run = GREEN }) => ({
      path, use: () => path, runAlone: async (allowedMs) => {
        tried.push([path, allowedMs]);
        clock += Math.min(ms, allowedMs);
        return ms > allowedMs ? { kind: "timed-out", elapsedMs: allowedMs } : run;
      },
    })), NO_CONTRACTS, { limitMs, togetherMs: 1_500, untilMs: start + untilMs, now: () => clock });
    return { ...result, tried, elapsedMs: clock - start };
  };

  it("admits only tests that pass alone, fastest first, and says why each other one is not", async () => {
    expect(await admit([
      { path: "slow", ms: 500 }, { path: "red", ms: 1, run: KILLED }, { path: "empty", ms: 1, run: reported([]) }, { path: "unread", ms: 1, run: NO_REPORT }, { path: "late", ms: 1_001 }, { path: "fast", ms: 10 },
    ])).toMatchObject({
      admitted: ["fast", "slow"],
      leftOut: [
        refused("red", "fails alone"), refused("empty", "runs no test alone"), refused("unread", expect.stringContaining("report")), refused("late", "still running alone after 1000 ms"),
      ],
    });
  });

  it("admits no more than fit together", async () => {
    expect(await admit([{ path: "a", ms: 900 }, { path: "b", ms: 500 }, { path: "c", ms: 950 }, { path: "d", ms: 100 }]))
      .toMatchObject({ admitted: ["d", "b", "a"], leftOut: [deferred("c", "faster ones fill the 1500 ms")] });
  });

  it("tries each test briefly before it gives any the whole limit, so slow ones cannot keep a fast one from being tried", async () => {
    const slow = ["s1", "s2", "s3"].map((path) => ({ path, ms: 5_000 }));
    // One after another at the whole limit, the slow three would leave no time for the fast one.
    expect(await admit([...slow, { path: "fast", ms: 50 }], 1_000, 3_000)).toEqual({
      admitted: ["fast"],
      leftOut: [
        deferred("s3", "still running alone after 167 ms, and no time to try it longer"), refused("s1", "still running alone after 1000 ms"), refused("s2", "still running alone after 1000 ms"),
      ],
      tried: [["s1", 167], ["s2", 167], ["s3", 167], ["fast", 167], ["s1", 1_000], ["s2", 1_000]],
      elapsedMs: 2_551,
    });
  });

  it("goes on after half the time with the tests it had not reached, and then with those that were too slow", async () => {
    const slow = ["s1", "s2", "s3", "s4", "s5", "s6"].map((path) => ({ path, ms: 5_000 }));
    const short = slow.map(({ path }) => [path, 100]);
    // Six short trials fill the first 600 ms exactly, so the fast test is first met with the whole limit, before any slow one is.
    const { tried, admitted } = await admit([...slow, { path: "fast", ms: 50 }], 600, 1_200);
    expect({ tried, admitted }).toEqual({ tried: [...short, ["fast", 600]], admitted: ["fast"] });
    // One millisecond less in that half, and the sixth slow test is not reached either.
    expect((await admit([...slow, { path: "fast", ms: 50 }], 600, 1_198)).tried).toEqual([...short.slice(0, 5), ["s6", 600]]);
  });

  it("tries none once the time left cannot hold it", async () => {
    const [a, b] = [{ path: "a", ms: 600 }, { path: "b", ms: 100 }];
    // At 333 ms the first round, which ends halfway, cannot hold its 167 ms limit; at 334 ms it holds one trial. Neither leaves room for the whole limit.
    expect(await admit([a, b], 1_000, 333)).toEqual({ admitted: [], leftOut: [deferred("a", "no time to try it alone"), deferred("b", "no time to try it alone")], tried: [], elapsedMs: 0 });
    expect(await admit([a, b], 1_000, 334)).toMatchObject({ tried: [["a", 167]], leftOut: [deferred("b", "no time to try it alone"), deferred("a", "still running alone after 167 ms, and no time to try it longer")] });
  });

  it("property: the trials never outlast the time they are given, and each test is admitted or said why not", async () => {
    const tests = fc.array(fc.integer({ min: 1, max: 3_000 }), { maxLength: 12 }).map((all) => all.map((ms, index) => ({ path: `t${index}`, ms })));
    await fc.assert(fc.asyncProperty(tests, fc.integer({ min: 6, max: 2_000 }), fc.integer({ min: 0, max: 10_000 }), async (candidates, limitMs, untilMs) => {
      const { admitted, leftOut, tried, elapsedMs } = await admit(candidates, limitMs, untilMs);
      expect(elapsedMs).toBeLessThanOrEqual(untilMs);
      expect([...admitted, ...leftOut.map(({ path }) => path)].toSorted()).toEqual(candidates.map(({ path }) => path).toSorted());
      expect(tried.every(([, allowedMs]) => allowedMs <= limitMs)).toBe(true);
    }));
  });
});

// --- The record store ---

describe("the Task mutation record store", () => {
  const repo = (options: TaskMutationRepoOptions = { tests: "strong" }): Readonly<{ at: TaskMutationRepo; duty: OwedTaskMutation }> => {
    const at = taskMutationRepo(options);
    const duty = taskMutationDuty(at.graph, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error(`the fixture Task owes the check, but is ${duty.reason}`);
    return { at, duty };
  };
  const CLEAN: TaskMutationResult = talliedResult({ killed: 3, candidates: 3 });

  it("reads back the record it wrote, and replaces an earlier one, leaving no staged file", () => {
    const { at, duty } = repo();
    const directory = tempDir();
    const digest = observeTaskMutationDigest(at.root, duty);
    if (!digest.ok) throw new Error(digest.error);
    const first = recordedTaskMutation(LEDGER.taskId, digest.value, taskMutationUnavailable("the unmutated tests fail"));
    const second = recordedTaskMutation(LEDGER.taskId, digest.value, CLEAN);
    expect(writeTaskMutationRecord(at.root, first, directory)).toEqual({ ok: true, value: taskMutationRecordPath(at.root, LEDGER.taskId, directory) });
    expect(readTaskMutationRecord(at.root, LEDGER.taskId, directory)).toEqual({ ok: true, value: first });
    expect(writeTaskMutationRecord(at.root, second, directory).ok).toBe(true);
    expect(readTaskMutationRecord(at.root, LEDGER.taskId, directory)).toEqual({ ok: true, value: second });
    expect(readdirSync(directory)).toHaveLength(1);
  });

  it("reads no file, and a directory that does not exist, as a check that never ran", () => {
    const { at } = repo();
    expect(readTaskMutationRecord(at.root, LEDGER.taskId, tempDir())).toEqual({ ok: true, value: TASK_RECORD_NOT_RUN });
    expect(readTaskMutationRecord(at.root, LEDGER.taskId, join(tempDir(), "missing"))).toEqual({ ok: true, value: TASK_RECORD_NOT_RUN });
  });

  it("keeps one record per repository and Task, under a name that holds no path separator", () => {
    const [left, right] = [repo().at, repo().at];
    const directory = tempDir();
    const paths = [
      taskMutationRecordPath(left.root, "T1", directory),
      taskMutationRecordPath(left.root, "T2", directory),
      taskMutationRecordPath(right.root, "T1", directory),
      taskMutationRecordPath(left.root, "../T1", directory),
      taskMutationRecordPath(left.root, "T 1", directory),
      taskMutationRecordPath(left.root, "T_1", directory),
      taskMutationRecordPath(left.root, "T_201", directory),
    ];
    expect(new Set(paths).size).toBe(paths.length);
    for (const path of paths) expect(path.slice(directory.length + 1)).toMatch(/^task-mutation\.[0-9a-f]{16}\.[A-Za-z0-9_-]+\.json$/);
  });

  it("keeps an ordinary Task id readable in its file name", () => {
    expect(taskIdFileSegment("T12")).toBe("T12");
    expect(taskIdFileSegment("wave-2-T3")).toBe("wave-2-T3");
    expect(taskIdFileSegment("T 1")).toBe("T_201");
    expect(taskIdFileSegment("T_1")).toBe("T_5f1");
  });

  it("escapes each UTF-8 byte of a multi-byte character, and only those", () => {
    expect(taskIdFileSegment("Té")).toBe("T_c3_a9");
    expect(taskIdFileSegment("T😀1")).toBe("T_f0_9f_98_801");
  });

  it("property: two distinct Task ids never share a record file name, and none holds a separator", () => {
    const id = fc.string({ unit: fc.constantFrom("T", "1", "_", " ", "-", "/", ".", "é", "2", "f"), minLength: 1, maxLength: 8 });
    fc.assert(fc.property(id, id, (left, right) => {
      expect(taskIdFileSegment(left) === taskIdFileSegment(right)).toBe(left === right);
      expect(taskIdFileSegment(left)).toMatch(/^[A-Za-z0-9_-]+$/);
    }));
  });

  it.each([
    ["text that is not JSON", "{ nope", /is not JSON/],
    ["a document that is no record", JSON.stringify({ schemaVersion: 1 }), /taskMutationRecord lacks/],
  ])("refuses %s, naming the file", (_label, text, reason) => {
    const { at } = repo();
    const directory = tempDir();
    const path = taskMutationRecordPath(at.root, LEDGER.taskId, directory);
    writeFileSync(path, text);
    const read = readTaskMutationRecord(at.root, LEDGER.taskId, directory);
    expect(read.ok ? "" : read.error).toMatch(reason);
    expect(read.ok ? "" : read.error).toContain(path);
  });

  it("returns a failed write as data when its directory cannot be made", () => {
    const { at, duty } = repo();
    const blocked = join(tempDir(), "not-a-directory");
    writeFileSync(blocked, "");
    const digest = observeTaskMutationDigest(at.root, duty);
    if (!digest.ok) throw new Error(digest.error);
    expect(writeTaskMutationRecord(at.root, recordedTaskMutation(LEDGER.taskId, digest.value, CLEAN), blocked).ok).toBe(false);
  });

  it("digests a declared file that is not there as absent, and moves when it appears", () => {
    const { at, duty } = repo({ tests: "none" });
    const without = observeTaskMutationDigest(at.root, duty);
    at.write(LEDGER.test, ledgerTestText("strong"));
    const withTest = observeTaskMutationDigest(at.root, duty);
    expect(without.ok && withTest.ok && without.value !== withTest.value).toBe(true);
  });

  it("observes a record of other bytes as stale, with the command that refreshes it", () => {
    const { at, duty } = repo();
    const directory = tempDir();
    const observe = observeTaskMutation(loomCommandsAt("/opt/loom"), () => directory);
    expect(observe(duty, at.root)).toMatchObject({ kind: "observed", standing: { kind: "not-run" } });
    const digest = observeTaskMutationDigest(at.root, duty);
    if (!digest.ok) throw new Error(digest.error);
    writeTaskMutationRecord(at.root, recordedTaskMutation(LEDGER.taskId, digest.value, CLEAN), directory);
    expect(observe(duty, at.root)).toEqual({
      kind: "observed",
      standing: { kind: "current", result: CLEAN },
      command: "bun --cwd=/ '/opt/loom/engine/src/cli.ts' helper mutation-check --task 'T1'",
    });
    at.write(LEDGER.impl, `${GUARDED_IMPL}// edited\n`);
    expect(observe(duty, at.root)).toMatchObject({ kind: "observed", standing: { kind: "stale" } });
  });
});

// --- The real run ---

/** Run `helper mutation-check` over `at` with the production runner; what it printed and returned. */
async function helper(
  at: TaskMutationRepo,
  args: readonly string[] = ["--task", LEDGER.taskId],
  overrides: Partial<MutationCheckPorts> = {},
): Promise<Readonly<{ result: HookResult; printed: string; records: string }>> {
  process.env.LOOM_STATE_PATH = at.statePath;
  const printed: string[] = [];
  const records = overrides.recordDirectory ?? tempDir();
  const handler = createMutationCheckHandler({
    write: (text) => { printed.push(text); },
    attemptRoot: PRODUCTION_STOP_CHECK_PORTS.attemptRoot,
    run: runTaskMutationCheck,
    now: () => Date.now(),
    ...overrides,
    recordDirectory: records,
  });
  return { result: await handler("", [...args]), printed: printed.join(""), records };
}

const standingOf = (at: TaskMutationRepo, records: string) => {
  const duty = taskMutationDuty(at.graph, LEDGER.taskId);
  if (duty.kind !== "owed") throw new Error("the fixture Task owes the check");
  const observation = observeTaskMutation(loomCommandsAt("/opt/loom"), () => records)(duty, at.root);
  return observation.kind === "observed" ? observation.standing : observation;
};

/** Mutate the change `at` holds with no Task named, as the Change Gate does, under what `overrides` sets. */
async function mutateChange(at: TaskMutationRepo, overrides: Partial<ChangedLineMutation> = {}, execute: ExecuteMatrixTest = runOnce): Promise<TaskMutationResult> {
  return (await answerChange(at, overrides, execute)).result;
}

/** `mutateChange`, with what the test files run alone said. */
function answerChange(at: TaskMutationRepo, overrides: Partial<ChangedLineMutation> = {}, execute: ExecuteMatrixTest = runOnce): Promise<ChangedLineAnswer> {
  const duty = taskMutationDuty(at.graph, LEDGER.taskId);
  if (duty.kind !== "owed" || duty.startSha === null) throw new Error("the fixture Task owes the check");
  return runChangedLineMutation({
    root: at.root, subject: "the change", base: duty.startSha, runners: duty.runners, mutable: duty.mutable, tests: duty.tests,
    expectation: NO_CONTRACTS, order: { kind: "affected-only" }, mutantCap: MUTANT_CAP_PER_TASK, longestRunMs: 30_000, budgetMs: 300_000, now: Date.now,
    ...overrides,
  }, execute);
}

/** The changed tests asked first, by the fixture's own runner unless another is named. */
const quickFirst = (quickLimitMs: number, fileRunner: FileRunner = ledgerRunner()): MutationOrder => ({ kind: "quick-tests-first", fileRunner, quickLimitMs, togetherMs: 60_000, direct: { found: [], trialLimitMs: 1, budgetMs: 0, perFile: 0 } });

describe("the tests that import the mutated file (ADR-0208)", () => {
  const DIRECT = "src/rules.test.mjs";
  /** A change whose own test is weak, beside an unchanged test that imports the ledger; and the order that may ask it. */
  const besides = (text: string, direct: Partial<DirectTests> = {}) => {
    const at = taskMutationRepo({ tests: "weak" });
    at.write(DIRECT, text);
    const order: MutationOrder = {
      kind: "quick-tests-first", fileRunner: ledgerRunner(), quickLimitMs: 20_000, togetherMs: 60_000,
      direct: { found: [{ path: DIRECT, tookMs: 5 }], trialLimitMs: 20_000, budgetMs: 300_000, perFile: 5, ...direct },
    };
    return { at, order };
  };
  /** Runs everything, and records which files each run was handed. */
  const recorded = () => {
    const runs: string[] = [];
    const execute: ExecuteMatrixTest = (workspace, command, variant) => { runs.push(command.args.slice(1).join(" ")); return runOnce(workspace, command, variant); };
    return { runs, execute };
  };
  const WIDE = `${LEDGER.impl} ${LEDGER.test}`;

  it("settles what the changed test lets live, names each killer, and never needs the affected run", async () => {
    const { at, order } = besides(ledgerTestText("strong"));
    const { runs, execute } = recorded();
    const { result, evidence } = await answerChange(at, { order }, execute);
    expect(result.kind).toBe("clean");
    expect(runs).not.toContain(WIDE);
    expect(evidence.notAsked).toEqual([]);
    expect(evidence.kills).toHaveLength(taskMutationMutants(result));
    expect(evidence.kills).toContainEqual({ by: DIRECT, mutant: expect.objectContaining({ line: 2, operator: "guard-removal" }) });
    // The changed test is asked first: what it kills carries its name.
    expect(new Set(evidence.kills.map(({ by }) => by))).toEqual(new Set([LEDGER.test, DIRECT]));
  });

  it.each([
    ["lets the mutant live", ledgerTestText("weak"), []],
    ["fails alone", ledgerTestText("red"), [`${DIRECT} (fails alone)`]],
  ])("changes no answer when the direct test %s", async (_how, text, notAsked) => {
    const { at, order } = besides(text);
    const { result, evidence } = await answerChange(at, { order });
    expect(result).toEqual(await mutateChange(at));
    expect(result.kind).toBe("survivors");
    expect(evidence.notAsked).toEqual(notAsked);
  });

  it("takes no time from the affected run: the step's clock stands still while the direct tests are asked", async () => {
    const { at, order } = besides(ledgerTestText("weak"));
    let ms = 0;
    // The step has 35 s; each run of the direct test takes 20 s, and every other run none.
    const execute: ExecuteMatrixTest = async (workspace, command, variant) => {
      if (command.args.includes(DIRECT)) ms += 20_000;
      return runOnce(workspace, command, variant);
    };
    expect((await answerChange(at, { order, budgetMs: 35_000, now: () => ms }, execute)).result.kind).toBe("survivors");
    expect(ms).toBeGreaterThan(35_000);
  });

  it("still names a killer, and who could not be asked, when the affected run gives no answer", async () => {
    const { at, order } = besides(ledgerTestText("strong"), { budgetMs: 1 });
    const { result, evidence } = await answerChange(at, { order }, (workspace, command, variant) =>
      command.args.includes(LEDGER.impl) ? Promise.resolve(NO_REPORT) : runOnce(workspace, command, variant));
    expect(result.kind).toBe("unavailable");
    expect(evidence.kills.every(({ by }) => by === LEDGER.test)).toBe(true);
    expect(evidence.kills.length).toBeGreaterThan(0);
    expect(evidence.notAsked).toEqual([`${DIRECT} (no time left to try it alone)`]);
  });
});

/** A comment only the tools file holds, so a mutant says which file it changes. */
const AUDITED = "// audited";

/** The ledger repository with `tools/` as a second toolchain, its tests strong and its runner working in `cwd`, and the change over both. */
function toolsBeside(tests: "weak" | "strong", cwd: "." | "tools") {
  const at = taskMutationRepo({ tests });
  const [impl, test, report] = ["tools/audit.mjs", "tools/audit.test.mjs", ".loom/completion-reports/tools.junit.xml"];
  at.write(impl, `${GUARDED_IMPL}${AUDITED}\n`);
  at.write(test, ledgerTestText("strong").replace("./ledger.mjs", "./audit.mjs"));
  const fromCwd = (path: string): string => posix.relative(cwd, path);
  at.write("tools/runner.mjs", readFileSync(join(at.root, LEDGER.runner), "utf8").replace(LEDGER.report, fromCwd(report)));
  const affectedRunner = {
    executable: "node", args: [fromCwd("tools/runner.mjs"), "{files}"], cwd, timeoutMs: 20_000, report: { kind: "required-file" as const, path: report },
  };
  const { toolchainRunners } = mutationManifest({ toolchains: [{ directory: "tools", testFileSuffixes: [".test.mjs"], affectedRunner }] });
  const toolchained: Partial<ChangedLineMutation> = {
    runners: { affectedRunner: ledgerRunner(), toolchainRunners }, mutable: [LEDGER.impl, impl], tests: [LEDGER.test, test],
    mutantCap: MUTANT_CAP_PER_CHANGE, longestRunMs: null, order: quickFirst(20_000),
  };
  return { at, impl, test, toolchained };
}

describe("helper mutation-check over a real repository", () => {
  it("names the guard a weak test leaves standing, with the test that kills it, and records the survivors", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const { result, printed, records } = await helper(at);
    expect(result).toEqual({ kind: "passthrough" });
    expect(printed).toMatch(/^Task mutation check for T1: \d+ of \d+ mutant\(s\) survived \(of \d+ site\(s\) on changed lines\)\.\n/);
    expect(printed).toContain(`- ${LEDGER.impl}:2:3 guard-removal: \`if (amount <= 0) throw new RangeError("amount must be positive");\` → \`;\``);
    expect(printed).toContain(`  killed by: ${KILLING_TEST["guard-removal"]}`);
    expect(printed).not.toContain("(no test ran for this file)");
    expect(standingOf(at, records)).toMatchObject({ kind: "current", result: { kind: "survivors" } });
  });

  it("is clean once the tests assert both sides of the guard, and stale again once a test changes", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const { printed, records } = await helper(at);
    expect(printed).toMatch(/^Task mutation check for T1: clean — your tests killed all \d+ mutant\(s\)/);
    expect(standingOf(at, records)).toMatchObject({ kind: "current", result: { kind: "clean" } });
    at.write(LEDGER.test, ledgerTestText("weak"));
    expect(standingOf(at, records)).toEqual({ kind: "stale" });
  });

  it("goes from survivors to clean when the missing tests are added and the check is run again", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const records = tempDir();
    expect((await helper(at, undefined, { recordDirectory: records })).printed).toContain("survived");
    at.write(LEDGER.test, ledgerTestText("strong"));
    expect(standingOf(at, records)).toEqual({ kind: "stale" });
    expect((await helper(at, undefined, { recordDirectory: records })).printed).toContain("clean");
    expect(standingOf(at, records)).toMatchObject({ kind: "current", result: { kind: "clean" } });
  });

  it("reports every mutant of a file no test ran for as a survivor, without running one", async () => {
    const at = taskMutationRepo({ tests: "none" });
    const { printed } = await helper(at);
    expect(printed).toContain("guard-removal");
    expect(printed.match(/\(no test ran for this file\)/g)?.length).toBeGreaterThan(0);
    expect(printed.match(/^- /gm)?.length).toBe(printed.match(/\(no test ran for this file\)/g)?.length);
  });

  it("is unavailable over a red baseline, names the failing test, and records a result that never blocks", async () => {
    const at = taskMutationRepo({ tests: "red" });
    const { result, printed, records } = await helper(at);
    expect(result).toEqual({ kind: "passthrough" });
    expect(printed).toContain(`Task mutation check for T1: unavailable — the unmutated tests of ${LEDGER.impl} fail ('debits' (${LEDGER.test}) — failed: the report names no exception)`);
    expect(printed).toContain("It did not decide and will not block your stop.");
    expect(printed).not.toContain("survived");
    expect(standingOf(at, records)).toMatchObject({ kind: "current", result: { kind: "unavailable" } });
  });

  it("only reads the real workspace: no file changes, no report is left, and its worktrees are removed", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const before = [LEDGER.impl, LEDGER.test, LEDGER.runner].map((path) => readFileSync(join(at.root, path), "utf8"));
    const state = readFileSync(at.statePath, "utf8");
    await helper(at);
    expect([LEDGER.impl, LEDGER.test, LEDGER.runner].map((path) => readFileSync(join(at.root, path), "utf8"))).toEqual(before);
    expect(readFileSync(at.statePath, "utf8")).toBe(state);
    expect(existsSync(join(at.root, LEDGER.report))).toBe(false);
    expect(at.worktrees()).toEqual([at.root]);
  });

  it("is unavailable for a Task with no start_sha: the lines it changed cannot be told", async () => {
    const { printed } = await helper(taskMutationRepo({ tests: "strong", startSha: "absent" }));
    expect(printed).toContain("unavailable — Task T1 records no start_sha");
  });

  it("is unavailable, and recorded as stale, when the Task's files change while it runs", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const run = async (): Promise<TaskMutationResult> => {
      at.write(LEDGER.impl, `${GUARDED_IMPL}// edited mid-run\n`);
      return talliedResult({ killed: 1, candidates: 1 });
    };
    const { printed, records } = await helper(at, undefined, { run });
    expect(printed).toContain("unavailable — the Task's files changed while the check ran");
    expect(standingOf(at, records)).toEqual({ kind: "stale" });
  });

  it("says a Task owes nothing when the operator switched the check off, and runs nothing", async () => {
    const run = async (): Promise<TaskMutationResult> => { throw new Error("unreachable"); };
    const { result, printed, records } = await helper(taskMutationRepo({ tests: "weak", taskMutationCheck: "off" }), undefined, { run });
    expect(result).toEqual({ kind: "passthrough" });
    expect(printed).toBe('Task mutation check for T1: not owed — the verification manifest sets taskMutationCheck to "off".\n');
    expect(readdirSync(records)).toEqual([]);
  });

  it.each<[string, readonly string[], RegExp]>([
    ["no --task", [], /mutation-check requires --task <task-id>/],
    ["an unknown argument", ["--task", "T1", "--force"], /unknown or unconsumed argument\(s\): --force/],
    ["a Task the TaskGraph does not hold", ["--task", "T9"], /Task T9 is not in the TaskGraph/],
  ])("refuses %s as an error, printing nothing", async (_label, args, message) => {
    const { result, printed } = await helper(taskMutationRepo({ tests: "strong" }), args);
    expect(result.kind).toBe("error");
    expect(result.kind === "error" ? result.message : "").toMatch(message);
    expect(printed).toBe("");
  });

  it("returns an unwritable record as an error that still carries the result", async () => {
    const blocked = join(tempDir(), "not-a-directory");
    writeFileSync(blocked, "");
    const run = async (): Promise<TaskMutationResult> => talliedResult({ killed: 2, candidates: 2 });
    const { result } = await helper(taskMutationRepo({ tests: "strong" }), undefined, { run, recordDirectory: blocked });
    expect(result.kind === "error" ? result.message : "").toMatch(/the record could not be written .*the result was:\nTask mutation check for T1: clean/s);
  });

  it("judges a change whose budget is shorter than the runner's own limit, as long as it holds a measured one (ADR-0172)", async () => {
    const within = (budgetMs: number) => mutateChange(taskMutationRepo({ tests: "weak" }), {
      order: quickFirst(1_000), longestRunMs: 200_000, budgetMs, now: () => 0,
    });
    expect((await within(100_000)).kind).toBe("survivors");
    expect(await within(29_999)).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/it needs 30000 ms\); judged 0 of \d+ mutant\(s\)$/) });
  });

  it("loom#322: runs each file's mutants with the runner that owns it, over that toolchain's tests, within that runner's own limit", async () => {
    const { at, impl, test, toolchained } = toolsBeside("weak", ".");
    const launched = new Set<string>();
    const overTools = new Set<string>();
    const result = await mutateChange(at, toolchained, (workspace, command, variant) => {
      if (variant.kind === "baseline") launched.add([...command.args, command.timeoutMs].join(" "));
      else if (variant.text.includes(AUDITED)) overTools.add(command.args[0] ?? "");
      return runOnce(workspace, command, variant);
    });
    // No quick test of the primary runner is asked about a mutant of the tools file.
    expect(overTools).toEqual(new Set(["tools/runner.mjs"]));
    // The strong tests kill every mutant of the tools file; only the ledger's weak test lets one live.
    expect(result.kind === "survivors" && new Set(result.survivors.map(({ path }) => path))).toEqual(new Set([LEDGER.impl]));
    // The quick trial asks the primary runner's own test alone.
    expect(launched).toEqual(new Set([
      `${LEDGER.runner} ${LEDGER.test} 3334`,
      `${LEDGER.runner} ${LEDGER.impl} ${LEDGER.test} 30000`,
      `tools/runner.mjs ${impl} ${test} 20000`,
    ]));
  });

  it("loom#322: judges the mutants of a toolchain whose runner works in its own directory", async () => {
    const { at, impl, toolchained } = toolsBeside("strong", "tools");
    const launched = new Set<string>();
    const result = await mutateChange(at, { ...toolchained, mutable: [impl], order: { kind: "affected-only" } }, (workspace, command, variant) => {
      launched.add([command.cwd, ...command.args].join(" "));
      return runOnce(workspace, command, variant);
    });
    expect(result.kind).toBe("clean");
    expect(taskMutationMutants(result)).toBeGreaterThan(0);
    expect(launched).toEqual(new Set(["tools runner.mjs audit.mjs audit.test.mjs"]));
  });

  it("is unavailable, naming the files, when the runner cannot be authorized to run over them", async () => {
    expect(await mutateChange(taskMutationRepo({ tests: "weak" }), { longestRunMs: 0 }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^the runner cannot run over src\/ledger\.mjs, src\/ledger\.test\.mjs: .+; judged 0 of \d+ mutant/) });
  });

  it("gives every launched command its limit: the trial, each mutant's measured one, and the runner's own for the worktree's first run and the unmutated one (ADR-0172)", async () => {
    const launched: (readonly [string, number])[] = [];
    const result = await mutateChange(taskMutationRepo({ tests: "weak" }), {
      order: quickFirst(20_000), longestRunMs: 240_000, now: () => 0,
    }, (workspace, command, variant) => { launched.push([variant.kind, command.timeoutMs]); return runOnce(workspace, command, variant); });
    expect(result.kind).toBe("survivors");
    const quick = taskMutationMutants(result);
    expect(launched.slice(0, 1 + quick)).toEqual([["baseline", 3_334], ["mutant", 240_000], ...Array.from({ length: quick - 1 }, () => ["mutant", 30_000])]);
    // The weak test lets the guard's removal live, so the wide run is asked too.
    const [unmutated, ...mutants] = launched.slice(1 + quick);
    expect(unmutated).toEqual(["baseline", 240_000]);
    expect(new Set(mutants.map(([kind, limitMs]) => `${kind} ${limitMs}`))).toEqual(new Set(["mutant 30000"]));
  });

  it("tries and asks the changed tests through the order's own runner, and only the wide run through the affected one", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const report = ".loom/completion-reports/one-file.junit.xml";
    const stale = join(tempDir(), "stale");
    at.write("scripts/one-file.mjs", readFileSync(join(at.root, LEDGER.runner), "utf8").replace(LEDGER.report, report)
      .replace("process.exit(", `writeFileSync(${JSON.stringify(stale)}, "", { flag: "a" });\nprocess.exit(`)
      .replace("mkdirSync(dirname(REPORT)", `if (existsSync(REPORT)) writeFileSync(${JSON.stringify(stale)}, "a report was there", { flag: "a" });\nmkdirSync(dirname(REPORT)`));
    const launched: (readonly string[])[] = [];
    const runner = ledgerRunner({ args: ["scripts/one-file.mjs", "{files}"], report: { kind: "required-file", path: report } });
    const result = await mutateChange(at, { order: quickFirst(20_000, runner) }, (workspace, command, variant) => {
      launched.push([variant.kind, ...command.args]);
      return runOnce(workspace, command, variant);
    });
    expect(result).toEqual(await mutateChange(at));
    const alone = ["scripts/one-file.mjs", LEDGER.test];
    const wide = [LEDGER.runner, LEDGER.impl, LEDGER.test];
    const quick = taskMutationMutants(result);
    expect(launched.slice(0, 2 + quick)).toEqual([["baseline", ...alone], ...Array.from({ length: quick }, () => ["mutant", ...alone]), ["baseline", ...wide]]);
    expect(new Set(launched.slice(2 + quick).map((run) => run.join(" ")))).toEqual(new Set([["mutant", ...wide].join(" ")]));
    // Its own report is cleared before each of its runs too.
    expect(readFileSync(stale, "utf8")).toBe("");
  });

  it.each([
    ["the quick limit", { quickLimitMs: 0, longestRunMs: 30_000 }],
    ["the longest run", { quickLimitMs: 20_000, longestRunMs: 0 }],
  ])("is unavailable, naming the test, when a quick test's command cannot be authorized within %s", async (_label, { quickLimitMs, longestRunMs }) => {
    expect(await mutateChange(taskMutationRepo({ tests: "weak" }), { order: quickFirst(quickLimitMs), longestRunMs }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^the runner cannot run over src\/ledger\.test\.mjs: /) });
  });

  it("is unavailable, naming the rule, for a changed file whose path no worktree can be asked for", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const path = "src/back\\slash.mjs";
    at.write(path, GUARDED_IMPL);
    expect(await mutateChange(at, { mutable: [path] }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^implementation file must use POSIX '\/' separators; judged 0 of/) });
  });

  it("asks no changed test that fails alone, so it cannot pass for one that kills", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    // It passes only beside the other test, as one that leans on another file's setup does.
    at.write("src/alone.test.mjs", 'export const cases = [{ name: "leans", run: () => { if (process.argv.length < 4) throw new Error("alone"); } }];\n');
    const tests = [LEDGER.test, "src/alone.test.mjs"];
    const affected = await mutateChange(at, { tests });
    expect(affected.kind).toBe("survivors");
    const order: MutationOrder = quickFirst(20_000);
    expect(await mutateChange(at, { tests, order })).toEqual(affected);
    let readings = 0;
    // Trying the two tests reads the clock five times after the start; then no run fits.
    const late = await mutateChange(at, { tests, order, now: () => { readings += 1; return readings <= 6 ? 0 : 300_000; } });
    expect(late).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("changed tests not asked first: src/alone.test.mjs (fails alone)") });
  });

  it("tries the test with the most changed lines first, not the longest one, and says which ones it had no time for", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const longTest = (name: string) => `export const cases = [{ name: "${name}", run: () => {} }];\n${"// a line the change leaves alone\n".repeat(200)}`;
    at.write("src/a.test.mjs", longTest("before"));
    gitResult(at.root, ["add", "src/a.test.mjs"]);
    gitResult(at.root, ["commit", "-qm", "a long test"]);
    const base = gitResult(at.root, ["rev-parse", "HEAD"]).stdout.trim();
    at.write("src/a.test.mjs", longTest("after"));
    let readings = 0;
    // The start, the trials' deadline and the first trial read the clock four times; then no trial fits.
    const now = () => { readings += 1; return readings <= 4 ? 0 : 300_000; };
    expect(await mutateChange(at, { base, tests: ["src/a.test.mjs", "src/gone.test.mjs", LEDGER.test], order: quickFirst(20_000), now }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringContaining("changed tests not asked first: src/a.test.mjs (no time to try it alone), src/gone.test.mjs (no time to try it alone)") });
  });

  it.each([LEDGER.impl, LEDGER.test])("is unavailable, naming the file, when the changed %s cannot be read", async (path) => {
    const at = taskMutationRepo({ tests: "strong" });
    chmodSync(join(at.root, path), 0o000);
    expect(await mutateChange(at, { order: quickFirst(20_000) }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringContaining(`${path} cannot be read: `) });
  });

  it("keeps the finished file's mutants when the next one's run breaks", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    at.write("src/audit.mjs", GUARDED_IMPL);
    const alone = await mutateChange(at);
    let readings = 0;
    // One reading at the start, two for the baseline, one per mutant: the next belongs to the second file.
    const finishedAt = 3 + taskMutationMutants(alone);
    const now = () => { readings += 1; if (readings > finishedAt) throw new Error("the clock broke"); return 0; };
    expect(await mutateChange(at, { mutable: [LEDGER.impl, "src/audit.mjs"], now, mutantCap: MUTANT_CAP_PER_CHANGE }))
      .toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^the check failed while it ran: the clock broke; judged [1-9]\d* of \d+ mutant\(s\); survived: src\/ledger\.mjs:2:3 guard-removal/) });
  });

  /** Make `at`'s runner, when `when` holds, leave its worktree unremovable (a file in a directory nobody may write to) and do `then`. Returns what removes it. */
  function sealWorktrees(at: TaskMutationRepo, { when, then }: Readonly<{ when: string; then: string }> = { when: "true", then: "" }): () => void {
    const left = join(tempDir(), "left");
    const runner = readFileSync(join(at.root, LEDGER.runner), "utf8");
    at.write(LEDGER.runner, `import { appendFileSync, chmodSync, rmSync } from "node:fs";\n${runner.replace("process.exit(", `if (${when}) {
  mkdirSync("sealed", { recursive: true });
  if (!existsSync("sealed/file")) writeFileSync("sealed/file", "");
  chmodSync("sealed", 0o500);
  appendFileSync(${JSON.stringify(left)}, resolve("sealed") + "\\n");
  ${then}
}
process.exit(`)}`);
    return () => {
      if (!existsSync(left)) return;
      for (const sealed of new Set(readFileSync(left, "utf8").trim().split("\n"))) {
        chmodSync(sealed, 0o700);
        rmSync(dirname(sealed), { recursive: true, force: true });
      }
    };
  }

  it("keeps a file's mutants when its worktree cannot be removed", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const unseal = sealWorktrees(at);
    try {
      expect(await mutateChange(at))
        .toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^worktree-failed: .*; judged 4 of 4 mutant\(s\); survived: src\/ledger\.mjs:2:3 guard-removal/s) });
    } finally {
      unseal();
    }
  });

  it("names the mutants its changed tests let live when the affected run cannot be observed, even if the worktree is left behind", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    // The quick run names the test alone; the affected run names the mutated file too, and there the runner leaves no report.
    const unseal = sealWorktrees(at, { when: "process.argv.length > 3", then: "rmSync(REPORT);" });
    try {
      const result = await mutateChange(at, { order: quickFirst(20_000) });
      expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^worktree-failed: .*; judged [123] of 4 mutant\(s\); let live by the changed tests asked first, [^:]*: src\/ledger\.mjs:2:3 guard-removal/s) });
    } finally {
      unseal();
    }
  });

  it("names what it judged in the finished file and in the one it stopped in", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const [impl, test] = ["src/audit.mjs", "src/audit.test.mjs"];
    at.write(impl, GUARDED_IMPL);
    at.write(test, ledgerTestText("strong").replace("./ledger.mjs", "./audit.mjs"));
    const under = async (lateAt: number) => {
      let readings = 0;
      const result = await mutateChange(at, {
        mutable: [LEDGER.impl, impl], tests: [LEDGER.test, test],
        now: () => { readings += 1; return readings < lateAt ? 0 : 300_000; },
      });
      return { result, readings };
    };
    const whole = await under(Number.POSITIVE_INFINITY);
    if (whole.result.kind !== "survivors") throw new Error("the weak test lets the guard's removal live");
    // The clock is read before each mutant, and last before the last one: only that one has no time.
    const { result } = await under(whole.readings);
    const selected = taskMutationMutants(whole.result);
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(`; judged ${selected - 1} of ${selected} mutant(s); survived: ${LEDGER.impl}:2:3 guard-removal`) });
    expect(result).toMatchObject({ reason: expect.stringMatching(/; killed: .*src\/audit\.mjs:2:/) });
  });

  it("asks the changed test named after the mutated file before a faster one", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const asked = join(tempDir(), "asked");
    at.write("src/other.test.mjs", 'export const cases = [{ name: "other", run: () => {} }];\n');
    at.write(LEDGER.runner, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(asked)}, process.argv.slice(2).join(" ") + "\\n");\n${readFileSync(join(at.root, LEDGER.runner), "utf8")}`);
    let ms = 0;
    // Each reading is later than the last by less, so the test tried last is the fastest.
    const now = () => { ms += Math.max(1, 1_000 - ms / 10); return ms; };
    const result = await mutateChange(at, { tests: [LEDGER.test, "src/other.test.mjs"], order: quickFirst(20_000), now });
    expect(result.kind).toBe("clean");
    const runs = readFileSync(asked, "utf8").trim().split("\n");
    expect(runs.slice(0, 2)).toEqual([LEDGER.test, "src/other.test.mjs"]);
    expect(new Set(runs.slice(2))).toEqual(new Set([LEDGER.test]));
  });

  it("asks the affected run after all when the quick tests found every mutant invalid, since another test may kill one", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    // It calls the guard while it is loaded, so a mutant of the guard keeps it from loading.
    at.write("src/early.test.mjs", 'import { debit } from "./ledger.mjs";\nlet refused = false;\ntry { debit(10, 0); } catch { refused = true; }\nif (!refused || debit(10, 3) !== 7) throw new Error("cannot load");\nexport const cases = [{ name: "loads", run: () => {} }];\n');
    const order: MutationOrder = quickFirst(20_000);
    const alone = await mutateChange(at, { tests: ["src/early.test.mjs"], mutantCap: MUTANT_CAP_PER_CHANGE, order });
    expect(alone.kind).toBe("clean");
    expect(alone).toEqual(await mutateChange(at, { tests: ["src/early.test.mjs"], mutantCap: MUTANT_CAP_PER_CHANGE }));
  });

  it("leaves a changed test that outlasts the quick limit to the affected run, with the same verdict", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    const under = (order: MutationOrder) => mutateChange(at, { order });
    const affected = await under({ kind: "affected-only" });
    expect(affected.kind).toBe("survivors");
    expect(await under(quickFirst(1))).toEqual(affected);
    expect(await under(quickFirst(20_000))).toEqual(affected);
  });

  it("never throws: a repository whose worktrees cannot be made is an unavailable result", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    mkdirSync(join(at.root, ".git"), { recursive: true });
    writeFileSync(join(at.root, ".git", "worktrees"), "");
    const { result, printed } = await helper(at);
    expect(result).toEqual({ kind: "passthrough" });
    expect(printed).toContain("Task mutation check for T1: unavailable — worktree-failed");
  });
});
