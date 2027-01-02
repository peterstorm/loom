/**
 * The pure half of asking a mutated file's own tests (loom#559, ADR-0208):
 * which tests the affected run found by itself and how long each took, which
 * of them import a file, the order they are asked in, and what the gate says
 * of them. Files are plain text behind a read port.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { directStopCheckTargets, directTestFinder, directTestsForFiles, fileTurn, foundTestsOf, mayStart, NO_MUTATION_EVIDENCE, mutationEvidenceText, repositoryCandidateTests, selectDirectStopCheckTests, type FoundTest } from "../../src/core/direct-tests";
import type { MatrixTestRun, ModuleRead } from "../../src/core/owner-verification/types";
import { MAX_READ_ONCE_REPORT_BYTES } from "../../src/core/structured-test-report";
import { runnableRunners } from "../../src/core/toolchains";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { mixedManifest, runnerWriting } from "../fixtures/second-toolchain";
import { mutationManifest } from "../fixtures/task-mutation";

const produced = (xml: string): MatrixTestRun =>
  ({ kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: new TextEncoder().encode(xml), runRoot: RUN_ROOT } });
const suite = (...cases: readonly (readonly [file: string, time?: string])[]): string =>
  `<testsuites><testsuite name="s" tests="${cases.length}">${cases.map(([file, time], index) =>
    `<testcase classname="${file}" name="case ${index}"${time === undefined ? "" : ` time="${time}"`}/>`).join("")}</testsuite></testsuites>`;

describe("foundTestsOf", () => {
  it("lists each test file of the report once, as a repository path, with what its cases took together", () => {
    const run = produced(suite(["tests/a.test.ts", "0.5"], ["tests/b.test.ts", "2"], ["tests/a.test.ts", "0.25"]));
    expect(foundTestsOf(run, [], "engine")).toEqual([
      { path: "engine/tests/a.test.ts", tookMs: 750 },
      { path: "engine/tests/b.test.ts", tookMs: 2_000 },
    ]);
  });

  it("still reads a report of exactly the byte limit", () => {
    const run = produced(suite(["a.test.ts", "1"]).padEnd(MAX_READ_ONCE_REPORT_BYTES));
    expect(foundTestsOf(run, [], ".")).toEqual([{ path: "a.test.ts", tookMs: 1_000 }]);
  });

  it("reads a path from the runner's own directory, or an absolute one from the root of the run", () => {
    const run = produced(suite(["a.test.ts", "1"], [`${RUN_ROOT}/engine/b.test.ts`, "1"], ["/elsewhere/c.test.ts", "1"]));
    expect(foundTestsOf(run, [], ".").map(({ path }) => path)).toEqual(["a.test.ts", "engine/b.test.ts"]);
    expect(foundTestsOf(run, [], "engine").map(({ path }) => path)).toEqual(["engine/a.test.ts", "engine/b.test.ts"]);
  });

  it("leaves out every file the runner was handed by name: only one it found itself is sure to be found again", () => {
    const run = produced(suite(["tests/a.test.ts", "1"], ["tests/b.test.ts", "1"]));
    expect(foundTestsOf(run, ["engine/tests/a.test.ts", "engine/src/a.ts"], "engine").map(({ path }) => path)).toEqual(["engine/tests/b.test.ts"]);
  });

  it("leaves out what no TypeScript or JavaScript import can lead to", () => {
    expect(foundTestsOf(produced(suite(["com.acme.LedgerTest", "1"], ["src/test/java/LedgerTest.java", "1"], ["tests/ledger_test.py", "1"])), [], ".")).toEqual([]);
  });

  it("passes over a case that names no file, and keeps the others", () => {
    const run = produced('<testsuites><testsuite name="s" tests="2"><testcase name="nameless" time="1"/><testcase classname="a.test.ts" name="works" time="1"/></testsuite></testsuites>');
    expect(foundTestsOf(run, [], ".")).toEqual([{ path: "a.test.ts", tookMs: 1_000 }]);
  });

  it.each([undefined, "", "soon", "-1", "1e9"])("does not know how long a test took whose time reads %s", (time) => {
    expect(foundTestsOf(produced(suite(["a.test.ts", "1"], ["a.test.ts", time])), [], ".")).toEqual([{ path: "a.test.ts", tookMs: null }]);
    expect(foundTestsOf(produced(suite(["a.test.ts", time], ["a.test.ts", "1"])), [], ".")).toEqual([{ path: "a.test.ts", tookMs: null }]);
  });

  it.each<[string, MatrixTestRun]>([
    ["timed out", { kind: "timed-out", elapsedMs: 1 }],
    ["left no report", { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } }],
    ["left a report that is not JUnit", produced("{}")],
    ["left a report cut short", produced("<testsuites><testsuite")],
    ["left a report over the byte limit", produced(suite(["a.test.ts", "1"]).padEnd(MAX_READ_ONCE_REPORT_BYTES + 1))],
  ])("finds nothing in a run that %s", (_how, run) => {
    expect(foundTestsOf(run, [], ".")).toEqual([]);
  });
});

/** The files of a repository behind the read port, and how often each was read. */
function files(texts: Readonly<Record<string, string>>) {
  const reads: string[] = [];
  const read = (path: string): ModuleRead => {
    reads.push(path);
    const text = texts[path];
    return text === undefined ? { kind: "absent" } : { kind: "text", text };
  };
  return { read, reads };
}

