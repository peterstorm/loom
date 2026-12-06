import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  declaredNonTestPaths,
  parsePinningWaivers,
  pinningTestProblems,
  renderPinningProblem,
  type PinningObservation,
  type PinningTaskView,
} from "../../src/core/pinning-tests";
import { DEFAULT_TEST_FILE_SUFFIXES } from "../../src/core/test-file-classification";

const suffixes = DEFAULT_TEST_FILE_SUFFIXES;

const observation = (pins: Readonly<Record<string, readonly string[]>>, present: readonly string[] = Object.keys(pins)): PinningObservation => ({
  pinningTests: new Map(Object.entries(pins)),
  presentPaths: new Set(present),
});

const task = (id: string, wave: number, fileList: readonly string[], waivers: PinningTaskView["waivers"] = []): PinningTaskView =>
  ({ id, wave, fileList, waivers });

describe("loom#300 regression: T43 declared scripts/verify.sh without the test that pins it", () => {
  it("refuses the Task and names the pinning test and the remedy", () => {
    const roster = [task("T43", 17, ["scripts/verify.sh"])];
    const problems = pinningTestProblems(roster, observation({ "scripts/verify.sh": ["scripts/__tests__/verify-shell.test.ts"] }));
    expect(problems.map(renderPinningProblem)).toEqual([
      "Task T43 declares 'scripts/verify.sh', which scripts/__tests__/verify-shell.test.ts references, but no such test is in " +
        "T43's file_list or in an earlier Wave's Task: the Task could not change the file without breaking a test it may not " +
        "edit. Add a pinning test to T43's file_list (or to a Task of an earlier Wave), or waive each pair in T43's " +
        "pinning_waivers as {\"path\":\"scripts/verify.sh\",\"test\":\"<test>\",\"reason\":\"<why the test stays green>\"}",
    ]);
  });

  it("admits the Task once the pinning test is in its file_list, or in an earlier Wave's Task", () => {
    const pins = observation({ "scripts/verify.sh": ["scripts/__tests__/verify-shell.test.ts"] });
    expect(pinningTestProblems([task("T43", 1, ["scripts/verify.sh", "scripts/__tests__/verify-shell.test.ts"])], pins)).toEqual([]);
    expect(pinningTestProblems([
      task("T40", 1, ["scripts/__tests__/verify-shell.test.ts"]),
      task("T43", 2, ["scripts/verify.sh"]),
    ], pins)).toEqual([]);
  });

  it("refuses a test scheduled in the same or a later Wave of another Task", () => {
    const pins = observation({ "scripts/verify.sh": ["scripts/__tests__/verify-shell.test.ts"] });
    for (const wave of [2, 3]) {
      expect(pinningTestProblems([
        task("T40", wave, ["scripts/__tests__/verify-shell.test.ts"]),
        task("T43", 2, ["scripts/verify.sh"]),
      ], pins)).toHaveLength(1);
    }
  });

  it("admits a typed waiver for each pinning pair, and refuses one for a test that does not pin the file", () => {
    const pins = observation({ "scripts/verify.sh": ["scripts/__tests__/verify-shell.test.ts"] }, ["scripts/verify.sh"]);
    const waived = { path: "scripts/verify.sh", test: "scripts/__tests__/verify-shell.test.ts", reason: "the command list is unchanged" };
    expect(pinningTestProblems([task("T43", 1, ["scripts/verify.sh"], [waived])], pins)).toEqual([]);
    const stray = { path: "scripts/verify.sh", test: "scripts/__tests__/other.test.ts", reason: "unrelated" };
    expect(pinningTestProblems([task("T43", 1, ["scripts/verify.sh"], [waived, stray])], pins).map(renderPinningProblem)).toEqual([
      "Task T43 waives 'scripts/__tests__/other.test.ts' for 'scripts/verify.sh', but that test does not reference the file " +
        "(or does not exist); remove the waiver",
    ]);
  });

  it("refuses a waiver for a file that does not exist, and a waiver the scope already makes moot", () => {
    const pins = observation({ "scripts/new.sh": ["scripts/__tests__/new.test.ts"] }, []);
    const waiver = { path: "scripts/new.sh", test: "scripts/__tests__/new.test.ts", reason: "r" };
    expect(pinningTestProblems([task("T1", 1, ["scripts/new.sh"], [waiver])], pins).map(renderPinningProblem)).toEqual([
      "Task T1 waives 'scripts/__tests__/new.test.ts' for 'scripts/new.sh', but 'scripts/new.sh' does not exist; a waiver answers a test that pins an existing file, so remove it",
    ]);
    const present = observation({ "scripts/a.sh": ["scripts/__tests__/a.test.ts"] });
    const moot = { path: "scripts/a.sh", test: "scripts/__tests__/a.test.ts", reason: "r" };
    expect(pinningTestProblems([task("T1", 1, ["scripts/a.sh", "scripts/__tests__/a.test.ts"], [moot])], present)
      .map(renderPinningProblem)).toEqual([
      "Task T1 waives 'scripts/__tests__/a.test.ts' for 'scripts/a.sh', but a pinning test of 'scripts/a.sh' is already in scope; remove the waiver",
    ]);
  });
});

