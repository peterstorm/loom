/**
 * Bun runs record the collection errors Bun's JUnit reporter leaves out
 * (ADR-0064). Bun omits a test file that fails to load from its JUnit report,
 * and writes no report at all when every file of the run fails to load; its
 * console is where the fact lives. Capture joins the two only for an explicit
 * `bun test --reporter=junit --reporter-outfile=…` run whose non-zero exit Loom
 * attributes to that segment, and never beside a report that cannot vouch.
 *
 * The console and JUnit fixtures are real Bun output from the probe project
 * (`scripts/bun-console-probe.ts`): `a.test.ts` imports a module that does not
 * exist, `b.test.ts` passes, `c.test.ts` has one failing testcase. Every
 * recorded release runs every case; `bun-console-pinned-release.test.ts` holds
 * the installed Bun to the pinned release's recording.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeToolCall, piToolCall } from "../../src/core/harness-tool-call";
import type { HarnessToolCall } from "../../src/machine/harness-tool-call-types";
import { extractEvidence } from "../../src/machine/extract-evidence";
import { findReport } from "../../src/machine/report-discovery";
import { judgeTestRun } from "../../src/machine/test-report";
import type { TestFileResult } from "../../src/core/structured-test-report";
import type { BunVersion } from "../../scripts/bun-version-pin";
import { bunFixture, optionalBunFixture, RECORDED_BUN_RELEASES } from "../fixtures/bun-console-fixtures";
import { AGENT_COMMAND_ORIGIN } from "../../src/machine/types";

/** One release's recordings. `MIXED_CONSOLES` is every console the release
 *  recorded for the mixed run: the agent one, then the plain one when the
 *  release has it. */
const recordingsOf = (release: BunVersion) => {
  const agent = bunFixture(release, "mixed.console.txt");
  const plain = optionalBunFixture(release, "mixed.plain.console.txt");
  return {
    MIXED_CONSOLE: agent,
    MIXED_CONSOLES: plain === null ? [agent] : [agent, plain],
    MIXED_JUNIT: bunFixture(release, "mixed.junit.xml"),
    LOAD_FAILURE_CONSOLE: bunFixture(release, "load-failure-only.console.txt"),
  };
};

const result = (file: string, executed: number, failed: number, collectionError = false): TestFileResult =>
  ({ file, executed, failed, skipped: 0, collectionError });