const found = (...paths: readonly string[]): readonly FoundTest[] => paths.map((path) => ({ path, tookMs: 1 }));
const LEDGER = "src/ledger.ts";
/** The tests among `texts` that lead to the ledger, in the order they are asked. */
const leadingTo = (texts: Readonly<Record<string, string>>, tests = found(...Object.keys(texts).filter((path) => path.includes(".test.")))) =>
  directTestFinder(tests, files({ [LEDGER]: "export const debit = 1;\n", ...texts }).read)(LEDGER).tests;

describe("directTestFinder", () => {
  it.each([
    ['import { debit } from "../src/ledger";'],
    ['import "../src/ledger.ts";'],
    ['import { debit } from "../src/ledger.js";'],
    ['const { debit } = await import("../src/ledger");'],
    ['const { debit } = require("../src/ledger");'],
    ['export { debit } from "../src/ledger";'],
  ])("finds a test that loads the file by %s", (text) => {
    expect(leadingTo({ "tests/a.test.ts": text })).toEqual(["tests/a.test.ts"]);
  });

  it.each([
    ['import type { Debit } from "../src/ledger";'],
    ['import { type Debit } from "../src/ledger";'],
    ['import { other } from "../src/other";'],
    ['// import { debit } from "../src/ledger";'],
    ['import { helper } from "./helper";'],
    ['import { ledger } from "ledger";'],
  ])("does not find one whose only tie is %s", (text) => {
    expect(leadingTo({ "tests/a.test.ts": text, "src/other.ts": "", "tests/helper.ts": 'import { debit } from "../src/ledger";' })).toEqual([]);
  });

  it("finds a test that reaches the file through re-exports, however many, after those that import the file itself", () => {
    expect(leadingTo({
      "tests/a.test.ts": 'import { debit } from "../src/index";',
      "tests/b.test.ts": 'import { debit } from "../src/ledger";',
      "tests/c.test.ts": 'import { Debit } from "../src/types";',
      "tests/d.test.ts": 'import { debit } from "../src/far";',
      "src/index.ts": 'export { debit } from "./ledger";',
      "src/types.ts": 'export type { Debit } from "./ledger";',
      "src/far.ts": 'export * from "./index";',
    })).toEqual(["tests/b.test.ts", "tests/a.test.ts", "tests/d.test.ts"]);
  });

  it("takes the file a specifier resolves to first, not another one it could name", () => {
    expect(leadingTo({ "tests/a.test.ts": 'import { debit } from "../src/ledger.js";', "src/ledger.js": "" })).toEqual(["tests/a.test.ts"]);
    expect(leadingTo({ "tests/a.test.ts": 'import { debit } from "../src/ledger";', "src/ledger": "" })).toEqual([]);
  });

  it("resolves an alias of the nearest tsconfig, and asks no test by a config it cannot read", () => {
    const test = { "app/tests/a.test.ts": 'import { debit } from "@/ledger";' };
    const paths = JSON.stringify({ compilerOptions: { paths: { "@/*": ["../src/*"] } } });
    expect(leadingTo({ ...test, "app/tsconfig.json": paths })).toEqual(["app/tests/a.test.ts"]);
    expect(leadingTo({ ...test, "app/tsconfig.json": "{" })).toEqual([]);
    expect(leadingTo({ "app/tests/a.test.ts": 'import { debit } from "src/ledger";', "app/jsconfig.json": '{ "compilerOptions": { "baseUrl": ".." } }' })).toEqual(["app/tests/a.test.ts"]);
    expect(leadingTo({ "app/tests/a.test.ts": 'import { debit } from "../../src/ledger";', "app/tsconfig.json": "{" })).toEqual(["app/tests/a.test.ts"]);
  });

  it("puts the test named after the file first, then the fastest known, then those whose time is not known", () => {
    const text = 'import { debit } from "../src/ledger";';
    const tests: readonly FoundTest[] = [
      { path: "tests/unknown.test.ts", tookMs: null }, { path: "tests/slow.test.ts", tookMs: 900 }, { path: "tests/ledger.test.ts", tookMs: 5_000 }, { path: "tests/fast.test.ts", tookMs: 10 },
    ];
    expect(leadingTo(Object.fromEntries(tests.map(({ path }) => [path, text])), tests))
      .toEqual(["tests/ledger.test.ts", "tests/fast.test.ts", "tests/slow.test.ts", "tests/unknown.test.ts"]);
  });

  it("property: a test's time moves it and never decides whether it is asked", () => {
    const text = 'import { debit } from "../src/ledger";';
    const times = fc.array(fc.option(fc.integer({ min: 0, max: 100_000 })), { minLength: 1, maxLength: 8 });
    fc.assert(fc.property(times, (all) => {
      const tests = all.map((tookMs, index): FoundTest => ({ path: `tests/t${index}.test.ts`, tookMs }));
      const asked = leadingTo(Object.fromEntries(tests.map(({ path }) => [path, text])), tests);
      expect([...asked].toSorted()).toEqual(tests.map(({ path }) => path).toSorted());
    }));
  });

  it("reads each source file once, whichever files are asked about", () => {
    const { read, reads } = files({
      [LEDGER]: "", "src/fee.ts": "", "tests/a.test.ts": 'import "../src/ledger.ts";', "tests/b.test.ts": 'import "../src/ledger.ts";\nimport "../src/fee.ts";',
    });
    const leading = directTestFinder(found("tests/a.test.ts", "tests/b.test.ts"), read);
    expect(reads).toEqual([]);
    expect([leading(LEDGER), leading("src/fee.ts")]).toEqual([{ tests: ["tests/a.test.ts", "tests/b.test.ts"], unread: [] }, { tests: ["tests/b.test.ts"], unread: [] }]);
    const sources = reads.filter((path) => path.endsWith(".ts"));
    expect(new Set(sources).size).toBe(sources.length);
  });

  it("passes over a test that is gone, and names each test, module and config that cannot be read", () => {
    const texts: Readonly<Record<string, string>> = { "app/c.test.ts": 'import "@/ledger";', "app/tsconfig.json": "{", "d.test.ts": 'import "./src/index";' };
    const refusing = (...refused: readonly string[]) => (path: string): ModuleRead => {
      if (refused.includes(path)) return { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: "no permission" } };
      const text = texts[path];
      return text === undefined ? { kind: "absent" } : { kind: "text", text };
    };
    const tests = found("a.test.ts", "b.test.ts", "app/c.test.ts", "d.test.ts");
    const { tests: leading, unread } = directTestFinder(tests, refusing("a.test.ts", "src/index.ts"))(LEDGER);
    expect(leading).toEqual([]);
    expect(unread).toEqual([
      "a.test.ts cannot be read: no permission",
      expect.stringMatching(/^import aliases in app are unknown: tsconfig app\/tsconfig\.json does not parse/),
      "src/index.ts cannot be read: no permission",
    ]);
    expect(directTestFinder(found("b.test.ts"), refusing("tsconfig.json"))(LEDGER)).toEqual({ tests: [], unread: ["import aliases in . are unknown: no permission"] });
  });
});

