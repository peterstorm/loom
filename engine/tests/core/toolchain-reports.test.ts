/** The reports of a run over several toolchains (loom#322, ADR-0207): what each runner vouches for, and how they join. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { nonEmptyOf } from "../../src/core/orchestration-contract/identity";
import { parseReportSummary, runnerCrashSummary, type TestFileResult, type TestReportSummary } from "../../src/core/structured-test-report";
import { runPassesTestFiles } from "../../src/core/test-files-run-verdict";
import { joinedReport, ownResults, type RunnerFiles } from "../../src/core/toolchain-reports";

const ROOT = "/repo";
const passed = (file: string, executed = 1): TestFileResult => ({ file, executed, failed: 0, skipped: 0, collectionError: false });
const failed = (file: string): TestFileResult => ({ ...passed(file), failed: 1 });

function summary(source: TestReportSummary["source"], ...results: readonly TestFileResult[]): TestReportSummary {
  const sum = (count: "executed" | "failed") => results.reduce((total, result) => total + result[count], 0);
  const parsed = parseReportSummary(sum("executed"), sum("failed"), source, { kind: "recorded", results });
  if (parsed === null) throw new Error("the fixture is not a reconciled summary");
  return parsed;
}

const resultsOf = (report: TestReportSummary | null): readonly TestFileResult[] => {
  if (report?.files.kind !== "recorded") throw new Error("the report records no per-file results");
  return report.files.results;
};

const runner = (own: readonly string[], foreign: readonly string[], cwd = "."): RunnerFiles => ({ cwd, own, foreign, repositoryRoot: ROOT });

describe("ownResults: a runner vouches only for the files it owns", () => {
  it.each<[string, string, RunnerFiles, readonly string[]]>([
    ["names its own file by its repository path", "scripts/a.test.ts", runner(["scripts/a.test.ts"], []), ["scripts/a.test.ts"]],
    ["reads a path relative to its cwd", "a.test.ts", runner(["scripts/a.test.ts"], [], "scripts"), ["scripts/a.test.ts"]],
    ["reads an absolute path", "/repo/scripts/a.test.ts", runner(["scripts/a.test.ts"], [], "scripts"), ["scripts/a.test.ts"]],
    ["reads a JVM class", "a.AlertTest", runner(["src/test/java/a/AlertTest.java"], ["scripts/a.test.ts"]), ["src/test/java/a/AlertTest.java"]],
    // The same relative path exists in both toolchains: the runner's cwd says which one it ran.
    ["prefers the file beneath its cwd to another toolchain's of the same relative path", "src/x.test.ts", runner(["web/src/x.test.ts"], ["src/x.test.ts"], "web"), ["web/src/x.test.ts"]],
    ["drops another toolchain's file it ran too", "src/x.test.ts", runner(["web/src/x.test.ts"], ["src/x.test.ts"]), []],
    ["drops another toolchain's file it names by a suffix", "x.test.ts", runner([], ["src/x.test.ts", "lib/x.test.ts"]), []],
    ["keeps a file nobody declares as the report wrote it", "scripts/other.test.ts", runner(["scripts/a.test.ts"], ["src/x.test.ts"]), ["scripts/other.test.ts"]],
    ["keeps an absolute path outside the repository", "/elsewhere/a.test.ts", runner(["a.test.ts"], []), ["/elsewhere/a.test.ts"]],
  ])("%s", (_name, reported, files, expected) => {
    expect(resultsOf(ownResults(summary("junit-xml", passed(reported)), files)).map(({ file }) => file)).toEqual(expected);
  });

  it("recounts what is left, and sums two entries of one file", () => {
    const report = summary("junit-xml", passed("a.AlertTest", 2), failed("a.AlertTest$Nested"), failed("scripts/a.test.ts"));
    const own = ownResults(report, runner(["src/test/java/a/AlertTest.java"], ["scripts/a.test.ts"]));
    expect(own).toMatchObject({ source: "junit-xml", total: 3, failed: 1 });
    expect(resultsOf(own)).toEqual([{ ...passed("src/test/java/a/AlertTest.java", 3), failed: 1 }]);
  });

  it("never credits a file of another toolchain, and reads its own output back unchanged", () => {
    const own = ["scripts/a.test.ts", "scripts/deep/b.test.ts"];
    const foreign = ["src/a.test.ts", "src/test/java/a/AlertTest.java"];
    const spelled = fc.constantFrom("a.test.ts", "deep/b.test.ts", ...own, ...foreign, ...foreign.map((file) => `${ROOT}/${file}`), "a.AlertTest", "other.test.ts", "/elsewhere/a.test.ts");
    const reported = fc.uniqueArray(fc.tuple(spelled, fc.boolean()), { minLength: 1, maxLength: 8, selector: ([file]) => file });
    fc.assert(fc.property(reported, fc.constantFrom(".", "scripts"), (entries, cwd) => {
      const report = summary("junit-xml", ...entries.map(([file, passes]) => (passes ? passed(file) : failed(file))));
      const once = ownResults(report, runner(own, foreign, cwd));
      expect(resultsOf(once).filter(({ file }) => foreign.includes(file))).toEqual([]);
      expect(once?.total ?? 0).toBeLessThanOrEqual(report.total);
      // Under the repository root, where its own names are written from.
      expect(once === null ? null : ownResults(once, runner(own, foreign))).toEqual(once);
    }));
  });

  it("leaves a report without per-file results as it is: it credits no file", () => {
    const counts = parseReportSummary(2, 0, "junit-xml", undefined);
    if (counts === null) throw new Error("the fixture is a summary");
    expect(ownResults(counts, runner(["a.test.ts"], []))).toBe(counts);
  });
});

describe("joinedReport: every runner's report, or none", () => {
  const java = summary("junit-xml", passed("a/AlertTest.java"));
  const script = summary("junit-xml", passed("scripts/a.test.ts", 2));
  const both = ["a/AlertTest.java", "scripts/a.test.ts"];

  it("joins the reports of one format, and is a pass only when each file passed", () => {
    const joined = joinedReport(nonEmptyOf(java, script));
    expect(joined).toMatchObject({ source: "junit-xml", total: 3, failed: 0 });
    expect(runPassesTestFiles({ exit: 0, report: joined }, both, ROOT)).toBe(true);
    expect(runPassesTestFiles({ exit: 0, report: joinedReport(nonEmptyOf(java)) }, both, ROOT)).toBe(false);
  });

  it("is no report when one runner left none", () => {
    expect(joinedReport(nonEmptyOf(java, null))).toBeNull();
    expect(joinedReport(nonEmptyOf(null, java))).toBeNull();
  });

  it("returns a single report unchanged, in its own format", () => {
    const json = summary("vitest-json", passed("scripts/a.test.ts"));
    expect(joinedReport(nonEmptyOf(json))).toBe(json);
  });

  it("joins two formats under the JUnit rule: a file that failed to load is one failing testcase", () => {
    const unloaded = summary("vitest-json", { file: "scripts/a.test.ts", executed: 0, failed: 0, skipped: 0, collectionError: true });
    const joined = joinedReport(nonEmptyOf(java, unloaded));
    expect(joined).toMatchObject({ source: "junit-xml", total: 2, failed: 1 });
    expect(resultsOf(joined)[1]).toEqual({ file: "scripts/a.test.ts", executed: 1, failed: 1, skipped: 0, collectionError: true });
  });

  it("keeps a crashed runner's files red beside another runner's report", () => {
    const joined = joinedReport(nonEmptyOf(java, runnerCrashSummary(["scripts/a.test.ts"])));
    expect(joined).toMatchObject({ source: "junit-xml", total: 2, failed: 1 });
    expect(resultsOf(joined)).toEqual([passed("a/AlertTest.java"), { ...failed("scripts/a.test.ts"), collectionError: true }]);
  });

  it("records no per-file results when one of two formats recorded none", () => {
    const counts = parseReportSummary(2, 0, "vitest-json", undefined);
    expect(joinedReport(nonEmptyOf(java, counts))).toMatchObject({ source: "junit-xml", total: 3, files: { kind: "unrecorded" } });
  });
});
