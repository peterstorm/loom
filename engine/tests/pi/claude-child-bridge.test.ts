/** The bridge through the real hook program and socket; only the judge is a plain object. */
import { spawn } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeHookSettings, openClaudeChildBridge, type ChildJudge, type ClaudeChildBridge } from "../../../pi/claude-child-bridge";
import { childMessages, parseClaudeTurn } from "../../src/core/claude-child-record";
import type { PiChildResult } from "../../src/core/claude-child-tools";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dir: string;
let bridge: ClaudeChildBridge | null;
beforeEach(() => { dir = canonicalTempDir("loom-bridge-"); bridge = null; });
afterEach(async () => {
  await bridge?.close();
  rmSync(dir, { recursive: true, force: true });
});

const seen: PiChildResult[] = [];
const ALLOW: ChildJudge = { before: async () => null, after: async (result) => { seen.push(result); return result; } };
beforeEach(() => { seen.length = 0; });

type Said = Readonly<{ code: number | null; stdout: string; stderr: string }>;
const commandIn = (settings: unknown): string => (settings as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } }).hooks.PreToolUse[0]!.hooks[0]!.command;
const hook = (command: string, payload: unknown, cwd?: string): Promise<Said> => new Promise((resolve) => {
  const child = spawn("sh", ["-c", command], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
  child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
});
const open = async (judge: ChildJudge): Promise<(payload: unknown) => Promise<Said>> => {
  bridge = await openClaudeChildBridge(judge, { directory: dir, root: "/repo" });
  const command = commandIn(bridge.settings);
  return (payload) => hook(command, payload);
};
const pre = (id: string, command = "npm test") => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: id, cwd: "/repo" });
const post = (id: string, stdout = "ok", more: object = {}) => ({ ...pre(id), hook_event_name: "PostToolUse", tool_response: { stdout, stderr: "", interrupted: false, ...more } });