describe("a file's turn", () => {
  const time = fc.integer({ min: 0, max: 1_000_000 });

  it("is an even share of what is left, and the last file's is all of it", () => {
    expect(fileTurn(100, 1_100, 3)).toEqual({ endsMs: 350, stageEndsMs: 1_100 });
    expect(fileTurn(100, 1_100, 0)).toEqual({ endsMs: 1_100, stageEndsMs: 1_100 });
  });

  it("starts no run after it ended, unless that run is owed", () => {
    const turn = fileTurn(0, 1_000, 1);
    expect(mayStart(turn, { nowMs: 499, limitMs: 501, owed: false })).toBe(true);
    expect(mayStart(turn, { nowMs: 500, limitMs: 1, owed: false })).toBe(false);
    expect(mayStart(turn, { nowMs: 500, limitMs: 500, owed: true })).toBe(true);
    expect(mayStart(turn, { nowMs: 501, limitMs: 500, owed: true })).toBe(false);
  });

  it("property: its first run starts exactly when the stage holds that run's limit, however many files come after", () => {
    fc.assert(fc.property(time, time, fc.integer({ min: 0, max: 15 }), fc.integer({ min: 1, max: 1_000_000 }), (nowMs, leftMs, filesToCome, limitMs) => {
      expect(mayStart(fileTurn(nowMs, nowMs + leftMs, filesToCome), { nowMs, limitMs, owed: false })).toBe(leftMs >= limitMs);
    }));
  });
});

