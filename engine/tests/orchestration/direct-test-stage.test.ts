/**
 * The stage between the changed tests and the wide run (loom#559, ADR-0208),
 * with scripted runs and one shared clock: each direct test is tried alone
 * unmutated, then asked about the mutants still open; only a kill settles one,
 * and nothing launches that the stage's own time cannot hold.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emptyAcceptanceExpectation } from "../../src/core/acceptance-contract";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import { applyMutant, MUTANT_CAP_PER_TASK, taskMutants } from "../../src/core/owner-verification/mutation-plan";
import type { MatrixTestRun, ModuleRead } from "../../src/core/owner-verification/types";
import { mutantsByFile, type FileMutants } from "../../src/core/task-mutation-check";
import { directTestStage, type DirectTests } from "../../src/orchestration/direct-test-stage";
import type { OwnerVariant } from "../../src/orchestration/owner-mutation-workspace";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { junitReport, type JunitCase } from "../fixtures/task-mutation";

const SOURCE = [
  "export function debit(balance: number, amount: number): number {",
  "  if (amount <= 0) throw new RangeError();",
  "  if (amount > balance) return balance;",
  "  return balance - amount;",
  "}",
  "",
].join("\n");

function mutantsOf(path: string): FileMutants {
  const planned = taskMutants([{ path, text: SOURCE, changedLines: new Set([2, 3, 4]) }], MUTANT_CAP_PER_TASK);
  if (!planned.ok) throw new Error("the fixture source parses");
  const [file] = mutantsByFile(planned.value.mutants);
  if (file === undefined) throw new Error("the fixture source holds mutation sites");
  return file;
}

const LEDGER = mutantsOf("src/ledger.ts");
const FEE = mutantsOf("src/fee.ts");
const COUNT = LEDGER.mutants.length;

const reported = (...cases: readonly JunitCase[]): Extract<MatrixTestRun, { kind: "exited" }> =>
  ({ kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: junitReport(cases), runRoot: RUN_ROOT } });
const GREEN = reported({ file: "t", name: "debits", outcome: "passed" });
const RED = reported({ file: "t", name: "debits", outcome: "failed" });
const BROKEN = reported({ file: "t", name: "t", outcome: "failed" });
const NO_REPORT: MatrixTestRun = { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } };
/** Every reported test passed, and the runner still exited as failed. */
const CRASHED: MatrixTestRun = { ...GREEN, exitCode: 1 };

/** One test file: how long each run of it takes, what it says unmutated, and what it says of the mutant at each place of the plan. */
type Script = Readonly<{ ms?: number; alone?: MatrixTestRun; says?: (mutant: number) => MatrixTestRun; importing?: readonly string[] }>;

const kills = (...places: readonly number[]) => (mutant: number): MatrixTestRun => places.includes(mutant) ? RED : GREEN;
const killsAll = (): MatrixTestRun => RED;

/** A stage over scripted tests, each importing the ledger unless it says otherwise; a run still going at its limit is stopped there. */
function staged(scripts: Readonly<Record<string, Script>>, limits: Partial<DirectTests> = {}, changed: readonly FileMutants[] = [LEDGER]) {
  const clock = { ms: 0 };
  const launches: (readonly [test: string, what: string, limitMs: number])[] = [];
  const read = (path: string): ModuleRead => {
    if (changed.some((file) => file.path === path)) return { kind: "text", text: SOURCE };
    const script = scripts[path];
    return script === undefined ? { kind: "absent" } : { kind: "text", text: (script.importing ?? [LEDGER.path]).map((target) => `import "./${target}";`).join("\n") };
  };
  const stage = directTestStage({
    direct: { found: Object.keys(scripts).map((path) => ({ path, tookMs: null })), trialLimitMs: 1_000, budgetMs: 1_000_000, perFile: 10, ...limits },
    expectation: emptyAcceptanceExpectation(1), longestRunMs: 300_000, now: () => clock.ms, read,
  });
  const ask = async (file: FileMutants = LEDGER) => {
    const killed = await stage.ask({ file, text: SOURCE, filesToCome: changed.length - 1 - changed.indexOf(file), launch: (test) => success(async (variant: OwnerVariant, limitMs: number) => {
      const { ms = 10, alone = GREEN, says = killsAll } = scripts[test] ?? {};
      const mutant = file.mutants.findIndex((each) => variant.kind === "mutant" && variant.text === applyMutant(SOURCE, each));
      launches.push([test, variant.kind === "baseline" ? "alone" : `mutant ${mutant}`, limitMs]);
      clock.ms += Math.min(ms, limitMs);
      if (ms > limitMs) return { kind: "timed-out", elapsedMs: limitMs };
      return variant.kind === "baseline" ? alone : says(mutant);
    }) });
    return file.mutants.map((mutant) => killed.get(mutant) ?? null);
  };
  return { stage, ask, launches };
}

