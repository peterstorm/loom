/**
 * The direct tests inside one mutation step over several files (ADR-0208),
 * through `runChangedLineMutation`: real worktrees, scripted runs and one clock
 * that only runs move. Which file gets a turn, what settles a mutant, and that
 * every test left out is named with its reason.
 */

import { afterEach, describe, expect, it } from "vitest";
import { NO_EXPECTED_RED } from "../../src/core/change-gate";
import { MUTANT_CAP_PER_CHANGE } from "../../src/core/owner-verification/mutation-plan";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { taskMutationDuty } from "../../src/core/task-mutation-check";
import type { DirectTests } from "../../src/orchestration/direct-test-stage";
import { runChangedLineMutation, type ChangedLineMutation, type MutationOrder } from "../../src/orchestration/task-mutation-runner";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { junitReport, mutationManifest } from "../fixtures/task-mutation";
import { cleanupTaskMutationRepos, GUARDED_IMPL, LEDGER, ledgerRunner, taskMutationRepo } from "../fixtures/task-mutation-repo";

afterEach(cleanupTaskMutationRepos);

const reported = (outcome: "passed" | "failed"): MatrixTestRun =>
  ({ kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: junitReport([{ file: "t", name: "works", outcome }]), runRoot: RUN_ROOT } });
const GREEN = reported("passed");
const RED = reported("failed");
const TIMED_OUT: MatrixTestRun = { kind: "timed-out", elapsedMs: 1 };

/** What one run of a test file, or of the whole affected run (`wide`), says: of the unmutated file, or of a mutant of it, by how many this test was asked about before. */
type Says = (what: "alone" | "mutant", asked: number) => MatrixTestRun;
const kills: Says = (what) => what === "alone" ? GREEN : RED;
const lives: Says = () => GREEN;

type Step = Readonly<{
  /** The changed files, each holding the fixture's guarded source. */
  mutated: readonly string[];
  /** Each unchanged test: what it holds, what it says and how long one run of it takes. */
  tests: Readonly<Record<string, Readonly<{ text: string; says?: Says; ms?: number }>>>;
  wide?: Says;
  /** Other files of the repository, by path. */
  others?: Readonly<Record<string, string>>;
  overrides?: Partial<ChangedLineMutation>;
}>;

const importing = (...files: readonly string[]): string => files.map((file) => `import "./${file.slice("src/".length)}";`).join("\n");

/** The Change Gate's own limits, the direct tests found by the affected run and what one case sets otherwise. */
const orderAsking = (direct: Partial<DirectTests>, togetherMs = 300_000): MutationOrder => ({
  kind: "quick-tests-first", fileRunner: ledgerRunner(), quickLimitMs: 60_000, togetherMs,
  direct: { found: [], trialLimitMs: 60_000, budgetMs: 600_000, perFile: 24, ...direct },
});

/** Run the step; its answer, and every launch in order: a test's path, or `wide` with the mutated file. */
async function step({ mutated, tests, others = {}, wide = () => TIMED_OUT, overrides = {} }: Step) {
  const at = taskMutationRepo({ tests: "none" });
  const duty = taskMutationDuty(at.graph, LEDGER.taskId);
  if (duty.kind !== "owed" || duty.startSha === null) throw new Error("the fixture Task owes the check");
  for (const path of mutated) at.write(path, GUARDED_IMPL);
  for (const [path, { text }] of Object.entries(tests)) at.write(path, text);
  for (const [path, text] of Object.entries(others)) at.write(path, text);
  let ms = 0;
  const launches: string[] = [];
  const asked = new Map<string, number>();
  const answer = await runChangedLineMutation({
    root: at.root, subject: "the change", base: duty.startSha, runners: { affectedRunner: ledgerRunner() }, mutable: mutated, tests: [], expectation: NO_EXPECTED_RED,
    order: orderAsking({ found: Object.keys(tests).map((path) => ({ path, tookMs: null })) }),
    mutantCap: MUTANT_CAP_PER_CHANGE, longestRunMs: 300_000, budgetMs: 1_800_000, now: () => ms, ...overrides,
  }, async (_workspace, command, variant) => {
    const target = command.args[1] ?? "";
    const test = tests[target];
    launches.push(test === undefined ? `wide ${target}` : target);
    ms += Math.min(test?.ms ?? 1_000, command.timeoutMs);
    if (test?.ms !== undefined && test.ms > command.timeoutMs) return { kind: "timed-out", elapsedMs: command.timeoutMs };
    if (variant.kind === "baseline") return (test?.says ?? wide)("alone", 0);
    const before = asked.get(target) ?? 0;
    asked.set(target, before + 1);
    return (test?.says ?? wide)("mutant", before);
  });
  return { ...answer, launches };
}

