/**
 * Claude Code tells the agent of a receipt the recorder could not read, as the
 * call's `additionalContext`, beside whatever the order watch has to say.
 */
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runRecordEvidence, type OrderWatchFn } from "../../../src/handlers/post-tool-use/record-evidence";
import type { OrderWatch } from "../../../src/handlers/write-order-feedback";
import type { HookResult } from "../../../src/types";
import type { SessionRegistry } from "../../../src/machine";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../../fixtures/machine-identities";
import { BUG, receiptLine, reportingAttempt } from "../../fixtures/problem-report";
import { inMemorySessionRegistry } from "../../machine/fake-session-registry";

const session = sessionIdOf("record-evidence-lost-receipt");
const agent = agentIdOf("lost-receipt-implementer");
const ENGINE_CLI = join(import.meta.dirname, "../../../src/cli.ts");
const REPORT = `bun ${ENGINE_CLI} helper report-problem --task T1 --kind bug --file src/a.ts --statement 'x'`;
const LOST = "Loom did not record this `helper report-problem` call: the last output line is not a problem-report receipt.";

async function boundRegistry(): Promise<SessionRegistry> {
  const registry = inMemorySessionRegistry();
  await registry.markActive(session, agent);
  await registry.bind(session, IMPLEMENTER_TYPE, agent);
  return registry;
}

/** What the recorder answers once the helper printed `stdout`, under a watch that says `watch`. */
async function recorded(stdout: string, watch: OrderWatch): Promise<HookResult> {
  const watchFn: OrderWatchFn = () => watch;
  return runRecordEvidence(JSON.stringify({
    session_id: session, agent_id: agent, hook_event_name: "PostToolUse", cwd: "/repo", tool_use_id: "b1",
    tool_name: "Bash", tool_input: { command: REPORT }, tool_response: { stdout, stderr: "", interrupted: false },
  }), await boundRegistry(), undefined, watchFn);
}

const NOTHING_OWED: OrderWatch = { kind: "none" };
const watching = (noticeAfter: Extract<OrderWatch, { kind: "watching" }>["noticeAfter"]): OrderWatch => ({ kind: "watching", noticeAfter });

describe("record-evidence and a receipt it cannot read", () => {
  it.each<[string, OrderWatch]>([
    ["no order is watched", NOTHING_OWED],
    ["the watch stood down", { kind: "stand-down", reason: "graph unreadable" }],
    ["the order owes nothing", watching(() => ({ kind: "none" }))],
  ])("tells the agent when %s", async (_label, watch) => {
    expect(await recorded("half a line", watch)).toEqual({ kind: "post-tool-use-context", context: expect.stringContaining(LOST) });
  });

  it("tells it beside the order's own notice, each in its own paragraph", async () => {
    const result = await recorded("half a line", watching(() => ({ kind: "notice", text: "the order is at risk" })));
    expect(result).toEqual({ kind: "post-tool-use-context", context: expect.stringMatching(/^the order is at risk\n\nLoom did not record/u) });
  });

  it("keeps the operator's word of a notice that failed", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const result = await recorded("half a line", watching(() => ({ kind: "stand-down", reason: "notice broke" })));
    const noted = stderr.mock.calls.map(([chunk]) => String(chunk));
    stderr.mockRestore();
    expect(noted).toEqual([expect.stringContaining("notice broke")]);
    expect(result).toEqual({
      kind: "post-tool-use-context", context: expect.stringContaining(LOST), systemMessage: expect.stringContaining("notice broke"),
    });
  });

  const payload = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify({
    session_id: session, agent_id: agent, hook_event_name: "PostToolUse", cwd: "/repo", tool_use_id: "b1",
    tool_name: "Bash", tool_input: { command: REPORT },
    tool_response: { stdout: receiptLine(reportingAttempt(), BUG), stderr: "", interrupted: false }, ...fields,
  });
  const quietly = async (stdin: string, registry: SessionRegistry): Promise<Readonly<{ result: HookResult; noted: string }>> => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const result = await runRecordEvidence(stdin, registry, undefined, () => NOTHING_OWED);
      return { result, noted: stderr.mock.calls.map(([chunk]) => String(chunk)).join("") };
    } finally {
      stderr.mockRestore();
    }
  };

  it("tells it when the call was launched into the background", async () => {
    const launched = payload({
      tool_input: { command: REPORT, run_in_background: true },
      tool_response: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bash_1" },
    });
    expect(await runRecordEvidence(launched, await boundRegistry(), undefined, () => NOTHING_OWED)).toEqual({
      kind: "post-tool-use-context", context: expect.stringContaining("call: it went to the background"),
    });
  });

  it.each<[string, Partial<SessionRegistry>]>([
    ["the append fails", { appendEvidence: () => { throw new Error("disk full"); } }],
    ["the binding cannot be refreshed", { refreshBindingActivity: () => Promise.reject(new Error("disk full")) }],
  ])("tells it and the operator when %s", async (_label, broken) => {
    const { result, noted } = await quietly(payload({}), { ...await boundRegistry(), ...broken });
    expect(result).toEqual({
      kind: "post-tool-use-context",
      context: expect.stringContaining("Loom did not record this `helper report-problem` call: Loom could not store the record (disk full)."),
      systemMessage: expect.stringMatching(/UNEXPECTED handler exception.*disk full$/u),
    });
    expect(noted).toMatch(/UNEXPECTED handler exception.*disk full\n$/u);
  });

  it("tells only the operator when what could not be stored was no receipt", async () => {
    const broken = { ...await boundRegistry(), appendEvidence: () => { throw new Error("disk full"); } };
    const { result } = await quietly(payload({ tool_input: { command: "ls" } }), broken);
    expect(result).toEqual({ kind: "passthrough", systemMessage: expect.stringContaining("disk full") });
  });

  it("answers in silence for a call it stands down from, and for input that names no call", async () => {
    const silent = { result: { kind: "passthrough" }, noted: "" };
    expect(await quietly(payload({}), inMemorySessionRegistry())).toEqual(silent);
    for (const stdin of ["", " \n", payload({ session_id: undefined }), payload({ tool_name: undefined })]) {
      expect(await quietly(stdin, await boundRegistry())).toEqual(silent);
    }
  });

  it("gives the operator the message of input that is no JSON", async () => {
    const { result } = await quietly("{", await boundRegistry());
    expect(result).toEqual({ kind: "passthrough", systemMessage: expect.stringMatching(/UNEXPECTED handler exception.*\(failing open\): (?!SyntaxError)/u) });
  });

  it("says nothing of a receipt it read", async () => {
    expect(await recorded(receiptLine(reportingAttempt(), BUG), NOTHING_OWED)).toEqual({ kind: "passthrough" });
  });
});
