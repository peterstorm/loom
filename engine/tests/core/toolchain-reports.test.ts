/** The reports of a run over several toolchains (loom#322, ADR-0207): what each runner vouches for, and how they join. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { nonEmptyOf } from "../../src/core/orchestration-contract/identity";
import { parseReportSummary, runnerCrashSummary, type TestFileResult, type TestReportSummary } from "../../src/core/structured-test-report";
import { runPassesTestFiles } from "../../src/core/test-files-run-verdict";
import { joinedReport, ownResults, removedResultsNotice, runVerdict, type RanPart, type RunFiles, type RunnerFiles } from "../../src/core/toolchain-reports";
import { runnableRunners, toolchainRuns, type ToolchainRun } from "../../src/core/toolchains";
import { present } from "../fixtures/parse-result";
import { mixedManifest } from "../fixtures/second-toolchain";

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
    ["prefers the file beneath its cwd to a deeper one of its own that ends alike", "x.test.ts", runner(["web/src/x.test.ts", "web/x.test.ts"], [], "web"), ["web/x.test.ts"]],
    ["drops another toolchain's file it ran too","src/x.test.ts", runner(["web/src/x.test.ts"], ["src/x.test.ts"]), []],
    ["drops another toolchain's file it names by a suffix", "x.test.ts", runner([], ["src/x.test.ts", "lib/x.test.ts"]), []],
    ["keeps a file nobody declares as the report wrote it", "scripts/other.test.ts", runner(["scripts/a.test.ts"], ["src/x.test.ts"]), ["scripts/other.test.ts"]],
    ["keeps an absolute path outside the repository", "/elsewhere/a.test.ts", runner(["a.test.ts"], []), ["/elsewhere/a.test.ts"]],
  ])("%s", (_name, reported, files, expected) => {
    const { report, removed } = ownResults(summary("junit-xml", passed(reported)), files);
    expect(resultsOf(report).map(({ file }) => file)).toEqual(expected);
    // Each result is kept or named as removed, never lost.
    expect(removed).toEqual(expected.length === 0 ? [reported] : []);
  });

  it("recounts what is left, and sums two entries of one file", () => {
    const report = summary("junit-xml", passed("a.AlertTest", 2), failed("a.AlertTest$Nested"), failed("scripts/a.test.ts"));
    const { report: own, removed } = ownResults(report, runner(["src/test/java/a/AlertTest.java"], ["scripts/a.test.ts"]));
    expect(own).toMatchObject({ source: "junit-xml", total: 3, failed: 1 });
    expect(resultsOf(own)).toEqual([{ ...passed("src/test/java/a/AlertTest.java", 3), failed: 1 }]);
    expect(removed).toEqual(["scripts/a.test.ts"]);
  });

  it("never credits a file of another toolchain, and reads its own output back unchanged", () => {
    const own = ["scripts/a.test.ts", "scripts/deep/b.test.ts"];
    const foreign = ["src/a.test.ts", "src/test/java/a/AlertTest.java"];
    const spelled = fc.constantFrom("a.test.ts", "deep/b.test.ts", ...own, ...foreign, ...foreign.map((file) => `${ROOT}/${file}`), "a.AlertTest", "other.test.ts", "/elsewhere/a.test.ts");
    const reported = fc.uniqueArray(fc.tuple(spelled, fc.boolean()), { minLength: 1, maxLength: 8, selector: ([file]) => file });
    fc.assert(fc.property(reported, fc.constantFrom(".", "scripts"), (entries, cwd) => {
      const report = summary("junit-xml", ...entries.map(([file, passes]) => (passes ? passed(file) : failed(file))));
      const { report: once } = ownResults(report, runner(own, foreign, cwd));
      if (once === null) throw new Error("a recorded report stays a report");
      expect(resultsOf(once).filter(({ file }) => foreign.includes(file))).toEqual([]);
      expect(once.total).toBeLessThanOrEqual(report.total);
      // Under the repository root, where its own names are written from.
      expect(ownResults(once, runner(own, foreign))).toEqual({ report: once, removed: [] });
    }));
  });

  it("leaves a report without per-file results as it is: it credits no file", () => {
    const counts = parseReportSummary(2, 0, "junit-xml", undefined);
    if (counts === null) throw new Error("the fixture is a summary");
    const { report, removed } = ownResults(counts, runner(["a.test.ts"], []));
    expect(report).toBe(counts);
    expect(removed).toEqual([]);
  });
});

describe("runVerdict: what the parts of one run say together", () => {
  const JAVA = "src/test/java/a/AlertTest.java";
  const SCRIPT = "scripts/a.test.ts";
  const runners = present("the runners of the mixed manifest", runnableRunners(mixedManifest()) ?? undefined);
  const run: RunFiles = { runners, knownTests: [JAVA, SCRIPT], repositoryRoot: ROOT };
  const [javaRun, scriptRun] = toolchainRuns(runners, [JAVA, SCRIPT]);
  const ran = (part: ToolchainRun | undefined, exit: number, report: TestReportSummary | null): RanPart =>
    ({ ...present("a run of the mixed manifest", part), exit, report });

  it("passes only when every runner passed its own files", () => {
    const verdict = runVerdict([ran(javaRun, 0, summary("junit-xml", passed("a.AlertTest"))), ran(scriptRun, 0, summary("junit-xml", passed(SCRIPT)))], run);
    expect(verdict).toMatchObject({ exit: 0, removed: [] });
    expect(resultsOf(verdict.report)).toEqual([passed(JAVA), passed(SCRIPT)]);
  });

  it("keeps the first exit that is not zero, wherever it stands", () => {
    const java = summary("junit-xml", passed("a.AlertTest"));
    expect(runVerdict([ran(javaRun, 0, java), ran(scriptRun, 3, null)], run)).toEqual({ exit: 3, report: null, removed: [] });
    expect(runVerdict([ran(scriptRun, 2, null), ran(javaRun, 3, java)], run).exit).toBe(2);
  });

  it("removes what a runner says of another toolchain's file, and names it with the runner that said it", () => {
    const wide = summary("junit-xml", passed("a.AlertTest"), passed(SCRIPT));
    const verdict = runVerdict([ran(javaRun, 0, wide), ran(scriptRun, 1, summary("junit-xml", failed(SCRIPT)))], run);
    expect(resultsOf(verdict.report)).toEqual([passed(JAVA), failed(SCRIPT)]);
    expect(verdict).toMatchObject({ exit: 1, removed: [{ reportedBy: null, files: [SCRIPT] }] });
    expect(runVerdict([ran(scriptRun, 0, wide)], run).removed).toEqual([{ reportedBy: "scripts", files: ["a.AlertTest"] }]);
  });

  it("keeps the report of a manifest's only runner exactly as it is", () => {
    const only = present("the only runner", runnableRunners(mixedManifest({ toolchains: undefined })) ?? undefined);
    const [part] = toolchainRuns(only, [JAVA]);
    const report = summary("junit-xml", passed("a.AlertTest"), passed(SCRIPT));
    const verdict = runVerdict([ran(part, 0, report)], { ...run, runners: only });
    expect(verdict.report).toBe(report);
    expect(verdict.removed).toEqual([]);
  });

  it("proves no file by a runner that does not own it, and loses no result in silence", () => {
    const spelled = fc.uniqueArray(fc.constantFrom("a.AlertTest", JAVA, SCRIPT, "other.test.ts"), { minLength: 1 });
    const part = fc.record({ exit: fc.integer({ min: 0, max: 3 }), names: spelled });
    fc.assert(fc.property(part, part, (java, script) => {
      const said = (names: readonly string[], pass: boolean) => summary("junit-xml", ...names.map((name) => (pass ? passed(name) : failed(name))));
      // Maven passes all it names and Bun fails all it names, so a result says who gave it.
      const verdict = runVerdict([ran(javaRun, java.exit, said(java.names, true)), ran(scriptRun, script.exit, said(script.names, false))], run);
      const kept = resultsOf(verdict.report);
      expect(kept.filter(({ file, failed: failures }) => (file === JAVA && failures > 0) || (file === SCRIPT && failures === 0))).toEqual([]);
      expect(verdict.exit === 0).toBe(java.exit === 0 && script.exit === 0);
      const removed = verdict.removed.flatMap(({ files }) => files);
      expect(removed.length + kept.reduce((total, { executed }) => total + executed, 0)).toBe(java.names.length + script.names.length);
    }));
  });

  it("tells the operator which runner reported what, and that it proves nothing", () => {
    expect(removedResultsNotice({ reportedBy: null, files: [SCRIPT] })).toBe(
      "the affectedRunner also reported scripts/a.test.ts, which another toolchain's runner owns; that result was removed and proves nothing");
    expect(removedResultsNotice({ reportedBy: scriptRun?.owner ?? null, files: ["a.AlertTest", "b.OtherTest"] })).toBe(
      "the runner of the toolchain `scripts` also reported a.AlertTest, b.OtherTest, which another toolchain's runner owns; those results were removed and prove nothing");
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

  it("joins two reports of one format in that format, whichever it is", () => {
    const json = (file: string) => summary("vitest-json", passed(file));
    expect(joinedReport(nonEmptyOf(json("a.test.ts"), json("scripts/a.test.ts")))).toMatchObject({ source: "vitest-json", total: 2, failed: 0 });
  });

  it("joins two formats under the JUnit rule:a file that failed to load is one failing testcase", () => {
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
