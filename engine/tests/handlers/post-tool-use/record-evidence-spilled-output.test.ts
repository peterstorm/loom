/**
 * loom#241 end to end through the real recorder: a `helper run-tests` call
 * whose output Claude Code spilled to a file still mints its engine-run
 * TestRun. The receipt is the last line of the whole output, past the
 * 30 000-character head the harness keeps in `tool_response.stdout`, so
 * without the read-back a long failing Maven run (the red I6 needs) mints
 * nothing and a test-first Task settles `red-missing`. A spill the recorder
 * cannot restore mints nothing and names the cause on stderr.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  readPersistedOutputFile,
  runRecordEvidence,
  type ReadPersistedOutput,
} from "../../../src/handlers/post-tool-use/record-evidence";
import { formatEngineTestRunReceipt } from "../../../src/core/engine-test-run";
import { parseReportSummary } from "../../../src/core/structured-test-report";
import { epochOf, eventsForEpoch } from "../../../src/machine";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { preImplementationScope } from "../../fixtures/engine-run-policy";
import { SPILL_HEAD_CHARACTERS, spilledBashResponse } from "../../fixtures/claude-spilled-payload";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../../fixtures/machine-identities";
import { inMemorySessionRegistry } from "../../machine/fake-session-registry";

const temp = canonicalTempDir("loom-record-evidence-spill-");
const repo = join(temp, "repo");
mkdirSync(repo, { recursive: true });

afterAll(() => {
  rmSync(temp, { recursive: true, force: true });
});

const ENGINE_CLI = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));
const TEST_FILE = "src/test/java/dk/acme/JobNameTest.java";
const COMMAND = `bun '${ENGINE_CLI}' helper run-tests --files '${TEST_FILE}'`;

const session = sessionIdOf("spill-claude-session");
const agent = agentIdOf("claude-impl-spill");

/** The whole output of a failing run: a long compiler log, then the receipt. */
function wholeOutput(): string {
  const report = parseReportSummary(1, 1, "runner-crash", {
    kind: "recorded", results: [{ file: TEST_FILE, executed: 1, failed: 1, skipped: 0, collectionError: true }],
  });
  if (report === null) throw new Error("fixture report must reconcile");
  const receipt = formatEngineTestRunReceipt({
    repositoryRoot: repo, manifestDigest: "a".repeat(64), files: [TEST_FILE], exit: 1, report,
    scope: preImplementationScope([]),
  });
  return `--- runner stdout ---\n${"[ERROR] cannot find symbol: class JobName\n".repeat(1_000)}${receipt}\n`;
}

/** The engine-run TestRuns the epoch holds once one spilled PostToolUse payload was delivered. */
const deliverSpilled = async (whole: string, spilledFile: string) => (await delivered(whole, spilledFile)).runs;

/** Deliver one spilled PostToolUse payload; returns the handler's answer and the engine-run TestRuns the epoch holds. */
async function delivered(whole: string, spilledFile: string, read?: ReadPersistedOutput) {
  const registry = inMemorySessionRegistry();
  await registry.markActive(session, agent);
  await registry.bind(session, IMPLEMENTER_TYPE, agent);
  await registry.recordCallStart(session, "red", Date.now());
  const payload = {
    session_id: session, agent_id: agent, cwd: repo, tool_use_id: "red",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: COMMAND },
    tool_response: spilledBashResponse(whole, spilledFile),
  };
  // An undefined reader takes the handler's default: the real file read.
  const result = await runRecordEvidence(JSON.stringify(payload), registry, read, () => ({ kind: "none" }));
  const runs = eventsForEpoch(registry.readEvidence(session), epochOf(agent, IMPLEMENTER_TYPE))
    .filter((event) => event.kind === "TestRun" && event.origin.kind === "engine-run");
  return { result, runs };
}

/** Run `body` with stderr captured; returns what was written to it. */
async function capturingStderr(body: () => Promise<void>): Promise<string> {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await body();
    return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    stderr.mockRestore();
  }
}

describe("record-evidence restores Claude Code's spilled Bash output", () => {
  it("mints the engine-run TestRun whose receipt is only in the spilled file", async () => {
    const whole = wholeOutput();
    expect(whole.length).toBeGreaterThan(SPILL_HEAD_CHARACTERS);
    const file = join(temp, "spilled.txt");
    writeFileSync(file, whole);

    const runs = await deliverSpilled(whole, file);

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "TestRun", exit: 1, command: COMMAND, origin: { kind: "engine-run", repositoryRoot: repo } });
  });

  it("mints nothing, and names the size, when the spilled file no longer holds the reported bytes", async () => {
    const whole = wholeOutput();
    const file = join(temp, "spilled-grown.txt");
    writeFileSync(file, `${whole}one more line\n`);
    const note = await capturingStderr(async () => {
      expect(await deliverSpilled(whole, file)).toEqual([]);
    });
    expect(note).toContain("could not be read back whole (the file now holds");
  });

  it("mints nothing when a same-size file does not begin with the head the harness kept", async () => {
    const whole = wholeOutput();
    const file = join(temp, "spilled-swapped.txt");
    writeFileSync(file, `X${whole.slice(1)}`);
    const note = await capturingStderr(async () => {
      expect(await deliverSpilled(whole, file)).toEqual([]);
    });
    expect(note).toContain("the file does not begin with the output the harness kept");
  });

  it("mints nothing, and names the error, when the spilled file is unreadable", async () => {
    const note = await capturingStderr(async () => {
      expect(await deliverSpilled(wholeOutput(), join(temp, "missing.txt"))).toEqual([]);
    });
    expect(note).toContain("the file is unreadable:");
  });

  it.each<[string, ReturnType<ReadPersistedOutput>]>([
    ["it is over the 67108864-byte read-back cap", { kind: "over-cap" }],
    ["the file now holds 7 bytes", { kind: "size-mismatch", actualBytes: 7 }],
    ["the file is unreadable: gone", { kind: "unreadable", error: "gone" }],
    ["the file does not begin with the output the harness kept", { kind: "read", text: "another output" }],
  ])("tells the agent that %s, and never to repeat the call unchanged", async (cause, found) => {
    await capturingStderr(async () => {
      expect((await delivered(wholeOutput(), "/spill", () => found)).result).toEqual({
        kind: "post-tool-use-context",
        context: expect.stringContaining(
          `call: Claude Code moved its long output to a file, which could not be read back whole (${cause}). The run proves nothing for your Task, ` +
            "although the command succeeded. The same command would print as much again, so do not repeat it unchanged: name fewer test files in each call.",
        ),
      });
    });
  });

  it("keeps the parser's own reason for an output that was restored whole and ends in no receipt", async () => {
    const whole = "x".repeat(SPILL_HEAD_CHARACTERS + 1);
    expect((await delivered(whole, "/spill", () => ({ kind: "read", text: whole }))).result).toEqual({
      kind: "post-tool-use-context", context: expect.stringContaining("call: the last output line is not an engine test-run receipt."),
    });
  });

  it("refuses a spill over the read-back cap without touching the file", () => {
    const tooLarge = 64 * 1024 * 1024 + 1;
    expect(readPersistedOutputFile({ path: join(temp, "never-created.txt"), bytes: tooLarge, head: "" }))
      .toEqual({ kind: "over-cap" });
  });
});