describe("mutationEvidenceText", () => {
  const at = (line: number) => ({ path: "src/ledger.ts", line, column: 3 });

  it("says nothing when no test was asked by itself", () => {
    expect(mutationEvidenceText(NO_MUTATION_EVIDENCE)).toEqual([]);
  });

  it("names what each test killed alone, and the tests that could not be asked", () => {
    expect(mutationEvidenceText({
      kills: [{ by: "a.test.ts", mutant: at(2) }, { by: "b.test.ts", mutant: at(4) }, { by: "a.test.ts", mutant: at(9) }],
      notAsked: ["c.test.ts (fails alone)", "d.test.ts (runs no test alone)"],
    })).toEqual([
      "killed by one test file run alone: a.test.ts (src/ledger.ts:2:3, src/ledger.ts:9:3), b.test.ts (src/ledger.ts:4:3)",
      "what the tests that import a mutated file could not say alone: c.test.ts (fails alone), d.test.ts (runs no test alone)",
    ]);
  });
});

describe("repositoryCandidateTests (loom#620)", () => {
  it("keeps only deduplicated TS/JS test files owned by affectedRunner beneath its cwd, excluding already-scheduled tests", () => {
    const manifest = mutationManifest({
      cwd: "engine",
      testFileSuffixes: [".test.ts", "Test.java"],
      toolchains: [{ directory: "engine/scripts", testFileSuffixes: [".test.ts"], affectedRunner: runnerWriting("bun", "scripts.xml", "engine/scripts") }],
    });
    const runners = runnableRunners(manifest);
    if (runners === null || manifest.testFiles === undefined) throw new Error("expected runnable runners and testFiles");
    const tree = [
      "engine/tests/a.test.ts",
      "engine/tests/a.test.ts", // duplicate
      "engine/tests/already.test.ts", // excluded
      "engine/tests/b.test.ts",
      "engine/src/impl.ts", // implementation, not a test
      "engine/scripts/tool.test.ts", // another toolchain
      "outside/c.test.ts", // outside cwd
      "engine/tests/LedgerTest.java", // not TS/JS
    ];
    expect(repositoryCandidateTests(tree, runners, manifest.testFiles, ["engine/tests/already.test.ts"])).toEqual([
      { path: "engine/tests/a.test.ts", tookMs: null },
      { path: "engine/tests/b.test.ts", tookMs: null },
    ]);
  });
});

describe("directTestsForFiles (loom#620)", () => {
  it("returns empty when sourceFiles, found, or cap is empty/non-positive", () => {
    const { read } = files({ [LEDGER]: "export const x = 1;", "tests/a.test.ts": 'import "../src/ledger";' });
    expect(directTestsForFiles([], found("tests/a.test.ts"), read, 5)).toEqual({ tests: [], unread: [] });
    expect(directTestsForFiles([LEDGER], [], read, 5)).toEqual({ tests: [], unread: [] });
    expect(directTestsForFiles([LEDGER], found("tests/a.test.ts"), read, 0)).toEqual({ tests: [], unread: [] });
  });

  it("interleaves direct importers round-robin across changed source files, deduplicating shared tests and honoring the cap", () => {
    const texts: Readonly<Record<string, string>> = {
      "src/hub.ts": "export const h = 1;",
      "src/leaf.ts": "export const l = 1;",
      "tests/hub.test.ts": 'import "../src/hub";',
      "tests/alpha.test.ts": 'import "../src/hub";',
      "tests/shared.test.ts": 'import "../src/hub";\nimport "../src/leaf";',
      "tests/leaf.test.ts": 'import "../src/leaf";',
    };
    const candidates = found("tests/alpha.test.ts", "tests/shared.test.ts", "tests/hub.test.ts", "tests/leaf.test.ts");
    const { read } = files(texts);
    // Round-robin picks hub's namesake first, then leaf's namesake, before hub's second importer.
    expect(directTestsForFiles(["src/hub.ts", "src/leaf.ts"], candidates, read, 2)).toEqual({
      tests: ["tests/hub.test.ts", "tests/leaf.test.ts"],
      unread: [],
    });
    // Full list deduplicates shared.test.ts.
    expect(directTestsForFiles(["src/hub.ts", "src/leaf.ts"], candidates, read, 10)).toEqual({
      tests: ["tests/hub.test.ts", "tests/leaf.test.ts", "tests/alpha.test.ts", "tests/shared.test.ts"],
      unread: [],
    });
  });

  it("deduplicates unread diagnostics across source files", () => {
    const read = (path: string): ModuleRead =>
      path === "tests/broken.test.ts"
        ? { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: "denied" } }
        : { kind: "absent" };
    expect(directTestsForFiles(["src/a.ts", "src/b.ts"], found("tests/broken.test.ts"), read, 5)).toEqual({
      tests: [],
      unread: ["tests/broken.test.ts cannot be read: denied"],
    });
  });

  it("property: output never exceeds cap, contains no duplicates, and is always a subset of found", () => {
    const sources = ["src/a.ts", "src/b.ts", "src/c.ts"] as const;
    fc.assert(fc.property(
      fc.array(fc.subarray([...sources]), { minLength: 0, maxLength: 6 }),
      fc.integer({ min: 0, max: 8 }),
      (importsPerTest, cap) => {
        const texts: Record<string, string> = Object.fromEntries(sources.map((s) => [s, "export const v = 1;"]));
        const candidates: FoundTest[] = [];
        for (const [idx, targets] of importsPerTest.entries()) {
          const testPath = `tests/t${idx}.test.ts`;
          candidates.push({ path: testPath, tookMs: null });
          texts[testPath] = targets.map((t) => `import "../${t.replace(/\.ts$/, "")}";`).join("\n");
        }
        const { tests } = directTestsForFiles(sources, candidates, files(texts).read, cap);
        expect(tests.length).toBeLessThanOrEqual(cap);
        expect(new Set(tests).size).toBe(tests.length);
        const candidateSet = new Set(candidates.map(({ path }) => path));
        for (const test of tests) expect(candidateSet.has(test)).toBe(true);
      },
    ));
  });

  it("excludes another toolchain's files when mixedManifest is passed to repositoryCandidateTests", () => {
    const manifest = mixedManifest();
    const runners = runnableRunners(manifest);
    if (runners === null) throw new Error("expected runners");
    expect(repositoryCandidateTests(["scripts/a.test.ts", "src/test/java/A.java"], runners, manifest.testFiles)).toEqual([]);
  });
});

