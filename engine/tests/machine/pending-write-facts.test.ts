/**
 * The FileWrite facts a call would mint, read before it runs (ADR-0124): the
 * in-flight I6 guard refuses a write by these facts, so they must be exactly
 * the FileWrite facts the shared minting shell appends once the call succeeds,
 * on either harness, with the same paths resolved against the same cwd.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  claudePendingToolCall,
  claudeToolCall,
  piPendingToolCall,
  piToolCall,
} from "../../src/core/harness-tool-call";
import { pendingWriteFacts, recordToolEvidence } from "../../src/machine/tool-evidence-recorder";
import { epochOf } from "../../src/machine/evidence";
import type { Evidence } from "../../src/machine/types";
import { IMPLEMENTER_TYPE, agentIdOf, sessionIdOf } from "../fixtures/machine-identities";
import { inMemorySessionRegistry } from "./fake-session-registry";

const session = sessionIdOf("pending-write-facts");
const epoch = epochOf(agentIdOf("pending-writer"), IMPLEMENTER_TYPE);
const CWD = "/repo/engine";

/** The FileWrite facts the shared shell appends for one finished call. */
function mintedWrites(call: Parameters<typeof recordToolEvidence>[1]): readonly Evidence[] {
  const registry = inMemorySessionRegistry();
  return recordToolEvidence({ kind: "record", ledger: session, epoch, stamps: session }, call, {
    registry,
    nowMs: () => 0,
    isEngineCli: () => false,
  }).filter((fact) => fact.kind === "FileWrite");
}

const pathArb = fc.constantFrom("src/ledger.ts", "/repo/src/ledger.ts", "../outside.ts", "tests/ledger.test.ts");
const commandArb = fc.oneof(
  fc.constantFrom("ls -la", "npx vitest run", "git restore src/ledger.ts", "cat src/ledger.ts"),
  pathArb.map((path) => `echo 'x' > ${path}`),
  pathArb.map((path) => `printf '%s' x | tee ${path}`),
  fc.tuple(pathArb, pathArb).map(([a, b]) => `cat ${a} >> ${b} && npx vitest run --reporter=json --outputFile=${a}`),
);

describe("pendingWriteFacts: the write facts a call mints, before it runs", () => {
  it("a Claude Code file tool's pending writes are the facts its success mints", () => {
    fc.assert(fc.property(fc.constantFrom("Write", "Edit", "MultiEdit", "Read", "Grep"), pathArb, (tool, path) => {
      const input = { file_path: path, content: "x" };
      expect(pendingWriteFacts(claudePendingToolCall(tool, input, CWD))).toEqual(mintedWrites(claudeToolCall({
        hook_event_name: "PostToolUse",
        tool_name: tool,
        tool_input: input,
        tool_response: { type: "update", filePath: path },
        tool_use_id: "call-1",
        cwd: CWD,
      })));
    }));
  });

  it("a Claude Code Bash call's pending writes are the shell writes it mints, whatever it exits", () => {
    fc.assert(fc.property(commandArb, fc.boolean(), (command, failed) => {
      const finished = claudeToolCall(failed
        ? { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error: "Exit code 1", tool_use_id: "call-1", cwd: CWD }
        : { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "", stderr: "" }, tool_use_id: "call-1", cwd: CWD });
      expect(pendingWriteFacts(claudePendingToolCall("Bash", { command }, CWD))).toEqual(mintedWrites(finished));
    }));
  });

  it("a Pi tool's pending writes are the facts its result mints", () => {
    fc.assert(fc.property(fc.constantFrom("write", "edit", "multi_edit", "read", "grep"), pathArb, (tool, path) => {
      const input = { path, content: "x" };
      expect(pendingWriteFacts(piPendingToolCall(tool, input, CWD))).toEqual(mintedWrites(piToolCall({
        type: "tool_result", toolName: tool, toolCallId: "call-1", input, content: [], isError: false, details: undefined,
      }, CWD)));
    }));
    fc.assert(fc.property(commandArb, (command) => {
      expect(pendingWriteFacts(piPendingToolCall("bash", { command }, CWD))).toEqual(mintedWrites(piToolCall({
        type: "tool_result", toolName: "bash", toolCallId: "call-1", input: { command }, content: [{ type: "text", text: "" }], isError: false, details: undefined,
      }, CWD)));
    }));
  });

  it("resolves a relative target against the call's cwd, as minting does", () => {
    expect(pendingWriteFacts(claudePendingToolCall("Write", { file_path: "src/ledger.ts" }, CWD)))
      .toEqual([{ kind: "FileWrite", path: "/repo/engine/src/ledger.ts", via: "tool" }]);
    expect(pendingWriteFacts(claudePendingToolCall("Bash", { command: "echo x > src/a.ts" }, CWD)))
      .toEqual([{ kind: "FileWrite", path: "/repo/engine/src/a.ts", via: "shell" }]);
  });

  it("a call with no write target, or an unknown tool, has none", () => {
    expect(pendingWriteFacts(claudePendingToolCall("Bash", { command: "npx vitest run" }, CWD))).toEqual([]);
    expect(pendingWriteFacts(claudePendingToolCall("Write", {}, CWD))).toEqual([]);
    expect(pendingWriteFacts(claudePendingToolCall("constructor", { file_path: "a.ts" }, CWD))).toEqual([]);
    expect(pendingWriteFacts(piPendingToolCall("write", null, CWD))).toEqual([]);
  });
});
