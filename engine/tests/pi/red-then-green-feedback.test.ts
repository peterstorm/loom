/**
 * In-flight I6 feedback in a Pi child (ADR-0124): the attempt the child's
 * write grant names, the `tool_call` refusal of the write that would break
 * the order, and the notice appended to a `tool_result` — read through the
 * same shell and the same epoch the Pi evidence recorder writes.
 */

import { attemptRootAt } from "../fixtures/attempt-code-root";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPiRedThenGreenFeedback,
  piRedThenGreenAttempt,
  withRedThenGreenNotice,
} from "../../../pi/red-then-green-feedback";
import { createPiChildWriteGrants, type ActiveChildWriteGrant, type PiChildWriteGrants } from "../../../pi/child-write-grant";
import { createPiEvidenceRecorder } from "../../../pi/evidence-recorder";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import type { RedThenGreenFeedbackPorts, RedThenGreenWatch } from "../../src/handlers/red-then-green-feedback";
import { productionRedThenGreenFeedbackPorts } from "../../src/handlers/red-then-green-feedback";
import { epochOf, type SessionRegistry, type SessionTaskGraphPointerBinding } from "../../src/machine";
import type { PiEvidenceLedgerAddress } from "../../src/machine/harness-tool-call-types";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../fixtures/machine-identities";
import { OWED_ERA, i6Graph, requiredTask } from "../fixtures/red-then-green-status-fixtures";
import { IMPL, ROOT, TEST_A, render, renderAll, type Step } from "../fixtures/red-then-green-epochs";
import { inMemorySessionRegistry } from "../machine/fake-session-registry";

const COMMANDS = loomCommandsAt("/loom");

const parent = sessionIdOf("pi-rtg-parent");
const child = sessionIdOf("pi-rtg-child");
const grantAgent = agentIdOf("pi-grant-0123456789abcdef");
const epoch = epochOf(grantAgent, IMPLEMENTER_TYPE);
const address: PiEvidenceLedgerAddress = { sessionId: parent, agentType: IMPLEMENTER_TYPE };
const pointer = { directory: "/state", pointerName: "p", registryName: "r", target: "/graph.json" } as unknown as SessionTaskGraphPointerBinding;
const GRAPH_PATH = "/repo/.claude/state/active_task_graph.json";
const implementationGrant: ActiveChildWriteGrant = {
  kind: "active", agentId: grantAgent, pointerBinding: pointer, evidenceLedger: address,
  implementationTask: { taskId: "T1", taskGraphPath: GRAPH_PATH },
};
const GRAPH = i6Graph([requiredTask("T1", OWED_ERA)]);

const ctx = { cwd: ROOT, sessionManager: { getSessionId: () => child } };

const grantsWith = (grant: ActiveChildWriteGrant): PiChildWriteGrants => {
  const grants = createPiChildWriteGrants();
  grants.active.set(child, grant);
  return grants;
};

const fixturePorts = (registry: SessionRegistry, overrides: Partial<RedThenGreenFeedbackPorts> = {}): RedThenGreenFeedbackPorts => ({
  ...productionRedThenGreenFeedbackPorts(COMMANDS, registry),
  loadGraph: () => GRAPH,
  repositoryRoot: () => ({ ok: true, root: attemptRootAt(ROOT) }),
  ...overrides,
});

const ledgerWith = (steps: readonly Step[]): SessionRegistry => {
  const registry = inMemorySessionRegistry();
  if (steps.length > 0) registry.appendEvidence(parent, epoch, renderAll(steps));
  return registry;
};

const writeImpl = { toolName: "write", input: { path: IMPL, content: "x" } };
const redirectImpl = { toolName: "bash", input: { command: `printf x > ${IMPL}` } };

describe("piRedThenGreenAttempt", () => {
  it("is the grant's Task under the epoch the evidence recorder appends to", () => {
    expect(piRedThenGreenAttempt(implementationGrant, false))
      .toEqual({ kind: "attempt", attempt: { taskGraphPath: GRAPH_PATH, taskId: "T1", ledger: parent, epoch } });
  });

  it("is none for a phase grant, an unaddressed grant or cleanup debt, and a stand-down for a rejected grant", () => {
    const { implementationTask: _task, ...phase } = implementationGrant;
    const { evidenceLedger: _ledger, ...unaddressed } = implementationGrant;
    expect(piRedThenGreenAttempt(phase, false)).toEqual({ kind: "none" });
    expect(piRedThenGreenAttempt(unaddressed, false)).toEqual({ kind: "none" });
    expect(piRedThenGreenAttempt({ ...implementationGrant, kind: "roster-cleanup-pending", pointerBinding: null }, false)).toEqual({ kind: "none" });
    expect(piRedThenGreenAttempt(undefined, false)).toEqual({ kind: "none" });
    expect(piRedThenGreenAttempt(implementationGrant, true)).toEqual({ kind: "stand-down", reason: expect.stringContaining("rejected") });
  });
});