const everyMutant = <T>(value: T): readonly T[] => LEDGER.mutants.map(() => value);

describe("directTestStage", () => {
  it("tries a test alone first, then asks it about each mutant, and names it as the killer", async () => {
    const { stage, ask, launches } = staged({ "a.test.ts": {} });
    expect(await ask()).toEqual(everyMutant("a.test.ts"));
    expect(launches).toEqual([["a.test.ts", "alone", 1_000], ...LEDGER.mutants.map((_mutant, index) => ["a.test.ts", `mutant ${index}`, 30_000])]);
    expect(stage.notAsked()).toEqual([]);
    expect(stage.spentMs()).toBe(10 * (1 + COUNT));
  });

  it("asks the next test only about what the one before let live, and none once every mutant is killed", async () => {
    const { ask, launches } = staged({ "a.test.ts": { says: kills(0) }, "b.test.ts": {}, "c.test.ts": {} });
    expect(await ask()).toEqual(["a.test.ts", ...LEDGER.mutants.slice(1).map(() => "b.test.ts")]);
    expect(launches.filter(([test]) => test === "b.test.ts").map(([, what]) => what)).toEqual(["alone", ...LEDGER.mutants.slice(1).map((_mutant, index) => `mutant ${index + 1}`)]);
    expect(launches.some(([test]) => test === "c.test.ts")).toBe(false);
  });

  it.each<[string, MatrixTestRun]>([["lets it live", GREEN], ["no longer loads", BROKEN], ["leaves no report", NO_REPORT], ["runs no test", reported()], ["passes and its runner exits as failed", CRASHED]])(
    "leaves a mutant open to the wide run when the test %s", async (_how, answer) => {
      const { stage, ask } = staged({ "a.test.ts": { says: () => answer } });
      expect(await ask()).toEqual(everyMutant(null));
      expect(stage.notAsked()).toEqual([]);
    });

  it.each<[string, Script, string]>([
    ["fails", { alone: RED }, "fails alone"],
    ["cannot be loaded", { alone: BROKEN }, "fails alone"],
    ["runs nothing", { alone: reported() }, "runs no test alone"],
    ["leaves no report", { alone: NO_REPORT }, "without writing its report"],
    ["passes while its runner exits as failed", { alone: CRASHED }, "no reported test failed, but the runner exited with code 1"],
    ["hangs", { ms: 5_000 }, "still running alone after 1000 ms"],
  ])("never counts a kill by a test that %s unmutated, says so, and goes on to the next", async (_how, script, why) => {
    const { stage, ask, launches } = staged({ "a.test.ts": { says: killsAll, ...script }, "b.test.ts": {} });
    expect(await ask()).toEqual(everyMutant("b.test.ts"));
    expect(launches.filter(([test]) => test === "a.test.ts")).toHaveLength(1);
    expect(stage.notAsked()).toEqual([expect.stringMatching(/^a\.test\.ts \(/)]);
    expect(stage.notAsked()).toEqual([expect.stringContaining(why)]);
  });

  it.each<[string, MatrixTestRun, string]>([
    ["at three times what the test took alone", { kind: "timed-out", elapsedMs: 60_000 }, "still running after 60000 ms"],
    ["when the machine ran out of memory", { kind: "out-of-memory", heldBytes: 2e9 }, "ran out of memory"],
  ])("leaves open a mutant whose run was stopped %s, says where, and asks the next test", async (_when, stop, why) => {
    const { stage, ask, launches } = staged({ "a.test.ts": { ms: 20_000, says: (mutant) => mutant === 0 ? stop : RED }, "b.test.ts": {} }, { trialLimitMs: 60_000 });
    expect(await ask()).toEqual(["b.test.ts", ...LEDGER.mutants.slice(1).map(() => "a.test.ts")]);
    expect(launches.slice(0, 1 + COUNT).map(([, , limitMs]) => limitMs)).toEqual([60_000, ...everyMutant(60_000)]);
    const [first] = LEDGER.mutants;
    expect(stage.notAsked()).toEqual([expect.stringContaining(why)]);
    expect(stage.notAsked()).toEqual([expect.stringMatching(new RegExp(`^a\\.test\\.ts \\(.* over src/ledger\\.ts:${first.line}:${first.column}\\)$`))]);
  });

  it("asks at most so many tests for one file, and says how many more there are", async () => {
    const survives = { says: () => GREEN };
    const { stage, ask, launches } = staged({ "a.test.ts": survives, "b.test.ts": survives, "c.test.ts": survives, "d.test.ts": survives }, { perFile: 2 });
    await ask();
    expect([...new Set(launches.map(([test]) => test))]).toEqual(["a.test.ts", "b.test.ts"]);
    expect(stage.notAsked()).toEqual(["2 more of src/ledger.ts (one file gets 2)"]);
  });

  it("does not mention the tests past that number when they were not needed", async () => {
    const { stage, ask } = staged({ "a.test.ts": {}, "b.test.ts": {} }, { perFile: 1 });
    expect(await ask()).toEqual(everyMutant("a.test.ts"));
    expect(stage.notAsked()).toEqual([]);
  });

  it("launches nothing its time cannot hold whole, and names the tests that left out", async () => {
    const tooLate = staged({ "a.test.ts": {}, "b.test.ts": {} }, { budgetMs: 999 });
    expect(await tooLate.ask()).toEqual(everyMutant(null));
    expect([tooLate.launches, tooLate.stage.notAsked()]).toEqual([[], ["a.test.ts (no time left to try it alone)", "b.test.ts (no time left to try it alone)"]]);
    // The trial fits, one mutant fits after it, and the next does not.
    const cut = staged({ "a.test.ts": {} }, { budgetMs: 30_019 });
    expect(await cut.ask()).toEqual(["a.test.ts", ...LEDGER.mutants.slice(1).map(() => null)]);
    expect(cut.stage.notAsked()).toEqual([`a.test.ts (no time left to ask it about ${COUNT - 1} mutant(s))`]);
  });

  it("shares its time between the changed files, and hands on what an earlier one left", async () => {
    const asked = async (msPerRun: number) => {
      const lives = { ms: msPerRun, says: () => GREEN, importing: [LEDGER.path, FEE.path] };
      const { stage, ask } = staged({ "a.test.ts": lives, "b.test.ts": lives, "c.test.ts": lives, "d.test.ts": lives }, { budgetMs: 200_000, trialLimitMs: 30_000 }, [LEDGER, FEE]);
      await ask(LEDGER);
      const first = stage.spentMs();
      await ask(FEE);
      return { first, second: stage.spentMs() - first };
    };
    const slow = await asked(900);
    expect(slow.first).toBeLessThanOrEqual(100_000);
    const hungry = await asked(25_000);
    expect(hungry.first).toBeLessThanOrEqual(100_000);
    expect(hungry.first + hungry.second).toBeLessThanOrEqual(200_000);
    // The first file's unused half is there for the second.
    const lone = staged({ "a.test.ts": { importing: [FEE.path] } }, { budgetMs: 60_000 }, [LEDGER, FEE]);
    await lone.ask(LEDGER);
    expect(await lone.ask(FEE)).toEqual(FEE.mutants.map(() => "a.test.ts"));
  });

  it("names a test it cannot form a command for, and asks the others", async () => {
    const { stage } = staged({ "a.test.ts": {}, "b.test.ts": {} });
    const killed = await stage.ask({ file: LEDGER, text: SOURCE, filesToCome: 0, launch: (test) => test === "a.test.ts" ? failure("not a path the runner may be given")
      : success(async (variant: OwnerVariant) => variant.kind === "baseline" ? GREEN : RED) });
    expect([...killed.values()]).toEqual(everyMutant("b.test.ts"));
    expect(stage.notAsked()).toEqual(["a.test.ts (not a path the runner may be given)"]);
  });

  it("property: whatever the number of files, one that is refused was refused by the stage's time, never by its share", async () => {
    const times = fc.array(fc.integer({ min: 1, max: 60_000 }), { minLength: 1, maxLength: 16 });
    await fc.assert(fc.asyncProperty(times, async (all) => {
      const changed = all.map((_ms, index) => mutantsOf(`src/f${index}.ts`));
      const scripts = Object.fromEntries(all.map((ms, index) => [`t${index}.test.ts`, { ms, says: () => GREEN, importing: [`src/f${index}.ts`] }]));
      const { stage, ask, launches } = staged(scripts, { budgetMs: 600_000, trialLimitMs: 60_000 }, changed);
      for (const [index, file] of changed.entries()) {
        const leftMs = 600_000 - stage.spentMs();
        const oneOfEachMs = 60_000 + 3 * 60_000;
        await ask(file);
        const askedAboutOne = launches.some(([test, what]) => test === `t${index}.test.ts` && what === "mutant 0");
        expect(askedAboutOne || leftMs < oneOfEachMs).toBe(true);
      }
      expect(stage.spentMs()).toBeLessThanOrEqual(600_000);
    }));
  });

  it("caps the stage end by stage deadlineMs when an outer deadline is tighter than budgetMs (loom#620)", async () => {
    const clock = { ms: 9_500 };
    const launches: string[] = [];
    const read = (path: string): ModuleRead =>
      path === LEDGER.path ? { kind: "text", text: SOURCE }
        : path === "a.test.ts" ? { kind: "text", text: `import "./${LEDGER.path}";` }
          : { kind: "absent" };
    const stage = directTestStage({
      direct: { found: [{ path: "a.test.ts", tookMs: null }], trialLimitMs: 1_000, budgetMs: 120_000, perFile: 10 },
      expectation: emptyAcceptanceExpectation(1), longestRunMs: 300_000, now: () => clock.ms, read,
      deadlineMs: 10_000,
    });
    // Outer deadline is only 500 ms away (< trialLimitMs of 1000 ms), even though budgetMs is 120 s.
    const killed = await stage.ask({
      file: LEDGER,
      text: SOURCE,
      filesToCome: 0,
      launch: (test) => success(async () => { launches.push(test); return GREEN; }),
    });
    expect(killed.size).toBe(0);
    expect(launches).toEqual([]);
    expect(stage.notAsked()).toEqual(["a.test.ts (no time left to try it alone)"]);
  });

  it("still honors budgetMs when deadlineMs is later than stageEnds (loom#620)", async () => {
    const clock = { ms: 0 };
    const launches: string[] = [];
    const read = (path: string): ModuleRead =>
      path === LEDGER.path ? { kind: "text", text: SOURCE }
        : path === "a.test.ts" ? { kind: "text", text: `import "./${LEDGER.path}";` }
          : { kind: "absent" };
    const stage = directTestStage({
      direct: { found: [{ path: "a.test.ts", tookMs: null }], trialLimitMs: 1_000, budgetMs: 500, perFile: 10 },
      expectation: emptyAcceptanceExpectation(1), longestRunMs: 300_000, now: () => clock.ms, read,
      deadlineMs: 100_000,
    });
    const killed = await stage.ask({
      file: LEDGER,
      text: SOURCE,
      filesToCome: 0,
      launch: (test) => success(async () => { launches.push(test); return GREEN; }),
    });
    expect(killed.size).toBe(0);
    expect(launches).toEqual([]);
    expect(stage.notAsked()).toEqual(["a.test.ts (no time left to try it alone)"]);
  });

  it("property: it never outlasts its budget, and settles only what a test green alone kills", async () => {
    const script = fc.record({ ms: fc.integer({ min: 1, max: 40_000 }), green: fc.boolean(), killed: fc.uniqueArray(fc.integer({ min: 0, max: COUNT - 1 })) });
    await fc.assert(fc.asyncProperty(fc.array(script, { maxLength: 6 }), fc.integer({ min: 0, max: 400_000 }), async (all, budgetMs) => {
      const scripts = Object.fromEntries(all.map(({ ms, green, killed }, index) => [`t${index}.test.ts`, { ms, alone: green ? GREEN : RED, says: kills(...killed) }]));
      const { stage, ask } = staged(scripts, { budgetMs, trialLimitMs: 20_000 });
      const killers = await ask();
      expect(stage.spentMs()).toBeLessThanOrEqual(budgetMs);
      killers.forEach((killer, mutant) => {
        if (killer === null) return;
        const by = all[Number(killer.slice(1, killer.indexOf(".")))];
        expect(by?.green === true && by.ms <= 20_000 && by.killed.includes(mutant)).toBe(true);
      });
    }));
  });
});