const FILES = Array.from({ length: 11 }, (_none, index) => `src/file${String.fromCharCode(97 + index)}.mjs`);
const testOf = (file: string): string => file.replace(".mjs", ".test.mjs");

describe("the direct tests of a change to several files", () => {
  it("asks the first of eleven files too, whose even share is shorter than one trial, while the stage has its time", async () => {
    const { result, evidence, launches } = await step({ mutated: FILES, tests: Object.fromEntries(FILES.map((file) => [testOf(file), { text: importing(file), says: kills }])) });
    expect(evidence.notAsked).toEqual([]);
    expect(new Set(evidence.kills.map(({ by }) => by))).toEqual(new Set(FILES.map(testOf)));
    expect(launches.filter((launch) => launch.startsWith("wide"))).toEqual([]);
    expect(result.kind).toBe("clean");
  });

  it("still asks the later files' own tests once one file's whole affected run gives no answer, and that run no more", async () => {
    const [first = "", second = "", third = ""] = FILES;
    const { result, evidence, launches } = await step({
      mutated: [first, second, third],
      tests: { [testOf(first)]: { text: importing(first), says: lives }, [testOf(second)]: { text: importing(second), says: kills }, [testOf(third)]: { text: importing(third), says: lives } },
    });
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(`the unmutated run of ${first} could not be observed`) });
    expect(new Set(evidence.kills.map(({ by }) => by))).toEqual(new Set([testOf(second)]));
    expect(result).toMatchObject({ reason: expect.stringMatching(/; killed: src\/fileb\.mjs/) });
    expect(launches.filter((launch) => launch.startsWith("wide"))).toEqual([`wide ${first}`]);
    expect(launches).toContain(testOf(third));
  });

  it("names what the changed tests let live in every file, and each file's own stop, once the first one's affected run gives no answer", async () => {
    const [first = "", second = ""] = FILES;
    const changed = "src/changed.test.mjs";
    const { result, launches } = await step({
      mutated: [first, second], tests: { [changed]: { text: "export const changed = 1;", says: lives } }, overrides: { tests: [changed], order: orderAsking({}) },
    });
    if (result.kind !== "unavailable") throw new Error("no affected run answered");
    expect(result.reason).toContain(`the unmutated run of ${first} could not be observed`);
    expect(result.reason).toContain(`; ${second} got no affected run after that`);
    expect(result.reason).toMatch(/let live by the changed tests asked first[^;]*: src\/filea\.mjs:2:[^;]*, src\/fileb\.mjs:2:/);
    expect(launches.filter((launch) => launch.startsWith("wide"))).toEqual([`wide ${first}`]);
  });

  it("runs no later file once that run gives no answer, when it is the only run there is to ask, and names each one", async () => {
    const [first = "", second = "", third = ""] = FILES;
    const { result, launches } = await step({ mutated: [first, second, third], tests: {}, overrides: { order: { kind: "affected-only" } } });
    expect(launches).toEqual([`wide ${first}`]);
    if (result.kind !== "unavailable") throw new Error("no affected run answered");
    expect(result.reason).toContain(`the unmutated run of ${first} could not be observed`);
    expect(result.reason).toContain(`; ${second} got no affected run after that; ${third} got no affected run after that; judged 0 of `);
  });

  it("runs nothing, and says there was nothing to mutate, when no changed line holds a mutation site", async () => {
    const [file = ""] = FILES;
    const { result, evidence, launches } = await step({ mutated: [], tests: { [testOf(file)]: { text: importing(file), says: kills } } });
    expect([result.kind, evidence, launches]).toEqual(["no-mutants", { kills: [], notAsked: [] }, []]);
  });

  it("needs no worktree of the first file's when no changed test is to be tried, so one that cannot be made costs only that file", async () => {
    const [refused, second = ""] = ["src/back\\slash.mjs", FILES[0]];
    const { result, evidence } = await step({ mutated: [refused, second], tests: { [testOf(second)]: { text: importing(second), says: kills } } });
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringMatching(/^implementation file must use POSIX '\/' separators; judged [1-9]/) });
    expect(new Set(evidence.kills.map(({ mutant }) => mutant.path))).toEqual(new Set([second]));
  });

  it("gives a slow first file no more than its turn, so the last one is asked too", async () => {
    const [first = "", second = "", third = ""] = FILES;
    const slow = Object.fromEntries(Array.from({ length: 20 }, (_none, index) => [`src/slow${index}.test.mjs`, { text: importing(first), says: lives, ms: 20_000 }]));
    const { evidence, launches } = await step({
      mutated: [first, second, third], tests: { ...slow, [testOf(second)]: { text: importing(second), says: kills }, [testOf(third)]: { text: importing(third), says: kills } }, wide: lives,
    });
    expect(launches.filter((launch) => launch.startsWith("src/slow")).length).toBeGreaterThan(1);
    expect(new Set(evidence.kills.map(({ by }) => by))).toEqual(new Set([testOf(second), testOf(third)]));
  });
});

