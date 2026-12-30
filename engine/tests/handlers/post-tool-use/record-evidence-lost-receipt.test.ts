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

  it("says nothing of a receipt it read", async () => {
    expect(await recorded(receiptLine(reportingAttempt(), BUG), NOTHING_OWED)).toEqual({ kind: "passthrough" });
  });
});
