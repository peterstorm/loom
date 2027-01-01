import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { CLAUDE_CHILD_TOOLS, claudeChildCall, claudeChildResult, claudeDialect, claudeToolsFor, parseClaudeTurn } from "../../src/core/claude-child-tools";
import { toldEnd } from "../../src/core/cli-child-dialect";
import { claudeToolCall, piToolCall, piWriteTargetPaths } from "../../src/core/harness-tool-call";
import { value } from "../fixtures/parse-result";

const CWD = "/repo";
const pre = (tool_name: string, tool_input: unknown, more: object = {}) =>
  ({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "toolu_1", cwd: CWD, ...more });
const bash = (tool_response: unknown, input: object = {}) =>
  ({ ...pre("Bash", { command: "npm test", ...input }), hook_event_name: "PostToolUse", tool_response });
const failed = (tool: string, input: object, error: string, is_interrupt = false) =>
  ({ ...pre(tool, input), hook_event_name: "PostToolUseFailure", error, is_interrupt });

it("gives each work the tools to write or to run commands only when it may", () => {
  expect(claudeToolsFor("implement")).toEqual(CLAUDE_CHILD_TOOLS);
  for (const work of ["document", "interview"] as const) expect(claudeToolsFor(work)).toEqual(CLAUDE_CHILD_TOOLS);
  expect(claudeToolsFor("read")).toEqual(["Read", "Grep", "Glob", "Bash"]);
  expect([...claudeToolsFor("document-from-files")].sort()).toEqual(["Edit", "Glob", "Grep", "Read", "Write"]);
});

describe("a permission claude asks for", () => {
  const ask = (tool_name: unknown, tool_input: unknown) =>
    claudeDialect(CWD, (output) => output).read({ hook_event_name: "PermissionRequest", tool_name, tool_input, cwd: CWD });

  it("names what it is for as Pi's own tool would, and is answered in the output alone", () => {
    const report = ask("Write", { file_path: "/repo/.claude/specs/a.md", content: "x" });
    if (report.kind !== "permission") throw new Error(report.kind);
    const { act, answer } = value(report.asked);
    expect(act).toEqual({ toolName: "write", input: { path: "/repo/.claude/specs/a.md", content: "x" } });
    const decided = (granted: boolean) => { const { exit, stderr, stdout } = answer(granted); return [exit, stderr, JSON.parse(stdout).hookSpecificOutput]; };
    expect(decided(true)).toEqual([0, "", { hookEventName: "PermissionRequest", decision: { behavior: "allow" } }]);
    expect(decided(false)).toEqual([0, "", { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: expect.stringContaining("no permission beyond") } }]);
  });

  it.each([
    ["a tool this child has not", "WebFetch", { url: "x" }, "not among the tools"],
    ["no input", "Write", null, "has no input"],
    ["no tool", undefined, {}, "a tool without a name"],
  ])("cannot be read with %s", (_what, tool, input, reason) => {
    expect(ask(tool, input)).toMatchObject({ kind: "permission", asked: { ok: false, error: expect.stringContaining(reason) } });
  });
});

describe("claudeChildCall", () => {
  it("says each call as Pi's own tool would", () => {
    const said = (tool: string, input: object) => {
      const { toolName, input: piInput } = value(claudeChildCall(pre(tool, input), "/repo"));
      return [toolName, piInput];
    };
    expect(said("Read", { file_path: "/repo/a.ts", limit: 5 })).toEqual(["read", { path: "/repo/a.ts", limit: 5 }]);
    expect(said("Write", { file_path: "/repo/a.ts", content: "x" })).toEqual(["write", { path: "/repo/a.ts", content: "x" }]);
    expect(said("Edit", { file_path: "/repo/a.ts", old_string: "x", new_string: "y", replace_all: true }))
      .toEqual(["edit", { path: "/repo/a.ts", edits: [{ oldText: "x", newText: "y" }] }]);
    expect(said("Bash", { command: "npm test", description: "Test" })).toEqual(["bash", { command: "npm test" }]);
    expect(said("Grep", { pattern: "x", path: "src" })).toEqual(["grep", { pattern: "x", path: "src" }]);
    expect(said("Glob", { pattern: "*.ts" })).toEqual(["find", { pattern: "*.ts" }]);
    expect(said("mcp__loom__ask_user", { questions: [{ header: "Colour" }] })).toEqual(["AskUserQuestion", { questions: [{ header: "Colour" }] }]);
  });

  it.each([
    ["a tool this child has not", pre("WebFetch", { url: "x" }), "WebFetch is not among the tools of this child"],
    ["a name every object has", pre("constructor", {}), "constructor is not among the tools of this child"],
    ["a command in the background", pre("Bash", { command: "npm test", run_in_background: true }), "in the foreground"],
    ["a command that is no text", pre("Bash", { command: ["rm"] }), "Bash names no command"],
    ["a write without a file", pre("Write", { content: "x" }), "Write names no file"],
    ["an empty file name", pre("Edit", { file_path: "" }), "Edit names no file"],
    ["a path that goes up, which a link would lead elsewhere", pre("Write", { file_path: "/repo/link/../a.ts", content: "x" }), "goes up"],
    ["a read of one", pre("Read", { file_path: ".." }), "goes up"],
    ["a path that is another once a space before it is cut", pre("Write", { file_path: " /main/a.ts", content: "x" }), "begins or ends with a space"],
    ["one that is so by a mark that is not seen", pre("Edit", { file_path: "\uFEFF~/a.ts", old_string: "a", new_string: "b" }), "begins or ends with a space"],
    ["a call without an id", pre("Read", { file_path: "a" }, { tool_use_id: "" }), "has no id"],
    ["a call without a directory", pre("Read", { file_path: "a" }, { cwd: undefined }), "names no directory"],
    ["a call without input", pre("Read", null), "has no input"],
    ["a call from another folder, where a relative path means another file", pre("Bash", { command: "echo x > a.ts" }, { cwd: "/repo/src" }), "claude works in /repo/src and not in /repo"],
    ["no payload", null, "is no object"],
  ])("refuses %s", (_what, payload, reason) => {
    expect(claudeChildCall(payload, "/repo")).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });
});

