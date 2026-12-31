/**
 * The end of a CLI program that runs as a Pi child, asked of an extension in
 * the installed Pi's own runner (ADR-0216). The extension is a plain one here: what
 * Loom's own answers is in `child-hold.test.ts`, and end to end in `cli-child.test.ts`.
 */
import { ExtensionRunner, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHILD_HOLD_MESSAGE } from "../../../pi/child-stop-record";
import { openCliChildSession, type CliChildSession } from "../../../pi/cli-child-session";
import { LET_GO, type PiChildResult } from "../../src/core/cli-child-dialect";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let temp: string;
let session: CliChildSession;
let printed: string[];
beforeEach(() => {
  temp = canonicalTempDir("loom-cli-session-");
  printed = [];
  vi.spyOn(process.stderr, "write").mockImplementation((line) => { printed.push(String(line)); return true; });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await session.close();
  rmSync(temp, { recursive: true, force: true });
});
const open = async (extension: ExtensionFactory) => { session = await openCliChildSession({ cwd: temp, prompt: "go", systemPrompt: "You work." }, extension); };
const held = (content: string, customType = CHILD_HOLD_MESSAGE) => ({ type: "custom_message", customType, content, display: true }) as const;

describe("whether a CLI program may end", () => {
  it("is what the extension says at the end of a finished run, with its message", async () => {
    const asked: unknown[] = [];
    const answers = [{ entries: [held("from another", "other"), held("the test fails")], continue: true }, undefined];
    await open((pi) => { pi.on("agent_before_settle", ({ outcome, entries, continue: goesOn }) => { asked.push({ outcome, entries, goesOn }); return answers.shift(); }); });
    expect(await session.judge.mayEnd()).toEqual({ kind: "hold", message: "the test fails" });
    expect(await session.judge.mayEnd()).toEqual(LET_GO);
    expect(asked).toEqual([1, 2].map(() => ({ outcome: "completed", entries: [], goesOn: false })));
    expect(printed).toEqual([]);
  });

  it.each([
    ["the extension has nothing to say of it", () => undefined],
    ["it asks for another turn without a message of Loom's", () => ({ entries: [held("from another", "other")], continue: true })],
    ["it has a message and asks for no turn", () => ({ entries: [held("the test fails")] })],
    ["its handler throws", () => { throw new Error("broken"); }],
  ])("is yes when %s", async (_what, answer) => {
    await open((pi) => { pi.on("agent_before_settle", answer); });
    expect(await session.judge.mayEnd()).toEqual(LET_GO);
  });

  it("is yes on a Pi without that event, which is said", async () => {
    await open((pi) => { pi.on("agent_before_settle", () => ({ entries: [held("the test fails")], continue: true })); });
    const { emitBoundary } = ExtensionRunner.prototype;
    Object.assign(ExtensionRunner.prototype, { emitBoundary: undefined });
    try {
      expect(await session.judge.mayEnd()).toEqual(LET_GO);
    } finally { Object.assign(ExtensionRunner.prototype, { emitBoundary }); }
    expect(printed.join("")).toContain("Pi is older than 0.87.0");
  });

  it("is asked over the calls that ended, each as the extension left it", async () => {
    let entries: readonly unknown[] = [];
    await open((pi) => {
      pi.on("tool_result", ({ toolCallId }) => toolCallId === "b" ? { content: [{ type: "text", text: "faulted" }], isError: true } : undefined);
      pi.on("agent_before_settle", (_event, ctx) => { entries = ctx.sessionManager.getEntries(); return undefined; });
    });
    const wrote = (toolCallId: string): PiChildResult =>
      ({ type: "tool_result", toolName: "write", toolCallId, input: { path: `/${toolCallId}.md`, content: "x" }, content: [{ type: "text", text: "written" }], isError: false, details: undefined });
    await session.judge.before({ type: "tool_call", toolName: "write", toolCallId: "never ended", input: { path: "/c.md", content: "x" } });
    expect(await session.judge.after(wrote("a"))).toEqual(wrote("a"));
    expect(await session.judge.after(wrote("b"))).toEqual({ ...wrote("b"), content: [{ type: "text", text: "faulted" }], isError: true });
    await session.judge.mayEnd();
    const call = (id: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "write", arguments: { path: `/${id}.md`, content: "x" } }] } });
    const result = (toolCallId: string, text: string, isError: boolean) => ({ type: "message", message: { role: "toolResult", toolCallId, toolName: "write", content: [{ type: "text", text }], isError } });
    expect(entries).toMatchObject([call("a"), result("a", "written", false), call("b"), result("b", "faulted", true)]);
  });
});
