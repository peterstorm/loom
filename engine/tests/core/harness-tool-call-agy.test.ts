import { describe, expect, it } from "vitest";
import { agyPendingToolCall, agyToolCall } from "../../src/core/harness-tool-call";

describe("agyToolCall & agyPendingToolCall", () => {
  it("normalizes read_file, write_file, edit_file, and unknown tools", () => {
    expect(agyToolCall({
      toolName: "read_file",
      toolArgs: { Path: "/repo/a.ts" },
      result: "Showing lines 1-2 of 2\nhi",
      error: null,
      conversationId: "c1",
      stepIdx: 2,
      cwd: "/repo",
    })).toEqual({
      tool: "Read",
      callId: "c1:2",
      cwd: "/repo",
      input: { Path: "/repo/a.ts", file_path: "/repo/a.ts", path: "/repo/a.ts" },
      outcome: { kind: "succeeded" },
    });

    expect(agyToolCall({
      toolName: "write_file",
      toolArgs: { Path: "/repo/b.ts", Content: "x" },
      result: "Created",
      error: null,
      conversationId: "c1",
      stepIdx: 3,
      cwd: "/repo",
    })).toEqual({
      tool: "Write",
      callId: "c1:3",
      cwd: "/repo",
      input: { Path: "/repo/b.ts", Content: "x", file_path: "/repo/b.ts", path: "/repo/b.ts", content: "x" },
      outcome: { kind: "succeeded" },
    });

    expect(agyToolCall({
      toolName: "edit_file",
      toolArgs: { Path: "/repo/c.ts", Target: "a", Replacement: "b" },
      result: "Edited",
      error: null,
      conversationId: "c1",
      stepIdx: 4,
      cwd: "/repo",
    })).toEqual({
      tool: "Edit",
      callId: "c1:4",
      cwd: "/repo",
      input: { Path: "/repo/c.ts", Target: "a", Replacement: "b", file_path: "/repo/c.ts", path: "/repo/c.ts" },
      outcome: { kind: "succeeded" },
    });

    expect(agyPendingToolCall("ask_question", {}, "/repo")).toEqual({
      tool: "Other",
      cwd: "/repo",
      input: {},
    });
    expect(agyPendingToolCall("read_file", { Path: "/repo/a.ts" }, "/repo")).toEqual({
      tool: "Read",
      cwd: "/repo",
      input: { Path: "/repo/a.ts", file_path: "/repo/a.ts", path: "/repo/a.ts" },
    });
    expect(agyPendingToolCall("write_file", { Path: "/repo/b.ts", Content: "x" }, "/repo")).toEqual({
      tool: "Write",
      cwd: "/repo",
      input: { Path: "/repo/b.ts", Content: "x", file_path: "/repo/b.ts", path: "/repo/b.ts", content: "x" },
    });
    expect(agyPendingToolCall("edit_file", { Path: "/repo/c.ts" }, "/repo")).toEqual({
      tool: "Edit",
      cwd: "/repo",
      input: { Path: "/repo/c.ts", file_path: "/repo/c.ts", path: "/repo/c.ts" },
    });
    expect(agyPendingToolCall("run_command", { CommandLine: "bun test" }, "/repo")).toEqual({
      tool: "Bash",
      cwd: "/repo",
      input: { CommandLine: "bun test", command: "bun test" },
    });
  });

  it("maps failed file tools, daemon/backgrounded commands, and empty error results accurately", () => {
    expect(agyToolCall({
      toolName: "edit_file",
      toolArgs: { Path: "/repo/c.ts" },
      result: "",
      error: "Target not found",
      conversationId: "c1",
      stepIdx: 5,
      cwd: "/repo",
    })).toMatchObject({ tool: "Edit", outcome: { kind: "failed" } });

    expect(agyToolCall({
      toolName: "run_command",
      toolArgs: { CommandLine: "bun run dev", IsDaemon: true },
      result: "Started background task",
      error: null,
      conversationId: "c1",
      stepIdx: 6,
      cwd: "/repo",
    })).toMatchObject({ tool: "Bash", outcome: { kind: "backgrounded" } });

    expect(agyToolCall({
      toolName: "run_command",
      toolArgs: { CommandLine: "bun test" },
      result: "Tool is running as a background task with task id: abc",
      error: null,
      conversationId: "c1",
      stepIdx: 7,
      cwd: "/repo",
    })).toMatchObject({ tool: "Bash", outcome: { kind: "backgrounded" } });

    expect(agyToolCall({
      toolName: "run_command",
      toolArgs: { CommandLine: "bad" },
      result: "",
      error: "spawn ENOENT",
      conversationId: "c1",
      stepIdx: 8,
      cwd: "/repo",
    })).toMatchObject({ tool: "Bash", outcome: { kind: "exit-unknown", stdout: "spawn ENOENT" } });
  });

  it("extracts run_command exit code, restores spilled output, and handles interrupted commands", () => {
    const conv = "conv-9";
    const spillPath = `/home/u/.gemini/antigravity-cli/brain/${conv}/.system_generated/steps/7/output.txt`;
    const whole = "Command exited with code 0.\n\nCommand output:\nTEST_PASS_TOKEN";
    const preview = [
      `The tool's output was truncated due to being too long. You can find the full output in a file at file://${spillPath}.`,
      "",
      "Here is a preview with the middle of the output truncated:",
      `Command exited with code 0.\n\nCommand output:\nTEST_\n<truncated 5 of ${Buffer.byteLength(whole, "utf8")} bytes from the middle of the output>\nTOKEN`,
    ].join("\n");

    expect(agyToolCall({
      toolName: "run_command",
      toolArgs: { CommandLine: "bun test" },
      result: preview,
      error: null,
      conversationId: conv,
      stepIdx: 7,
      cwd: "/repo",
    }, (p, isWhole) => (p === spillPath && isWhole(whole) ? whole : null))).toEqual({
      tool: "Bash",
      callId: "conv-9:7",
      cwd: "/repo",
      input: { CommandLine: "bun test", command: "bun test" },
      outcome: { kind: "exited", exit: 0, stdout: "TEST_PASS_TOKEN" },
    });

    expect(agyToolCall({
      toolName: "run_command",
      toolArgs: { CommandLine: "sleep 99" },
      result: "Duration: 5s\nCommand was terminated by signal or canceled.",
      error: "canceled",
      conversationId: conv,
      stepIdx: 8,
      cwd: "/repo",
    })).toEqual({
      tool: "Bash",
      callId: "conv-9:8",
      cwd: "/repo",
      input: { CommandLine: "sleep 99", command: "sleep 99" },
      outcome: { kind: "interrupted" },
    });
  });
});
