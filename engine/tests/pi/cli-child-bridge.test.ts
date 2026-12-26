/** The bridge through the real hook program and socket; only the judge is a plain object. */
import { spawn } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childHookCommand, openCliChildBridge, type ChildJudge, type CliChildBridge } from "../../../pi/cli-child-bridge";
import { agyDialect } from "../../src/core/agy-child-tools";
import { claudeDialect, parseClaudeTurn } from "../../src/core/claude-child-tools";
import type { PiChildResult } from "../../src/core/cli-child-dialect";
import { childMessages } from "../../src/core/cli-child-record";
import { restoreSpilledOutput } from "../../src/handlers/post-tool-use/record-evidence";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

let dir: string;
let bridge: CliChildBridge | null;
beforeEach(() => { dir = canonicalTempDir("loom-bridge-"); bridge = null; });
afterEach(async () => {
  await bridge?.close();
  rmSync(dir, { recursive: true, force: true });
});

const seen: PiChildResult[] = [];
const ALLOW: ChildJudge = { before: async () => null, after: async (result) => { seen.push(result); return result; } };
beforeEach(() => { seen.length = 0; });

type Said = Readonly<{ code: number | null; stdout: string; stderr: string }>;
const CLAUDE = claudeDialect("/repo", restoreSpilledOutput);
const hook = (command: string, payload: unknown, cwd?: string): Promise<Said> => new Promise((resolve) => {
  const child = spawn("sh", ["-c", command], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.on("close", (code) => resolve({ code, stdout, stderr }));
  child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
});
const open = async (judge: ChildJudge): Promise<(payload: unknown) => Promise<Said>> => {
  bridge = await openCliChildBridge(judge, CLAUDE, dir);
  const command = bridge.hookCommand;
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

  it("grants what claude itself holds back only for a write the judge has allowed", async () => {
    const say = await open({ ...ALLOW, before: async ({ input }) => String(input["path"]).includes("/specs/") ? null : "not your folder" });
    const write = (event: string, path: string) => ({ hook_event_name: event, tool_name: "Write", tool_input: { file_path: path, content: "x" }, cwd: "/repo", ...(event === "PreToolUse" ? { tool_use_id: path } : {}) });
    const behavior = async (path: string) => JSON.parse((await say(write("PermissionRequest", path))).stdout).hookSpecificOutput.decision.behavior;
    const [ours, theirs] = ["/repo/.claude/specs/a.md", "/repo/.claude/settings.json"];
    expect(await behavior(ours)).toBe("deny");
    await say(write("PreToolUse", ours));
    expect((await say(write("PreToolUse", theirs))).code).toBe(2);
    expect([await behavior(ours), await behavior(theirs)]).toEqual(["allow", "deny"]);
    expect(await say({ hook_event_name: "PermissionRequest", tool_name: "WebFetch", tool_input: {} })).toMatchObject({ code: 2, stderr: expect.stringContaining("not among the tools") });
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
    const nobody = childHookCommand(join(dir, "nobody"));
    expect(await hook(nobody, pre("a"))).toMatchObject({ code: 2, stderr: expect.stringContaining("so it is refused") });
    bridge = await openCliChildBridge({ ...ALLOW, before: () => new Promise((next) => setTimeout(() => next(null), 900)) }, CLAUDE, dir);
    expect(await hook(childHookCommand(join(dir, "judge"), 200), pre("a"))).toMatchObject({ code: 2, stderr: expect.stringContaining("no answer in time") });
    expect((await hook(nobody.replace("cli-child-hook.mjs", "gone.mjs"), pre("a"))).code).toBe(2);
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
    expect(childMessages({ program: "claude", work: "implement" }, turns("5 pass, 0 fail"), bridge!.record()).ok).toBe(true);
    expect(childMessages({ program: "claude", work: "implement" }, turns("no test ran"), bridge!.record())).toMatchObject({ ok: false, error: expect.stringContaining("otherwise than claude says") });
  });

  it("runs nothing of the folder claude works in: bun would load what a bunfig.toml there names", async () => {
    writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(dir, "pre.ts"), 'require("fs").writeFileSync(import.meta.dir + "/ran", ""); process.exit(0);\n');
    bridge = await openCliChildBridge({ ...ALLOW, before: async () => "no" }, CLAUDE, dir);
    const underBun = bridge.hookCommand.replace(process.execPath, "bun");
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

describe("the bridge of an agy", () => {
  const call = (event: string, more: object = {}) => ({ hookEventName: event, conversationId: "c", stepIdx: 2, toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, ...more });
  const openAgy = async (judge: ChildJudge): Promise<(payload: unknown) => Promise<unknown>> => {
    bridge = await openCliChildBridge(judge, agyDialect(() => null), dir);
    const { hookCommand } = bridge;
    return async (payload) => {
      const { code, stdout } = await hook(hookCommand, payload);
      expect(code).toBe(0);
      return JSON.parse(stdout) as unknown;
    };
  };

  it("lets a call run by saying so, and refuses in words: silence is neither to agy", async () => {
    expect(await (await openAgy(ALLOW))(call("PreToolUse"))).toEqual({ decision: "auto_approve" });
    await bridge?.close();
    expect(await (await openAgy({ ...ALLOW, before: async () => "not your file" }))(call("PreToolUse"))).toEqual({ decision: "deny", reason: "not your file" });
  });

  it("gives no answer when nobody can judge, which allows nothing", async () => {
    expect(await hook(childHookCommand(join(dir, "nobody")), call("PreToolUse"))).toMatchObject({ code: 2, stdout: "" });
  });

  it("shows the model what the judge adds, and says why a report was not accepted", async () => {
    const say = await openAgy({ ...ALLOW, after: async (result) => ({ ...result, content: [...result.content, { type: "text", text: "a note" }] }) });
    await say(call("PreToolUse"));
    const result = "Command exited with code 0.\n\nNo output from the command.";
    expect(await say(call("PostToolUse", { error: "", result }))).toEqual({ overwriteResult: `${result}\n\na note` });
    expect(await say(call("PostToolUse", { error: "", result }))).toEqual({ overwriteResult: "this bash call has ended already" });
    expect(bridge?.record().fault).toContain("ended already");
  });
});