describe("directStopCheckTargets & selectDirectStopCheckTests (loom#620)", () => {
  it("splits selected paths into own tests and changed TypeScript/JavaScript sources only", () => {
    const manifest = mutationManifest({ testFileSuffixes: [".test.ts", "Test.java"] });
    if (manifest.testFiles === undefined) throw new Error("expected testFiles");
    expect(directStopCheckTargets(
      ["src/hub.ts", "src/Alert.java", "src/hub.test.ts", "src/AlertTest.java", "README.md"],
      manifest.testFiles,
    )).toEqual({
      ownTests: ["src/hub.test.ts", "src/AlertTest.java"],
      changedTsSources: ["src/hub.ts"],
    });
  });

  it("caps direct importers to remaining slots after ownTests, skips scanning when ownTests fills cap, and surfaces unread diagnostics", () => {
    const manifest = mutationManifest({ testFileSuffixes: [".test.ts"] });
    const runners = runnableRunners(manifest);
    if (runners === null || manifest.testFiles === undefined) throw new Error("expected runners and testFiles");
    const texts: Readonly<Record<string, string>> = {
      "src/hub.ts": "export const h = 1;",
      "tests/own.test.ts": 'import "../src/hub";',
      "tests/a.test.ts": 'import "../src/hub";',
      "tests/b.test.ts": 'import "../src/hub";',
    };
    const read = (path: string): ModuleRead => {
      if (path === "tests/unreadable.test.ts") {
        return { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: "EACCES" } };
      }
      const text = texts[path];
      return text === undefined ? { kind: "absent" } : { kind: "text", text };
    };
    const tree = ["tests/own.test.ts", "tests/a.test.ts", "tests/b.test.ts", "tests/unreadable.test.ts"];
    // Cap of 2 keeps own.test.ts + 1 direct importer (remaining = 1) and returns unread diagnostics.
    expect(selectDirectStopCheckTests(["tests/own.test.ts"], ["src/hub.ts"], tree, runners, manifest.testFiles, read, 2)).toEqual({
      tests: ["tests/own.test.ts", "tests/a.test.ts"],
      unread: ["tests/unreadable.test.ts cannot be read: EACCES"],
    });
    // When ownTests already fills cap, no candidate is read.
    const { read: trackingRead, reads } = files(texts);
    expect(selectDirectStopCheckTests(["tests/own.test.ts", "tests/a.test.ts"], ["src/hub.ts"], tree, runners, manifest.testFiles, trackingRead, 2)).toEqual({
      tests: ["tests/own.test.ts", "tests/a.test.ts"],
      unread: [],
    });
    expect(reads).toEqual([]);
  });
});