describe("claudeChildResult", () => {
  const read = (payload: unknown) => value(claudeChildResult(payload));
  const text = (payload: unknown) => read(payload).content.map((part) => part.text).join("");

  it("gives a command's output with its errors, and its exit", () => {
    const result = read(bash({ stdout: "ok", stderr: "a warning", interrupted: false }));
    expect(result).toMatchObject({ toolName: "bash", isError: false, details: { exitCode: 0 }, content: [{ type: "text", text: "a warning\nok" }] });
    expect(read(failed("Bash", { command: "npm test" }, "Exit code 3\n1 failed")))
      .toMatchObject({ isError: true, details: { exitCode: 3 }, content: [{ text: "1 failed\n\nCommand exited with code 3" }] });
  });

  it("never lets a command whose end is unknown pass for one that succeeded", () => {
    // `grep` that found nothing: Claude Code calls it a success and does not say the exit.
    expect(read(bash({ stdout: "", stderr: "", interrupted: false, returnCodeInterpretation: "No matches found" }))).toMatchObject({ isError: true });
    expect(read(bash(undefined))).toMatchObject({ isError: true });
    expect(text(bash({ stdout: "half", stderr: "", interrupted: true }))).toBe("Command aborted");
    expect(text(failed("Bash", { command: "npm test" }, "", true))).toBe("Command aborted");
    expect(text(bash({ stdout: "half", stderr: "", interrupted: false, backgroundTaskId: "b1" }))).toBe("Command aborted");
  });

  it("marks a file tool's failure, in either shape Claude Code reports it", () => {
    expect(read(failed("Edit", { file_path: "a" }, "no match"))).toMatchObject({ isError: true, content: [{ text: "no match" }] });
    expect(read({ ...pre("Edit", { file_path: "a" }), hook_event_name: "PostToolUse", tool_response: { success: false } })).toMatchObject({ isError: true });
    expect(read({ ...pre("Edit", { file_path: "a" }), hook_event_name: "PostToolUse", tool_response: { filePath: "a" } })).toMatchObject({ isError: false });
  });

  it("reads the parts of a server's answer as the text they are, and any other answer as it stands", () => {
    const said = (tool: string, input: object, tool_response: unknown) => value(claudeChildResult({ ...pre(tool, input), hook_event_name: "PostToolUse", tool_response }));
    expect(said("mcp__loom__ask_user", { questions: [] }, [{ type: "text", text: "Colour: Teal" }, { type: "text", text: "Parts: Api" }]))
      .toMatchObject({ toolName: "AskUserQuestion", content: [{ text: "Colour: Teal\nParts: Api" }], isError: false });
    expect(said("Read", { file_path: "a" }, { file: "a" }).content).toEqual([{ type: "text", text: '{"file":"a"}' }]);
    expect(said("Read", { file_path: "a" }, "plain").content).toEqual([{ type: "text", text: "plain" }]);
  });

  it("refuses a result of a call it would have refused", () => {
    const unread = { ok: false, error: "Task is not among the tools of this child" };
    const payload = { ...bash({}), tool_name: "Task" };
    expect(claudeChildResult(payload)).toEqual(unread);
    expect(claudeDialect(CWD, (whole) => whole).read(payload)).toEqual({ kind: "after", ended: unread });
  });

  it("knows no other event than a call that starts and one that ends", () => {
    const { read: heard } = claudeDialect(CWD, (whole) => whole);
    expect(heard(pre("Bash", { command: "x" }))).toMatchObject({ kind: "before", call: { ok: true } });
    for (const payload of [null, {}, { hook_event_name: "Stop" }]) expect(heard(payload)).toEqual({ kind: "unknown", reason: expect.stringContaining("Loom knows no hook event") });
  });

  it("reads the same through Pi's adapter as through Claude Code's own, and never better", () => {
    const line = fc.stringMatching(/^[a-z0-9 .:]{0,20}$/);
    const response = fc.record({ stdout: line, stderr: line, interrupted: fc.boolean() }, { requiredKeys: ["stdout", "interrupted"] });
    const payload = fc.oneof(
      response.map((shape) => bash(shape)),
      fc.tuple(fc.integer({ min: 1, max: 255 }), line).map(([code, output]) => failed("Bash", { command: "x" }, `Exit code ${code}\n${output}`)),
      line.map((error) => failed("Bash", { command: "x" }, error)),
      fc.constantFrom("Read", "Write", "Edit").chain((tool) => fc.boolean().map((ok) => ok
        ? { ...pre(tool, { file_path: "/repo/a.ts" }), hook_event_name: "PostToolUse", tool_response: { filePath: "/repo/a.ts" } }
        : failed(tool, { file_path: "/repo/a.ts" }, "refused"))),
    );
    fc.assert(fc.property(payload, (raw) => {
      const own = claudeToolCall(raw);
      const pi = piToolCall(read(raw), CWD);
      expect([pi.tool, pi.callId]).toEqual([own.tool, own.callId]);
      if (own.tool !== "Bash" || pi.tool !== "Bash") {
        expect("outcome" in pi && pi.outcome).toEqual("outcome" in own && own.outcome);
        expect(piWriteTargetPaths(pi.input)).toMatchObject({ ok: true, value: ["/repo/a.ts"] });
      } else if (own.outcome.kind === "exited") {
        expect(pi.outcome).toMatchObject({ kind: "exited", exit: own.outcome.exit, stdout: expect.stringContaining(own.outcome.stdout) });
      } else {
        expect(pi.outcome).not.toMatchObject({ kind: "exited", exit: 0 });
      }
    }), { numRuns: 500 });
  });

  it("knows a tool of Pi for each tool it offers", () => {
    const input = { file_path: "a", command: "x", pattern: "x" };
    expect(CLAUDE_CHILD_TOOLS.map((tool) => value(claudeChildCall(pre(tool, input), "/repo")).toolName)).toEqual(["read", "grep", "find", "edit", "write", "bash"]);
  });
});

