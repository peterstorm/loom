/**
 * A Pi child hears that its helper call was not recorded, and so does a
 * `claude` or `agy` that stands in for one: Loom's own extension, in Pi's own
 * runner, with a real write grant and ledger. Only the program is missing.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openCliChildSession, type CliChildSession } from "../../../pi/cli-child-session";
import { injectPiWriteGrant, issuePiWriteGrant } from "../../../pi/write-grant";
import { agyDialect } from "../../src/core/agy-child-tools";
import { claudeDialect } from "../../src/core/claude-child-tools";
import type { ChildDialect, HookAnswer, PiChildResult } from "../../src/core/cli-child-dialect";
import { fsSessionRegistry } from "../../src/machine";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { IMPLEMENTER_TYPE, sessionIdOf } from "../fixtures/machine-identities";
import { value } from "../fixtures/parse-result";
import { BUG, receiptLine, reportingAttempt } from "../fixtures/problem-report";
import { graphFixture } from "../fixtures/task-lifecycle";

const PARENT = sessionIdOf("pi-lost-receipt-parent");
const ENGINE_CLI = join(import.meta.dirname, "../../src/cli.ts");
const COMMAND = `bun ${ENGINE_CLI} helper report-problem --task T1 --kind bug --file src/ledger.ts --statement 'x'`;
const RECEIPT = receiptLine(reportingAttempt(), BUG);
const LOST = "report-problem: T1 reports a bug";
const NOTICE = "Loom did not record this `helper report-problem` call: the last output line is not a problem-report receipt.";

let root: string;
let cwd: string;
let subagentDir: string | undefined;
let session: CliChildSession;

beforeEach(async () => {
  root = canonicalTempDir("loom-pi-lost-receipt-");
  subagentDir = process.env.LOOM_SUBAGENT_DIR;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  cwd = join(root, "project");
  const taskGraphPath = join(cwd, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(cwd, ".claude", "state"), { recursive: true });
  writeFileSync(taskGraphPath, JSON.stringify(graphFixture([])));
  const grant = issuePiWriteGrant({
    agent: IMPLEMENTER_TYPE, taskId: "T1", cwd, taskGraphPath, evidenceLedger: { sessionId: PARENT, agentType: IMPLEMENTER_TYPE },
  });
  session = await openCliChildSession({
    cwd, prompt: injectPiWriteGrant("Task ID: T1", grant), systemPrompt: `<!-- LOOM_PI_AGENT_ID:${IMPLEMENTER_TYPE} -->\nYou implement.`,
  });
});

afterEach(async () => {
  await session.close();
  if (subagentDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
  else process.env.LOOM_SUBAGENT_DIR = subagentDir;
  rmSync(root, { recursive: true, force: true });
});

const recorded = (): readonly string[] => fsSessionRegistry.readEvidence(PARENT).map(({ event }) => event.kind);

/** What the program's model is told of a finished call, by the program's own dialect. */
async function answerTo(dialect: ChildDialect, payload: unknown): Promise<HookAnswer> {
  const report = dialect.read(payload);
  if (report.kind !== "after") throw new Error(`no finished call was read: ${JSON.stringify(report)}`);
  const { result, answer } = value(report.ended);
  return answer(await session.judge.after(result)).answer;
}

const claudeEnded = (stdout: string, stderr = "") => ({
  hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: COMMAND }, tool_use_id: "call-1", cwd,
  tool_response: { stdout, stderr, interrupted: false },
});
const claude = () => claudeDialect(cwd, (payload) => payload);

describe("a receipt that was lost on the way to a Pi child's recorder", () => {
  it("is told in the result Pi shows the child, and one that was read is not", async () => {
    const ended = (text: string, toolCallId: string): PiChildResult => ({
      type: "tool_result", toolName: "bash", toolCallId, input: { command: COMMAND }, content: [{ type: "text", text }], isError: false, details: undefined,
    });
    const lost = await session.judge.after(ended(LOST, "call-1"));
    expect(lost.content[0]).toEqual({ type: "text", text: LOST });
    expect(lost.content.slice(1).map(({ text }) => text).join("")).toContain(NOTICE);
    expect(recorded()).toEqual([]);

    const read = ended(`${LOST}\n${RECEIPT}`, "call-2");
    expect((await session.judge.after(read)).content).toEqual(read.content);
    expect(recorded()).toEqual(["ProblemReport"]);
  });

  it("is told to a `claude` child beside the result", async () => {
    const { exit, stdout } = await answerTo(claude(), claudeEnded(LOST));
    expect(exit).toBe(0);
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain(NOTICE);
  });

  it("is told to an `agy` child in the result it shows its model", async () => {
    const result = `Command exited with code 0.\n\nCommand output:\n${LOST}\r\n`;
    const { stdout } = await answerTo(agyDialect(() => null), {
      hookEventName: "PostToolUse", conversationId: "ec30d7f0-b8ae-400f-b883-96bd326c3d18", stepIdx: 4, result, error: "",
      toolCall: { name: "run_command", args: { CommandLine: COMMAND } },
    });
    expect(JSON.parse(stdout).overwriteResult).toContain(NOTICE);
  });
});

describe("a `claude` child's receipt", () => {
  it("is read although the helper wrote to its error output too, as a test run does", async () => {
    expect(await answerTo(claude(), claudeEnded(RECEIPT, "the runner's own output"))).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(recorded()).toEqual(["ProblemReport"]);
  });
});