let dir: string;
let report: string;
let command: string;
const times = () => ({ nowMs: Date.now(), callStartMs: Date.now() - 1_000 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loom-bun-console-"));
  report = join(dir, "bun.junit.xml");
  command = `bun test --reporter=junit --reporter-outfile=${report} src/a.test.ts`;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const quietly = <T>(run: () => T): T => {
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    return run();
  } finally {
    spy.mockRestore();
  }
};

describe.each(RECORDED_BUN_RELEASES)("findReport — Bun %s console collection errors", (release) => {
  const { MIXED_CONSOLE, MIXED_CONSOLES, MIXED_JUNIT, LOAD_FAILURE_CONSOLE } = recordingsOf(release);

  it("mints a bun-console summary when every file failed to load and Bun wrote no JUnit report", () => {
    const summary = findReport(command, dir, { output: LOAD_FAILURE_CONSOLE, exit: 1 }, times());
    expect(summary).toMatchObject({ total: 1, failed: 1, source: "bun-console" });
    expect(summary?.files).toEqual({ kind: "recorded", results: [result("src/a.test.ts", 1, 1, true)] });
    expect(judgeTestRun(1, summary)).toEqual({ verdict: "trusted-fail" });
  });

  it("joins the JUnit report with the file it left out, to Bun's own totals (5 tests, 2 failing), from every recorded console", () => {
    // The plain console's passing sections name no error, so it joins alike.
    writeFileSync(report, MIXED_JUNIT);
    for (const output of MIXED_CONSOLES) {
      const summary = findReport(command, dir, { output, exit: 1 }, times());
      expect(summary).toMatchObject({ total: 5, failed: 2, source: "junit-xml" });
      expect(summary?.files).toEqual({
        kind: "recorded",
        results: [result("src/b.test.ts", 1, 0), result("src/c.test.ts", 3, 1), result("src/a.test.ts", 1, 1, true)],
      });
    }
  });

  it("reads no console without a non-zero exit attributed to the Bun segment", () => {
    for (const exit of [null, 0]) {
      expect(quietly(() => findReport(command, dir, { output: LOAD_FAILURE_CONSOLE, exit }, times())), String(exit)).toBeNull();
    }
    writeFileSync(report, MIXED_JUNIT);
    expect(findReport(command, dir, { output: MIXED_CONSOLE, exit: null }, times())).toMatchObject({ total: 4, failed: 1 });
  });

  it("never lets the console vouch beside a JUnit report that cannot: vetoed, stale, malformed or without a stamp", () => {
    const run = { output: MIXED_CONSOLE, exit: 1 };
    writeFileSync(report, MIXED_JUNIT);
    expect(quietly(() => findReport(command, dir, run, times(), () => true))).toBeNull();
    expect(quietly(() => findReport(command, dir, run, { nowMs: Date.now(), callStartMs: null }))).toBeNull();
    expect(quietly(() => findReport(command, dir, run, { nowMs: Date.now(), callStartMs: Date.now() + 60_000 }))).toBeNull();
    writeFileSync(report, '<testsuite tests="1" failures="2"/>');
    expect(quietly(() => findReport(command, dir, run, times()))).toBeNull();
  });

  it("never lets the console vouch beside an outfile path that exists but cannot be inspected", () => {
    // ENOTDIR, not ENOENT: the path runs through a regular file, so absence is
    // unproven and the run stays untrusted, console and all.
    writeFileSync(join(dir, "plain-file"), "not a directory");
    const blocked = `bun test --reporter=junit --reporter-outfile=${join(dir, "plain-file", "bun.junit.xml")} src/a.test.ts`;
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(findReport(blocked, dir, { output: LOAD_FAILURE_CONSOLE, exit: 1 }, times())).toBeNull();
      expect(spy.mock.calls.map((call) => String(call[0])).join("")).toContain("cannot inspect Bun JUnit report");
    } finally {
      spy.mockRestore();
    }
  });

  it("says on stderr when collection errors cannot join a JUnit report without per-file results", () => {
    writeFileSync(report, '<testsuite tests="3" failures="1"/>');
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const summary = findReport(command, dir, { output: LOAD_FAILURE_CONSOLE, exit: 1 }, times());
      expect(summary).toMatchObject({ total: 3, failed: 1, source: "junit-xml", files: { kind: "unrecorded" } });
      expect(spy.mock.calls.map((call) => String(call[0])).join(""))
        .toContain("console's collection errors (src/a.test.ts) cannot join it");
    } finally {
      spy.mockRestore();
    }
  });

  it("reads no console for a Bun run that names no JUnit reporter", () => {
    expect(findReport("bun test src/a.test.ts", dir, { output: LOAD_FAILURE_CONSOLE, exit: 1 }, times())).toBeNull();
  });
});

describe.each(RECORDED_BUN_RELEASES)("a red Bun %s run that never loads, through each harness's recorder path", (release) => {
  const { LOAD_FAILURE_CONSOLE } = recordingsOf(release);
  const finder = (segment: string, run: { output: string; exit: number | null }) => findReport(segment, dir, run, times());
  const testRunOf = (call: HarnessToolCall) => extractEvidence(call, finder).events.find((event) => event.kind === "TestRun");

  it("Claude Code: a PostToolUseFailure carrying Bun's console records the collection error", () => {
    const call = claudeToolCall({
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: "toolu_red",
      error: `Exit code 1\n${LOAD_FAILURE_CONSOLE}`,
      cwd: dir,
    });
    expect(testRunOf(call)).toMatchObject({
      kind: "TestRun", origin: AGENT_COMMAND_ORIGIN,
      exit: 1,
      report: { total: 1, failed: 1, source: "bun-console", files: { kind: "recorded", results: [result("src/a.test.ts", 1, 1, true)] } },
    });
  });

  it("Pi: an error bash result carrying Bun's console records the same collection error", () => {
    const call = piToolCall({
      toolName: "bash",
      toolCallId: "pi_red",
      input: { command },
      content: [{ type: "text", text: `${LOAD_FAILURE_CONSOLE}\nCommand exited with code 1` }],
      isError: true,
    }, dir);
    expect(testRunOf(call)).toMatchObject({ kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, exit: 1, report: { source: "bun-console", total: 1, failed: 1 } });
  });

  it("a later segment that owns the line's exit cannot plant console facts for the Bun run", () => {
    const call = claudeToolCall({
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: `${command}; false` },
      tool_use_id: "toolu_planted",
      error: `Exit code 1\n${LOAD_FAILURE_CONSOLE}`,
      cwd: dir,
    });
    expect(quietly(() => testRunOf(call))).toMatchObject({ kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, exit: null, report: null });
  });
});
