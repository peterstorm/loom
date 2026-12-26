/** What a revised contract's runs show, and what follows from them (loom#376, ADR-0185). The runs are driven in tests/orchestration/revision-collection-probe.test.ts. */
import { describe, expect, it } from "vitest";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { observeRevisionCollection, readLoadRun, stubsToStage, type ControlRun, type LoadRun, type StubbedRun, type StubbedTry } from "../../src/core/revision-collection";
import { parseRunRoot } from "../../src/core/report-run-root";
import { value } from "../fixtures/parse-result";

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";
const RUN_ROOT = value(parseRunRoot("/copy"));

describe("readLoadRun", () => {
  const exited = (report: Extract<MatrixTestRun, { kind: "exited" }>["report"], signal: string | null = null): MatrixTestRun => ({ kind: "exited", exitCode: 1, signal, report });
  const testcase = (file: string, name: string, failure = "") => `<testcase classname="${file}" name="${name}">${failure}</testcase>`;
  const reported = (...cases: readonly string[]) => exited({ kind: "produced", runRoot: RUN_ROOT,
    bytes: new TextEncoder().encode(`<?xml version="1.0"?><testsuites><testsuite name="s" tests="${cases.length}">${cases.join("")}</testsuite></testsuites>`) });
  const read = (run: MatrixTestRun) => readLoadRun(run, [A, B], ["stderr ends: error: ';' expected"]);

  it("calls files loaded when the report names each, whatever their tests say", () => {
    expect(read(reported(testcase(A, "one", '<failure type="AssertionError" message="1 is not 2"/>'), testcase(B, "two")))).toEqual({ kind: "loaded" });
  });

  it("names each file that did not load, with its exception, even when the report leaves another out", () => {
    expect(read(reported(testcase(A, A, '<failure type="Error" message="no such module"/>')))).toEqual({ kind: "not-loaded", files: [{ file: A, exception: "Error: no such module" }] });
  });

  it("does not blame a file for another one's failure, nor for its class's setup", () => {
    expect(read(reported(testcase("tests/other.test.ts", "tests/other.test.ts", "<failure/>"), testcase(A, "one"), testcase(B, "two")))).toEqual({ kind: "loaded" });
    expect(read(reported(testcase(A, "", '<error type="Docker"/>'), testcase(B, "two")))).toEqual({ kind: "loaded" });
  });

  it("names a file the report leaves out, with how the output ends", () => {
    expect(read(reported(testcase(A, "one")))).toEqual({ kind: "left-out", files: [B], ends: ["stderr ends: error: ';' expected"] });
  });

  it("keeps how a silent runner's output ends, unless something stopped the runner", () => {
    expect(read(exited({ kind: "missing" }))).toEqual({ kind: "no-report", ends: ["stderr ends: error: ';' expected"] });
    expect(read(exited({ kind: "missing" }, "SIGKILL"))).toMatchObject({ kind: "unread", reason: expect.stringContaining("SIGKILL") });
    expect(read(exited({ kind: "unreadable", reason: "too large" }))).toMatchObject({ kind: "unread", reason: expect.stringContaining("too large") });
    expect(read({ kind: "timed-out", elapsedMs: 5 })).toMatchObject({ kind: "unread" });
    expect(read({ kind: "spawn-failed", message: "no node" })).toMatchObject({ kind: "unread", reason: expect.stringContaining("no node") });
  });
});

describe("stubsToStage", () => {
  it("picks the files the engine wrote and the missing ones, and leaves a file someone else wrote", () => {
    const stubs = ["src/written.ts", "src/absent.ts", "src/legacy.ts"].map((path) => ({ path }));
    expect(stubsToStage(stubs, ["./src/written.ts"], ["src/written.ts", "src/legacy.ts"]).map(({ path }) => path)).toEqual(["src/written.ts", "src/absent.ts"]);
    expect(stubsToStage(stubs, [], stubs.map(({ path }) => path))).toEqual([]);
  });
});