describe("guardToolCall", () => {
  it("blocks the first implementation write before any red, by write tool or shell redirect", () => {
    const feedback = createPiRedThenGreenFeedback(grantsWith(implementationGrant), fixturePorts(ledgerWith(["write-test"])));
    for (const event of [writeImpl, redirectImpl]) {
      const block = feedback.guardToolCall(event, ctx);
      expect(block?.block).toBe(true);
      expect(block?.reason).toContain("proof:red-then-green-unproven:red-missing");
      expect(block?.reason).toContain(IMPL);
    }
  });

  it("admits the write after a recorded red, and a test-file write before it", () => {
    expect(createPiRedThenGreenFeedback(grantsWith(implementationGrant), fixturePorts(ledgerWith(["red"]))).guardToolCall(writeImpl, ctx))
      .toBeUndefined();
    expect(createPiRedThenGreenFeedback(grantsWith(implementationGrant), fixturePorts(ledgerWith([])))
      .guardToolCall({ toolName: "edit", input: { path: TEST_A } }, ctx)).toBeUndefined();
  });

  it("admits a call with no write, or a child with no implementation grant, without reading", () => {
    const unreadable = fixturePorts(ledgerWith([]), { loadGraph: () => { throw new Error("must not read"); } });
    const notes: string[] = [];
    expect(createPiRedThenGreenFeedback(grantsWith(implementationGrant), unreadable, (line) => notes.push(line))
      .guardToolCall({ toolName: "bash", input: { command: "npx vitest run" } }, ctx)).toBeUndefined();
    expect(createPiRedThenGreenFeedback(createPiChildWriteGrants(), unreadable, (line) => notes.push(line)).guardToolCall(writeImpl, ctx))
      .toBeUndefined();
    expect(notes).toEqual([]);
  });

  it("fails open, noting why, when it cannot judge", () => {
    const notes: string[] = [];
    const torn = fixturePorts(ledgerWith([]), { readEpoch: () => { throw new Error("ledger torn"); } });
    expect(createPiRedThenGreenFeedback(grantsWith(implementationGrant), torn, (line) => notes.push(line)).guardToolCall(writeImpl, ctx))
      .toBeUndefined();
    expect(notes.join("")).toContain("ledger torn");
  });
});

describe("the tool_result notice", () => {
  it("appends to the result the notice the recorder's own appended facts owe", () => {
    const registry = ledgerWith(["red"]);
    const grants = grantsWith(implementationGrant);
    const feedback = createPiRedThenGreenFeedback(grants, fixturePorts(registry));
    const recorder = createPiEvidenceRecorder(grants, { registry, nowMs: () => 0, isEngineCli: () => false, writeStderr: () => undefined });
    const event = {
      type: "tool_result", toolName: "write", toolCallId: "w1", input: { path: join(ROOT, TEST_A), content: "x" },
      content: [{ type: "text", text: "written" }], isError: false,
    };
    const watch = feedback.watch(event, ctx);
    const minted = recorder.recordToolResult(event, ctx);
    // A test-file write after the red owes nothing.
    expect(withRedThenGreenNotice(event.content, watch, minted)).toBeNull();

    // A green after the red with no implementation write is told at once.
    const greenWatch = feedback.watch({ toolName: "bash", input: {} }, ctx);
    const green = withRedThenGreenNotice([{ type: "text", text: "ok" }], greenWatch, [render("green", 2)]);
    expect(green?.[0]).toEqual({ type: "text", text: "ok" });
    expect(green?.[1]).toMatchObject({ type: "text", text: expect.stringContaining("proof:red-then-green-unproven:implementation-write-missing") });
  });

  it("watches no read, and notes a watch or a notice that stands down", () => {
    const feedback = createPiRedThenGreenFeedback(grantsWith(implementationGrant), fixturePorts(ledgerWith([])));
    expect(feedback.watch({ toolName: "read", input: { path: IMPL } }, ctx)).toEqual({ kind: "none" });
    const notes: string[] = [];
    const noticeFails: RedThenGreenWatch = { kind: "watching", noticeAfter: () => ({ kind: "stand-down", reason: "notice broke" }) };
    expect(withRedThenGreenNotice([], noticeFails, [], (line) => notes.push(line))).toBeNull();
    expect(withRedThenGreenNotice([], { kind: "stand-down", reason: "ledger torn" }, [], (line) => notes.push(line))).toBeNull();
    expect(notes.join("")).toContain("notice broke");
    expect(notes.join("")).toContain("ledger torn");
  });
});