describe("beside a second toolchain, whose files only its own runner may run (ADR-0207)", () => {
  const [file = ""] = FILES;
  const [tool, toolTest] = ["tools/audit.mjs", "tools/audit.test.mjs"];
  const { toolchainRunners } = mutationManifest({ toolchains: [{
    directory: "tools", testFileSuffixes: [".test.mjs"],
    affectedRunner: { executable: "node", args: ["tools/runner.mjs", "{files}"], cwd: ".", timeoutMs: 20_000, report: { kind: "required-file", path: ".loom/completion-reports/tools.junit.xml" } },
  }] });
  const runners = { affectedRunner: ledgerRunner(), toolchainRunners };

  it("asks no direct test about a toolchain's file, nor any test the toolchain owns, and lets its own runner decide", async () => {
    const { result, evidence, launches } = await step({
      mutated: [file, tool], tests: { [toolTest]: { text: 'import "./audit.mjs";', says: kills }, [testOf(file)]: { text: importing(file), says: kills }, "src/tools.test.mjs": { text: 'import "../tools/audit.mjs";', says: kills } },
      wide: kills, overrides: { runners },
    });
    expect(result.kind).toBe("clean");
    expect(new Set(evidence.kills.map(({ by, mutant }) => `${by} ${mutant.path}`))).toEqual(new Set([`${testOf(file)} ${file}`]));
    expect(evidence.notAsked).toEqual([]);
    expect(new Set(launches)).toEqual(new Set([testOf(file), `wide ${tool}`]));
  });

  it("gives the toolchain's test none of a file's places", async () => {
    // Neither is named after the file, so the toolchain's, the faster one, would come first.
    const own = "src/rules.test.mjs";
    const { evidence, launches } = await step({
      mutated: [file], tests: { [toolTest]: { text: 'import "../src/filea.mjs";', says: kills }, [own]: { text: importing(file), says: kills } },
      overrides: { runners, order: orderAsking({ found: [{ path: toolTest, tookMs: 1 }, { path: own, tookMs: 2 }], perFile: 1 }) },
    });
    expect(new Set(launches)).toEqual(new Set([own]));
    expect(evidence.notAsked).toEqual([]);
  });

  it("runs the toolchain's file no more once an earlier one could not be decided, names it, and goes on to the next that a direct test can judge", async () => {
    const [first = "", second = ""] = FILES;
    const { result, evidence, launches } = await step({ mutated: [first, tool, second], tests: { [testOf(second)]: { text: importing(second), says: kills } }, overrides: { runners } });
    expect(launches.filter((launch) => launch.startsWith("wide"))).toEqual([`wide ${first}`]);
    expect(result).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(`; ${tool} got no affected run after that`) });
    expect(new Set(evidence.kills.map(({ mutant }) => mutant.path))).toEqual(new Set([second]));
  });

  it("takes no turn from another file for the toolchain's", async () => {
    const slow = Object.fromEntries(Array.from({ length: 20 }, (_none, index) => [`src/slow${index}.test.mjs`, { text: importing(file), says: lives, ms: 20_000 }]));
    const slowRuns = async (mutated: readonly string[]) =>
      (await step({ mutated, tests: slow, wide: lives, overrides: { runners } })).launches.filter((launch) => launch.startsWith("src/slow")).length;
    const alone = await slowRuns([file]);
    expect(alone).toBeGreaterThan(1);
    expect(await slowRuns([file, tool])).toBe(alone);
  });
});

