import { describe, expect, it } from "vitest";
import { agyRulesTranscriptEvents } from "../../src/core/agy-rules-transcript";

const jsonl = (...entries: readonly Record<string, unknown>[]): readonly string[] =>
  entries.map((entry) => JSON.stringify(entry));

describe("agyRulesTranscriptEvents", () => {
  it("slices strictly after the latest CHECKPOINT compaction step", () => {
    const lines = jsonl(
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "LOOM: applying old", tool_calls: [{ name: "read_file", args: { Path: "/rules/old.md" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nShowing lines 1-10 of 10\nold" },
      { step_index: 3, type: "CHECKPOINT", status: "DONE", content: "# Resuming from a compaction..." },
      { step_index: 4, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>/loom build it</USER_REQUEST>" },
      { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "LOOM: applying new", tool_calls: [{ name: "read_file", args: { Path: "/rules/new.md", StartLine: 1, EndLine: 50 } }] },
      { step_index: 6, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nShowing lines 1-42 of 42\nnew" },
    );

    const projected = agyRulesTranscriptEvents(lines);
    expect(projected.pendingCallId).toBeUndefined();
    expect(projected.events).toEqual([
      { kind: "skill-command", name: "loom" },
      { kind: "text", messageId: "step-5", text: "LOOM: applying new" },
      { kind: "read", callId: "step-5-call-0", messageId: "step-5", path: "/rules/new.md", offset: 1, limit: 50 },
      { kind: "result", callId: "step-5-call-0", ok: true, returnedLines: 42 },
    ]);
  });

  it("identifies pendingStepIdx and omits its result so same-turn parallel reads do not satisfy the gate", () => {
    const lines = jsonl(
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/rules/r.md" } },
          { name: "edit_file", args: { Path: "/src/app.ts", Target: "a", Replacement: "b" } },
        ],
      },
      { step_index: 11, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nShowing lines 1-20 of 20\nrule" },
      { step_index: 12, type: "GENERIC", status: "RUNNING", content: "" },
    );

    const projected = agyRulesTranscriptEvents(lines, 12);
    expect(projected.pendingCallId).toBe("step-10-call-1");
    expect(projected.events.find((e) => e.kind === "result" && e.callId === "step-10-call-1")).toBeUndefined();
    expect(projected.events.find((e) => e.kind === "write" && e.callId === "step-10-call-1")).toEqual({
      kind: "write",
      callId: "step-10-call-1",
      messageId: "step-10",
      path: "/src/app.ts",
    });
  });

  it("maps ERROR results to ok: false and skips malformed JSONL lines when scanning for CHECKPOINT", () => {
    const lines = [
      "{not-json",
      ...jsonl(
        { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }] },
        { step_index: 3, type: "GENERIC", status: "ERROR", content: "failed" },
      ),
    ];
    const projected = agyRulesTranscriptEvents(lines);
    expect(projected.events).toEqual([
      { kind: "command", callId: "step-2-call-0", messageId: "step-2", command: "echo hi" },
      { kind: "result", callId: "step-2-call-0", ok: false },
    ]);
  });

  it("recognizes bare slash commands, parses ByteOffset continuations, credits 0 lines on spilled reads, and infers pre-flush pendingCallId", () => {
    const lines = jsonl(
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>/deepen</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/rules/big.md", ByteOffset: 46080 } },
          { name: "read_file", args: { Path: "/rules/spilled.md" } },
          { name: "edit_file", args: { Path: "/src/app.ts", Target: "a", Replacement: "b" } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\n[Loom notice]\nShowing lines 351-600 of 600\n..." },
      { step_index: 3, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nThe tool's output was truncated due to being too long.\nShowing lines 1-600 of 600" },
      // Notice step_index 4 (the GENERIC step for edit_file) has NOT flushed to the JSONL yet!
    );

    const projected = agyRulesTranscriptEvents(lines, 4);
    expect(projected.pendingCallId).toBe("step-1-call-2");
    expect(projected.events).toContainEqual({ kind: "skill-command", name: "deepen" });
    expect(projected.events).toContainEqual({
      kind: "read",
      callId: "step-1-call-0",
      messageId: "step-1",
      path: "/rules/big.md",
      offset: 351,
      limit: 800,
    });
    expect(projected.events).toContainEqual({ kind: "result", callId: "step-1-call-0", ok: true, returnedLines: 250 });
    // Spilled read_file credits 0 lines so the rules gate refuses partial/spilled reads.
    expect(projected.events).toContainEqual({ kind: "result", callId: "step-1-call-1", ok: true, returnedLines: 0 });
  });

  it("credits 0 lines on 46 KB Partial read headers, spilled reads after notices, and spoofed Showing lines inside file bodies", () => {
    const lines = jsonl(
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/rules/huge.md" } },
          { name: "read_file", args: { Path: "/rules/noticed-spill.md" } },
          { name: "read_file", args: { Path: "/rules/spoof.md" } },
        ],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: a\nCompleted At: b\nPartial read (lines 1-600 of 600). Showing bytes 0-46080 of 90000 in this line range, truncated at the 46080-byte limit.\nShowing lines 1-600 of 600\n...",
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: a\nCompleted At: b\n[Loom notice]\nThe tool's output was truncated due to being too long.\nShowing lines 1-600 of 600",
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: a\nCompleted At: b\n// file content without header\nShowing lines 1-500 of 500\nconst x = 1;",
      },
    );

    const projected = agyRulesTranscriptEvents(lines);
    expect(projected.events).toContainEqual({ kind: "result", callId: "step-1-call-0", ok: true, returnedLines: 0 });
    expect(projected.events).toContainEqual({ kind: "result", callId: "step-1-call-1", ok: true, returnedLines: 0 });
    expect(projected.events).toContainEqual({ kind: "result", callId: "step-1-call-2", ok: true, returnedLines: 0 });
  });
});
