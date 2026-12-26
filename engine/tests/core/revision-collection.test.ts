/** What a revised contract's runs show, and what follows from them (loom#376, ADR-0185). The runs are driven in tests/orchestration/revision-collection-probe.test.ts. */
import { describe, expect, it } from "vitest";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { observeRevisionCollection, readLoadRun, type LoadRun, type StubbedTries } from "../../src/core/revision-collection";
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

  it("cannot tell of a file the report leaves out", () => {
    expect(read(reported(testcase(A, "one")))).toEqual({ kind: "unread", reason: `the runner's report says nothing of ${B}` });
  });

  it("keeps how a silent runner's output ends, unless something stopped the runner", () => {
    expect(read(exited({ kind: "missing" }))).toEqual({ kind: "no-report", ends: ["stderr ends: error: ';' expected"] });
    expect(read(exited({ kind: "missing" }, "SIGKILL"))).toMatchObject({ kind: "unread", reason: expect.stringContaining("SIGKILL") });
    expect(read(exited({ kind: "unreadable", reason: "too large" }))).toMatchObject({ kind: "unread", reason: expect.stringContaining("too large") });
    expect(read({ kind: "timed-out", elapsedMs: 5 })).toMatchObject({ kind: "unread" });
    expect(read({ kind: "spawn-failed", message: "no node" })).toMatchObject({ kind: "unread", reason: expect.stringContaining("no node") });
  });
});

describe("observeRevisionCollection", () => {
  const LOADED: LoadRun = { kind: "loaded" };
  const UNREAD: LoadRun = { kind: "unread", reason: "the runner did not finish in time" };
  const BROKEN: LoadRun = { kind: "not-loaded", files: [{ file: A, exception: "Error: x is not a function" }, { file: B, exception: "Error: y" }] };
  const SILENT: LoadRun = { kind: "no-report", ends: ["stderr ends: cannot find symbol"] };
  const never = () => Promise.reject(new Error("this try was not needed"));
  const staged = (run: LoadRun, control: () => Promise<string | null> = never): StubbedTries => ({ kind: "staged", run: async () => run, control });
  const observe = (today: LoadRun, stubbed: StubbedTries) => observeRevisionCollection(async () => today, stubbed);
  const UNNEEDED: StubbedTries = { kind: "staged", run: never, control: never };

  it("asks no more once the tests load, or once nothing can be told", async () => {
    expect(await observe(LOADED, UNNEEDED)).toEqual({ kind: "loads" });
    expect(await observe(UNREAD, UNNEEDED)).toEqual({ kind: "untold", reason: "the runner did not finish in time" });
  });

  it.each([["does not load", BROKEN], ["leaves the runner silent", SILENT]])("accepts tests that load over their stubs when the repository %s", async (_, today) => {
    expect(await observe(today, staged(LOADED))).toEqual({ kind: "loads" });
  });

  it("refuses each file that does not load over its own stubs, in the runner's words", async () => {
    expect(await observe(SILENT, staged(BROKEN))).toEqual({ kind: "broken", faults: [`'${A}' does not load: Error: x is not a function`, `'${B}' does not load: Error: y`] });
  });

  it("blames the tests for the runner's silence only when it reports without them", async () => {
    expect(await observe(BROKEN, staged(SILENT, async () => null))).toEqual({ kind: "broken",
      faults: ["the runner ends without a report; stderr ends: cannot find symbol, and with one once its acceptance tests are taken away"] });
    expect(await observe(SILENT, staged(SILENT, async () => "the runner wrote no report"))).toEqual({ kind: "untold",
      reason: "the runner ends without a report; stderr ends: cannot find symbol, and without its acceptance tests the runner wrote no report" });
  });

  it("cannot tell when the stubbed run cannot be read, or there are no stubs to try", async () => {
    expect(await observe(BROKEN, staged(UNREAD))).toEqual({ kind: "untold", reason: "the runner did not finish in time" });
    for (const [today, words] of [[BROKEN, "Error: x is not a function"], [SILENT, "cannot find symbol"]] as const) {
      const seen = await observe(today, { kind: "unavailable", reason: "the contract has no types file" });
      expect(seen).toEqual({ kind: "untold", reason: expect.stringContaining(words) });
      expect(seen).toEqual({ kind: "untold", reason: expect.stringContaining("Loom cannot try it over stubs: the contract has no types file") });
    }
  });
});