describe("what a direct test settles, and what it does not", () => {
  const [file = ""] = FILES;

  it("leaves a mutant that only outlasts the test's own limit to the whole affected run, whose limit is longer", async () => {
    const { result, evidence } = await step({ mutated: [file], tests: { [testOf(file)]: { text: importing(file), says: (what) => what === "alone" ? GREEN : TIMED_OUT } }, wide: lives });
    expect(result.kind).toBe("survivors");
    expect(evidence.kills).toEqual([]);
    expect(evidence.notAsked).toEqual([expect.stringMatching(/^src\/filea\.test\.mjs \(still running after 30000 ms over src\/filea\.mjs:\d+:\d+/)]);
  });

  it("names no test for a mutant that only the whole affected run kills", async () => {
    const { result, evidence } = await step({ mutated: [file], tests: { [testOf(file)]: { text: importing(file), says: lives } }, wide: kills });
    expect(result.kind).toBe("clean");
    expect(evidence.kills).toEqual([]);
  });

  it("is unavailable, naming the cause, when the step itself throws", async () => {
    const { result } = await step({ mutated: [file], tests: {}, overrides: { now: () => { throw new Error("the clock stopped"); } } });
    expect(result).toMatchObject({ kind: "unavailable", reason: "the check failed while it ran: the clock stopped" });
  });

  it("keeps the kills it has when a later run throws, names that test and why, and goes on", async () => {
    const { result, evidence } = await step({
      mutated: [file],
      tests: {
        "src/a.test.mjs": { text: importing(file), says: (what, asked) => {
          if (what === "mutant" && asked === 1) throw new Error("the disk is full");
          return kills(what, asked);
        } },
        "src/b.test.mjs": { text: importing(file), says: kills },
      },
    });
    expect(result.kind).toBe("clean");
    expect(evidence.kills.filter(({ by }) => by === "src/a.test.mjs")).toHaveLength(1);
    expect(evidence.kills.filter(({ by }) => by === "src/b.test.mjs").length).toBeGreaterThan(0);
    expect(evidence.notAsked).toEqual(["src/a.test.mjs (its run failed: the disk is full)"]);
  });
});

describe("the reasons no direct test was asked", () => {
  const [file = ""] = FILES;

  it("says so when none of the tests the affected run found imports the file", async () => {
    const { evidence } = await step({ mutated: [file], tests: { "src/a.test.mjs": { text: 'import "./elsewhere.mjs";' } } });
    expect(evidence.notAsked).toEqual([`none of the 1 test file(s) that may be asked imports ${file}`]);
    expect((await step({ mutated: [file], tests: {} })).evidence.notAsked).toEqual([`none of the 0 test file(s) that may be asked imports ${file}`]);
  });

  it("names a tsconfig whose aliases it cannot follow", async () => {
    const { evidence } = await step({ mutated: [file], tests: { "src/b.test.mjs": { text: 'import "@/filea.mjs";' } }, others: { "src/tsconfig.json": "{" } });
    expect(evidence.notAsked).toContainEqual(expect.stringMatching(/tsconfig src\/tsconfig\.json does not parse/));
  });

  it("asks a changed test here that had no time for a trial among the changed ones", async () => {
    const { result, evidence } = await step({
      mutated: [file], tests: { "src/a.test.mjs": { text: "export const changed = 1;", says: lives, ms: 50_000 }, "src/b.test.mjs": { text: importing(file), says: kills } },
      // A sixth of this holds one short trial, which the first test uses up.
      overrides: {
        tests: ["src/a.test.mjs", "src/b.test.mjs"], budgetMs: 120_000,
        order: orderAsking({}, 60_000),
      },
    });
    expect(new Set(evidence.kills.map(({ by }) => by))).toEqual(new Set(["src/b.test.mjs"]));
    expect(result.kind).toBe("clean");
  });
});