describe("the end of a claude", () => {
  const { ends } = claudeDialect(CWD, (whole) => whole);

  it("is asked for by the Stop hook alone, whatever else the payload says", () => {
    fc.assert(fc.property(fc.oneof(fc.jsonValue(), fc.dictionary(fc.string(), fc.jsonValue())), (payload) => { expect(ends?.isEnd(payload)).toBe(false); }));
    fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (more) => { expect(ends?.isEnd({ ...more, hook_event_name: "Stop" })).toBe(true); }));
    for (const hook_event_name of ["PreToolUse", "SubagentStop", "StopFailure"]) expect(ends?.isEnd({ hook_event_name })).toBe(false);
  });

  it("is put off by the exit it takes for a block, with the message as the reason", () => {
    expect(ends?.hold("the test fails")).toEqual({ exit: 2, stdout: "", stderr: "the test fails" });
  });

  it("leaves a turn without a message when it was put off: claude shows the reason as a user's text", () => {
    const feedback = { type: "user", isSynthetic: true, message: { role: "user", content: [{ type: "text", text: "Stop hook feedback:\n[hook]: the test fails" }] } };
    expect(parseClaudeTurn(JSON.stringify(feedback))).toEqual({ kind: "returned", results: [] });
  });
});

describe("parseClaudeTurn", () => {
  it.each(["", "not json", "[]", "{}", JSON.stringify({ type: "system" }), JSON.stringify({ type: "result", message: { content: [] } })])("is null for %s", (line) => {
    expect(parseClaudeTurn(line)).toBeNull();
  });

  it("reads text in either shape and leaves out thinking", () => {
    expect(parseClaudeTurn(JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hi" }] } }))).toEqual({ kind: "assistant", said: [{ kind: "text", text: "hi" }] });
    expect(parseClaudeTurn(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "1" }, { type: "image" }, { type: "text", text: "2" }] }] } })))
      .toEqual({ kind: "returned", results: [{ id: "a", text: "1\n2", told: toldEnd(false, undefined), ran: true }] });
  });
});