describe("observeRevisionCollection", () => {
  const LOADED: LoadRun = { kind: "loaded" };
  const UNREAD: LoadRun = { kind: "unread", reason: "the runner did not finish in time" };
  const BROKEN: LoadRun = { kind: "not-loaded", files: [{ file: A, exception: "Error: x is not a function" }, { file: B, exception: "Error: y" }] };
  const SILENT = { kind: "no-report", ends: ["stderr ends: cannot find symbol"] } as const;
  const LEFT_OUT: LoadRun = { kind: "left-out", files: [B], ends: ["stderr ends: error: x is not defined"] };
  const staged = (run: StubbedRun): StubbedTry => ({ kind: "staged", run: async () => run });
  const silentOver = (control: ControlRun) => staged({ ...SILENT, control: async () => control });
  const observe = (today: LoadRun, stubbed: StubbedTry) => observeRevisionCollection(async () => today, stubbed);
  const UNNEEDED: StubbedTry = { kind: "staged", run: () => Promise.reject(new Error("this try was not needed")) };

  it("asks no more once the tests load, or once nothing can be told", async () => {
    expect(await observe(LOADED, UNNEEDED)).toEqual({ kind: "loads" });
    expect(await observe(UNREAD, UNNEEDED)).toEqual({ kind: "untold", reason: "the runner did not finish in time" });
  });

  it.each<[string, LoadRun]>([["does not load", BROKEN], ["leaves the runner silent", SILENT], ["leaves one out of the report", LEFT_OUT]])("accepts tests that load over their stubs when the repository %s", async (_, today) => {
    expect(await observe(today, staged(LOADED))).toEqual({ kind: "loads" });
  });

  it("refuses each file that does not load over its own stubs, in the runner's words", async () => {
    expect(await observe(SILENT, staged(BROKEN))).toEqual({ kind: "broken", faults: [`'${A}' does not load: Error: x is not a function`, `'${B}' does not load: Error: y`] });
  });

  it("blames the tests for the runner's silence only when it reports without them", async () => {
    expect(await observe(BROKEN, silentOver({ kind: "read", named: ["tests/c.test.ts"], unmatched: 0 }))).toEqual({ kind: "broken",
      faults: ["the runner ends without a report; stderr ends: cannot find symbol, and with one once its acceptance tests are taken away"] });
  });

  it.each<[string, ControlRun]>([
    ["the runner wrote no report", { kind: "unread", reason: "the runner wrote no report" }],
    ["the runner names no other test either", { kind: "read", named: [], unmatched: 3 }],
    ["the repository holds no other test to show that the runner works", { kind: "no-controls" }],
  ])("does not blame them when %s without them", async (why, control) => {
    expect(await observe(SILENT, silentOver(control))).toEqual({ kind: "untold",
      reason: `the runner ends without a report; stderr ends: cannot find symbol, and without its acceptance tests ${why}` });
  });

  it("cannot tell when the stubbed run settles nothing or there are no stubs to try, and keeps what the first run showed", async () => {
    const first = `'${A}' does not load: Error: x is not a function; '${B}' does not load: Error: y. That may be its claimants' code, and `;
    expect(await observe(BROKEN, staged(UNREAD))).toEqual({ kind: "untold", reason: `${first}the try over stubs told nothing: the runner did not finish in time` });
    expect(await observe(BROKEN, staged(LEFT_OUT))).toEqual({ kind: "untold",
      reason: `${first}over stubs the runner's report says nothing of ${B}; stderr ends: error: x is not defined` });
    for (const [today, words] of [[BROKEN, "Error: x is not a function"], [SILENT, "cannot find symbol"]] as const) {
      const seen = await observe(today, { kind: "unavailable", reason: "the contract has no types file" });
      expect(seen).toEqual({ kind: "untold", reason: expect.stringContaining(words) });
      expect(seen).toEqual({ kind: "untold", reason: expect.stringContaining("Loom cannot try it over stubs: the contract has no types file") });
    }
  });
});