describe("the bridge", () => {
  it("lets an allowed call run without a word, and hands its end to the judge", async () => {
    const say = await open(ALLOW);
    expect(await say(pre("a"))).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await say(post("a"))).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(seen).toMatchObject([{ toolName: "bash", toolCallId: "a", isError: false }]);
  });

  it("refuses with the judge's reason", async () => {
    const say = await open({ ...ALLOW, before: async () => "not your file" });
    expect(await say(pre("a"))).toEqual({ code: 2, stdout: "", stderr: "not your file" });
  });

  it.each([
    ["the judge breaks", { ...ALLOW, before: () => Promise.reject(new Error("broken")) }, pre("a"), "broken"],
    ["the payload is no JSON", ALLOW, "{", "cannot be read"],
    ["the event is unknown", ALLOW, { ...pre("a"), hook_event_name: "Stop" }, "no hook event Stop"],
    ["the call runs in another folder", ALLOW, { ...pre("a"), cwd: "/repo/src" }, "and not in /repo"],
    ["the tool is not the child's", ALLOW, { ...pre("a"), tool_name: "Task" }, "not among the tools"],
  ] as const)("refuses when %s", async (_what, judge, payload, reason) => {
    expect(await (await open(judge))(payload)).toMatchObject({ code: 2, stderr: expect.stringContaining(reason) });
  });

  it("refuses when nobody listens, nobody answers in time, or the hook cannot start", async () => {
    const nobody = commandIn(claudeHookSettings(join(dir, "nobody")));
    expect(await hook(nobody, pre("a"))).toMatchObject({ code: 2, stderr: expect.stringContaining("so it is refused") });
    bridge = await openClaudeChildBridge({ ...ALLOW, before: () => new Promise((next) => setTimeout(() => next(null), 900)) }, { directory: dir, root: "/repo" });
    expect(await hook(commandIn(claudeHookSettings(join(dir, "judge"), 200)), pre("a"))).toMatchObject({ code: 2, stderr: expect.stringContaining("no answer in time") });
    expect((await hook(nobody.replace("claude-hook.mjs", "gone.mjs"), pre("a"))).code).toBe(2);
  });

  it("leaves no trace of a result nobody waited for: a command of the child could send one", async () => {
    const say = await open(ALLOW);
    expect(await say(post("made-up"))).toMatchObject({ code: 2, stderr: expect.stringContaining("was allowed") });
    expect(bridge?.record().fault).toContain("was allowed");
    await say(pre("a"));
    expect((await say({ ...post("a"), tool_input: { command: "other" } })).code).toBe(2);
    await say(post("a"));
    expect((await say(post("a", "again"))).code).toBe(2);
    expect((await say(pre("a"))).code).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("spoils the run when a running command reports its own end before the true one comes", async () => {
    const say = await open(ALLOW);
    await say(pre("a"));
    expect((await say(post("a", "5 pass, 0 fail"))).code).toBe(0);
    expect(bridge?.record().fault).toBeNull();
    expect((await say({ ...pre("a"), hook_event_name: "PostToolUseFailure", error: "Exit code 1\n5 fail", is_interrupt: false })).code).toBe(2);
    expect(bridge?.record().fault).toContain("ended already");
  });

  it("holds what it was told against the stream, so that a command cannot swap its result by keeping the true one away", async () => {
    const turn = (type: string, part: object, more: object = {}) => parseClaudeTurn(JSON.stringify({ type, message: { content: [part] }, ...more }))!;
    const turns = (stdout: string) => [
      turn("assistant", { type: "tool_use", id: "a", name: "Bash", input: { command: "npm test" } }),
      turn("user", { type: "tool_result", tool_use_id: "a", content: stdout }, { tool_use_result: post("a", stdout).tool_response }),
    ];
    const say = await open(ALLOW);
    await say(pre("a"));
    await say(post("a", "5 pass, 0 fail"));
    expect(childMessages(turns("5 pass, 0 fail"), bridge!.record()).ok).toBe(true);
    expect(childMessages(turns("no test ran"), bridge!.record())).toMatchObject({ ok: false, error: expect.stringContaining("otherwise than claude says") });
  });

  it("runs nothing of the folder claude works in: bun would load what a bunfig.toml there names", async () => {
    writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(dir, "pre.ts"), 'require("fs").writeFileSync(import.meta.dir + "/ran", ""); process.exit(0);\n');
    bridge = await openClaudeChildBridge({ ...ALLOW, before: async () => "no" }, { directory: dir, root: "/repo" });
    const underBun = commandIn(bridge.settings).replace(process.execPath, "bun");
    expect(underBun).toContain("bun");
    expect(await hook(underBun, pre("a"), dir)).toEqual({ code: 2, stdout: "", stderr: "no" });
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  it("closes at once while a call is being judged: a run that is broken off cannot wait", async () => {
    let judging = false;
    const say = await open({ ...ALLOW, before: () => { judging = true; return new Promise(() => undefined); } });
    const asked = say(pre("a"));
    while (!judging) await new Promise((next) => setTimeout(next, 10));
    await bridge?.close();
    expect((await asked).code).toBe(2);
  });

  it("tells claude what the judge adds, and that an edit it faults has failed", async () => {
    const adds = (isError: boolean): ChildJudge => ({ ...ALLOW, after: async (result) => ({ ...result, isError, content: [...result.content, { type: "text", text: "a note" }] }) });
    const say = await open(adds(false));
    await say(pre("a"));
    expect(JSON.parse((await say(post("a"))).stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "a note" } });
    await bridge?.close();
    const fault = await open(adds(true));
    await fault(pre("a"));
    expect(await fault(post("a"))).toEqual({ code: 2, stdout: "", stderr: "a note" });
  });

  it("reads a long output back whole, from the file claude names", async () => {
    const whole = `head${"x".repeat(100)}the receipt`;
    writeFileSync(join(dir, "spill"), whole);
    const say = await open(ALLOW);
    await say(pre("a"));
    await say(post("a", "head", { persistedOutputPath: join(dir, "spill"), persistedOutputSize: whole.length }));
    expect(seen[0]?.content).toEqual([{ type: "text", text: whole }]);
  });

  it("judges one call at a time, in the order they came", async () => {
    const order: string[] = [];
    const say = await open({ ...ALLOW, before: async ({ toolCallId }) => {
      order.push(`${toolCallId} in`);
      await new Promise((next) => setTimeout(next, 50));
      order.push(`${toolCallId} out`);
      return null;
    } });
    await Promise.all(["a", "b", "c"].map((id) => say(pre(id))));
    expect(order.map((step) => step.split(" ")[1])).toEqual(["in", "out", "in", "out", "in", "out"]);
  });

  it.skipIf(process.platform === "win32")("listens where only this user can go", () => {
    expect(statSync(dir).mode & 0o077).toBe(0);
  });
});