describe("pinningTestProblems over generated rosters and reference graphs", () => {
  const files = fc.uniqueArray(fc.stringMatching(/^src\/[a-z]{1,5}\.ts$/), { minLength: 1, maxLength: 6 });
  const tests = fc.uniqueArray(fc.stringMatching(/^tests\/[a-z]{1,5}\.test\.ts$/), { minLength: 1, maxLength: 6 });
  const scenario = fc.tuple(files, tests).chain(([sources, testFiles]) => fc.record({
    sources: fc.constant(sources),
    tests: fc.constant(testFiles),
    pins: fc.array(fc.subarray(testFiles), { minLength: sources.length, maxLength: sources.length }),
    present: fc.subarray(sources),
    assignment: fc.array(fc.nat({ max: 2 }), { minLength: sources.length + testFiles.length, maxLength: sources.length + testFiles.length }),
  }));

  const rosterOf = ({ sources, tests, assignment }: { sources: string[]; tests: string[]; assignment: number[] }): PinningTaskView[] =>
    [1, 2, 3].map((wave, index) => task(`T${wave}`, wave, [...sources, ...tests].filter((_, at) => assignment[at] === index)));

  it("refuses exactly the existing declared files whose every pinning test lies outside the Task and earlier Waves", () => {
    fc.assert(fc.property(scenario, (s) => {
      const pins = observation(Object.fromEntries(s.sources.map((path, index) => [path, s.pins[index]])), s.present);
      const roster = rosterOf(s);
      const refused = new Set(pinningTestProblems(roster, pins).flatMap((p) => (p.kind === "unpinned" ? [`${p.taskId}:${p.path}`] : [])));
      for (const holder of roster) {
        for (const path of holder.fileList.filter((file) => s.sources.includes(file))) {
          const pinning = pins.pinningTests.get(path) ?? [];
          const inScope = pinning.some((test) =>
            holder.fileList.includes(test) || roster.some((other) => other.wave < holder.wave && other.fileList.includes(test)));
          expect(refused.has(`${holder.id}:${path}`)).toBe(s.present.includes(path) && pinning.length > 0 && !inScope);
        }
      }
    }));
  });

  it("admits every roster once each refused pair is waived", () => {
    fc.assert(fc.property(scenario, (s) => {
      const pins = observation(Object.fromEntries(s.sources.map((path, index) => [path, s.pins[index]])));
      const roster = rosterOf(s);
      const waived = roster.map((holder) => {
        const waivers = pinningTestProblems(roster, pins).flatMap((problem) =>
          problem.kind === "unpinned" && problem.taskId === holder.id
            ? problem.tests.map((test) => ({ path: problem.path, test, reason: "unchanged" }))
            : []);
        return { ...holder, waivers };
      });
      expect(pinningTestProblems(waived, pins)).toEqual([]);
    }));
  });

  it("refuses nothing for a declared file the repository does not hold yet, whatever names it", () => {
    const pins = observation({ "src/new.ts": ["tests/new.test.ts"] }, []);
    expect(pinningTestProblems([task("T1", 1, ["src/new.ts"])], pins)).toEqual([]);
  });

  it("scans only the declared files that are not tests", () => {
    expect(declaredNonTestPaths([task("T1", 1, ["a.ts", "a.test.ts", "b.md"]), task("T2", 2, ["a.ts"])], suffixes))
      .toEqual(["a.ts", "b.md"]);
  });
});

describe("parsePinningWaivers", () => {
  it("admits an explicit empty list and a typed pair; refuses an omission, free text and a pair outside the Task", () => {
    expect(parsePinningWaivers([], "Task T1", ["a.ts"], suffixes)).toEqual({ ok: true, value: [] });
    expect(parsePinningWaivers([{ path: "a.ts", test: "a.test.ts", reason: "pure rename" }], "Task T1", ["a.ts"], suffixes))
      .toEqual({ ok: true, value: [{ path: "a.ts", test: "a.test.ts", reason: "pure rename" }] });
    expect(parsePinningWaivers(undefined, "Task T1", ["a.ts"], suffixes)).toEqual({
      ok: false,
      errors: ["Task T1: missing required 'pinning_waivers' (use [] when the Task waives no pinning test)"],
    });
    const refused = parsePinningWaivers([
      "a.ts is fine",
      { path: "b.ts", test: "a.test.ts", reason: "r" },
      { path: "a.ts", test: "a.ts", reason: "r" },
      { path: "a.ts", test: "a.test.ts", reason: " " },
      { path: "a.ts", test: "a.test.ts", reason: "r", scope: "all" },
      { path: "a.ts", test: "a.test.ts", reason: "r" },
      { path: "a.ts", test: "a.test.ts", reason: "again" },
    ], "Task T1", ["a.ts"], suffixes);
    expect(refused).toEqual({
      ok: false,
      errors: [
        "Task T1: pinning_waivers[0] must be an object {path, test, reason}, got \"a.ts is fine\"",
        "Task T1: pinning_waivers[1].path 'b.ts' is not in this Task's file_list; a waiver answers only a file the Task declares",
        "Task T1: pinning_waivers[2].test 'a.ts' is not a test file",
        "Task T1: pinning_waivers[3].reason must be a non-empty trimmed sentence saying why the test stays green",
        "Task T1: pinning_waivers[4] carries exactly path, test and reason; found 'scope'",
        "Task T1: pinning_waivers repeats the pair 'a.ts' / 'a.test.ts'",
      ],
    });
  });
});
