import { describe, expect, it } from "vitest";
import {
  agyAnswerModels,
  agyBashTestOutput,
  agyToolOutputs,
  agyTranscriptCandidates,
  agyTranscriptToolCalls,
  agyTranscriptWriteTargets,
  parseAgyTranscript,
  stripAgyStepTimestamps,
} from "../../src/core/agy-transcript-projection";

const jsonl = (...entries: readonly Record<string, unknown>[]): readonly string[] =>
  entries.map((entry) => JSON.stringify(entry));

describe("parseAgyTranscript & agyTranscriptCandidates", () => {
  it("extracts final DONE PLANNER_RESPONSE content and records answer models", () => {
    const transcript = parseAgyTranscript(jsonl(
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "review this" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-carbon-high", content: "checking", tool_calls: [{ name: "read_file", args: { Path: "/a.ts" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: t1\nCompleted At: t2\nShowing lines 1-3 of 3\nconst x = 1;" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-carbon-high", content: '{"verdict":"approve"}' },
    ));
    expect(agyTranscriptCandidates(transcript)).toEqual({
      ok: true,
      value: [{ origin: "transcript.step[3].content", text: '{"verdict":"approve"}' }],
    });
    expect(agyAnswerModels(transcript)).toEqual(["gemini-4-carbon-high", "gemini-4-carbon-high"]);
  });

  it("stops at the final PLANNER_RESPONSE and returns [] rather than falling back past a trailing RUNNING or ERROR turn", () => {
    for (const status of ["RUNNING", "ERROR", "CANCELED"]) {
      const transcript = parseAgyTranscript(jsonl(
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-carbon-high", content: '{"verdict":"stale"}' },
        { step_index: 2, type: "PLANNER_RESPONSE", status, model: "gemini-4-carbon-high", content: "incomplete" },
      ));
      expect(agyTranscriptCandidates(transcript)).toEqual({ ok: true, value: [] });
    }
  });

  it("falls back to send_message payload when final PLANNER_RESPONSE content is empty", () => {
    const transcript = parseAgyTranscript(jsonl(
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        content: "",
        tool_calls: [{ name: "send_message", args: { Recipient: "parent", Message: '{"ok":true}' } }],
      },
    ));
    expect(agyTranscriptCandidates(transcript)).toEqual({
      ok: true,
      value: [{ origin: "transcript.step[5].send_message[0]", text: '{"ok":true}' }],
    });
  });

  it("fails closed with line number on trailing corrupt JSON", () => {
    const transcript = parseAgyTranscript([
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "ok" }),
      "{corrupt json",
    ]);
    const candidates = agyTranscriptCandidates(transcript);
    expect(candidates.ok).toBe(false);
    if (!candidates.ok) expect(candidates.error).toContain("line 2");
  });
});

describe("agyToolOutputs, agyBashTestOutput, spill restoration, and write targets", () => {
  it("strips timestamps and run_command exit headers, restores spilled outputs, and respects contiguous step_index pairing", () => {
    const conv = "conv-123";
    const spillPath = `/home/u/.gemini/antigravity-cli/brain/${conv}/.system_generated/steps/3/output.txt`;
    const full = "Command exited with code 0.\n\nCommand output:\nBEGIN_MIDDLE_END";
    const preview = [
      `The tool's output was truncated due to being too long. You can find the full output in a file at file://${spillPath}.`,
      "",
      "Here is a preview with the middle of the output truncated:",
      `Command exited with code 0.\n\nCommand output:\nBEGIN_\n<truncated 6 of ${Buffer.byteLength(full, "utf8")} bytes from the middle of the output>\n_END`,
    ].join("\n");

    const transcript = parseAgyTranscript(jsonl(
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/repo/a.ts" } },
          { name: "run_command", args: { CommandLine: "cat diff" } },
          { name: "write_file", args: { Path: "/repo/out.md", Content: "hi" } },
          { name: "edit_file", args: { Path: "/repo/mod.ts", Target: "a", Replacement: "b" } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nShowing lines 1-2 of 2\nhello" },
      { step_index: 3, type: "GENERIC", status: "DONE", content: `Created At: a\nCompleted At: b\n${preview}` },
      { step_index: 4, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nCreated file." },
      { step_index: 5, type: "GENERIC", status: "ERROR", content: "Created At: a\nCompleted At: b\nTarget not found" },
      // Out-of-window GENERIC step (step_index 9 > 1+4) must not be paired.
      { step_index: 9, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\norphan" },
    ));

    const restore = (p: string, isWhole: (text: string) => boolean) => (p === spillPath && isWhole(full) ? full : null);
    expect(agyTranscriptToolCalls(transcript)).toHaveLength(4);
    expect(agyToolOutputs(transcript, conv, restore)).toEqual([
      "Showing lines 1-2 of 2\nhello",
      "BEGIN_MIDDLE_END",
      "Created file.",
    ]);
    expect(agyBashTestOutput(transcript, conv, restore)).toBe("BEGIN_MIDDLE_END");
    // Only DONE write_file/edit_file calls appear in write targets (step 5 errored).
    expect(agyTranscriptWriteTargets(transcript)).toEqual(["/repo/out.md"]);
  });

  it("stripAgyStepTimestamps removes only leading Created At / Completed At lines", () => {
    expect(stripAgyStepTimestamps("Created At: 1\nCompleted At: 2\nbody\nCreated At: 3")).toBe("body\nCreated At: 3");
  });

  it("pairs sparse out-of-order and duplicate-status GENERIC steps by step_index offset", () => {
    const transcript = parseAgyTranscript(jsonl(
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "write_file", args: { Path: "/repo/first.ts", Content: "1" } },
          { name: "write_file", args: { Path: "/repo/second.ts", Content: "2" } },
        ],
      },
      // Second tool call (step_index 12) flushes while first (step_index 11) is still missing, then duplicate status updates arrive.
      { step_index: 12, type: "GENERIC", status: "RUNNING", content: "" },
      { step_index: 12, type: "GENERIC", status: "DONE", content: "Created At: a\nCompleted At: b\nWrote second" },
    ));

    const calls = agyTranscriptToolCalls(transcript);
    expect(calls[0]).toMatchObject({ callIndex: 0, name: "write_file", resultStepIndex: null, status: null });
    expect(calls[1]).toMatchObject({ callIndex: 1, name: "write_file", resultStepIndex: 12, status: "DONE" });
    expect(agyTranscriptWriteTargets(transcript)).toEqual(["/repo/second.ts"]);
  });
});
