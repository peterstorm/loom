/** The bridge through the real hook program and socket; only the judge is a plain object. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEndCommand, childHookCommand, END_HOOK_SECONDS, openCliChildBridge, type ChildJudge, type CliChildBridge } from "../../../pi/cli-child-bridge";
import { agyDialect } from "../../src/core/agy-child-tools";
import { STOP_HOOK_BUDGET_MS } from "../../src/core/affected-stop-check-types";
import { claudeDialect, parseClaudeTurn } from "../../src/core/claude-child-tools";
import { LET_GO, type EndVerdict, type PiChildResult } from "../../src/core/cli-child-dialect";
import { childMessages, type PiChildMessage } from "../../src/core/cli-child-record";
import { restoreSpilledOutput } from "../../src/handlers/post-tool-use/record-evidence";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const PACKAGE_PI = join(LOOM_PACKAGE_ROOT, "pi");

let dir: string;
let bridge: CliChildBridge | null;
beforeEach(() => { dir = canonicalTempDir("loom-bridge-"); bridge = null; });
afterEach(async () => {
  await bridge?.close();
  rmSync(dir, { recursive: true, force: true });
});

const seen: PiChildResult[] = [];
const ALLOW: ChildJudge = { before: async () => null, after: async (result) => { seen.push(result); return result; }, mayEnd: async () => LET_GO };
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

describe("the end of a claude at the bridge", () => {
  const STOP = { hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "Done.", background_tasks: [], session_crons: [], cwd: "/repo" };
  const HOLD: EndVerdict = { kind: "hold", message: "the test fails" };
  const HELD: Said = { code: 2, stdout: "", stderr: "the test fails" };
  const LET_GO_SILENTLY: Said = { code: 0, stdout: "", stderr: "" };
  const pause = (ms: number) => new Promise((next) => setTimeout(next, ms));
  let notes: string[];
  beforeEach(() => {
    notes = [];
    vi.spyOn(process.stderr, "write").mockImplementation((line) => { notes.push(String(line)); return true; });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  /** The end's own command and the calls', at one bridge. */
  const openBoth = async (judge: ChildJudge) => {
    bridge = await openCliChildBridge(judge, CLAUDE, dir);
    const { hookCommand, endCommand } = bridge;
    return { say: (payload: unknown) => hook(hookCommand, payload), end: (payload: unknown = STOP) => hook(endCommand, payload) };
  };

  it("is put off with the judge's message, and asked for again each time", async () => {
    const verdicts = [HOLD, HOLD, LET_GO];
    const { end } = await openBoth({ ...ALLOW, mayEnd: async () => verdicts.shift()! });
    expect([await end(), await end(), await end()]).toEqual([HELD, HELD, LET_GO_SILENTLY]);
    expect(notes).toEqual([]);
  });

  it("is put off with the whole of a long message", async () => {
    const message = "a failing test\n".repeat(20_000);
    const { end } = await openBoth({ ...ALLOW, mayEnd: async () => ({ kind: "hold", message }) });
    expect(await end()).toEqual({ code: 2, stdout: "", stderr: message });
    // The bridge of a real run is in bun.
    expect(await hook(bridge!.endCommand.replace(process.execPath, "bun"), STOP)).toEqual({ code: 2, stdout: "", stderr: message });
  });

  it("is judged after the end of every call that came before it was recorded", async () => {
    const order: string[] = [];
    const { say, end } = await openBoth({
      ...ALLOW,
      after: async (result) => { await pause(300); order.push("call"); return result; },
      mayEnd: async () => { order.push("end"); return LET_GO; },
    });
    await say(pre("a"));
    const reported = say(post("a"));
    await pause(150);
    await Promise.all([reported, end()]);
    expect(order).toEqual(["call", "end"]);
  });

  it("is judged over every judged call, a refused one too, each as the judge left it", async () => {
    let over: readonly PiChildMessage[] = [];
    const { say, end } = await openBoth({
      before: async ({ toolCallId }) => toolCallId === "b" ? "not your file" : null,
      after: async (result) => ({ ...result, content: [{ type: "text", text: "as judged" }] }),
      mayEnd: async (calls) => { over = calls; return LET_GO; },
    });
    await say(pre("a"));
    await say(post("a"));
    await say(pre("b"));
    await say(pre("c"));
    await end();
    const call = (id: string) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "npm test" } }] });
    const result = (toolCallId: string, text: string, isError: boolean) => ({ role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError });
    expect(over).toEqual([call("a"), result("a", "as judged", false), call("b"), result("b", "not your file", true), call("c")]);
  });

  it("is let go when the judge breaks, and the operator is told", async () => {
    const { end } = await openBoth({ ...ALLOW, mayEnd: () => Promise.reject(new Error("broken")) });
    expect(await end()).toEqual(LET_GO_SILENTLY);
    expect(notes.join("")).toContain("broken");
  });

  it("and every call are still judged after the judge broke once", async () => {
    const once = <T,>(then: T) => {
      let broke = false;
      return async (): Promise<T> => {
        if (broke) return then;
        broke = true;
        throw new Error("broken");
      };
    };
    const { say, end } = await openBoth({ ...ALLOW, before: once("not your file"), mayEnd: once(HOLD) });
    expect(await say(pre("a"))).toMatchObject({ code: 2, stderr: expect.stringContaining("broken") });
    expect(await say(pre("b"))).toEqual({ code: 2, stdout: "", stderr: "not your file" });
    expect(await end()).toEqual(LET_GO_SILENTLY);
    expect(await end()).toEqual(HELD);
    expect(await say(pre("c"))).toEqual({ code: 2, stdout: "", stderr: "not your file" });
  });

  it.each([
    ["no JSON", "{"],
    ["a call's", pre("a")],
    ["nothing", null],
  ])("is let go when what asks for it is %s, and nobody is asked", async (_what, payload) => {
    let asked = false;
    const { end } = await openBoth({ ...ALLOW, mayEnd: async () => { asked = true; return HOLD; } });
    expect(await end(payload)).toEqual(LET_GO_SILENTLY);
    expect(asked).toBe(false);
    expect(notes).toHaveLength(1);
  });

  it("is let go once the record has a fault: the run counts for nothing any more", async () => {
    const { say, end } = await openBoth({ ...ALLOW, mayEnd: async () => HOLD });
    await say(post("made-up"));
    expect(await end()).toEqual(LET_GO_SILENTLY);
    expect(notes.join("")).toContain("was allowed");
  });

  it("is let go when nobody listens, nobody answers in time, the answer is broken, or the hook cannot start: the opposite of a call", async () => {
    const nobody = childEndCommand(join(dir, "nobody"));
    expect(await hook(nobody, STOP)).toMatchObject({ code: 0, stdout: "", stderr: expect.stringContaining("so it may end") });
    expect((await hook(nobody.replace("cli-child-end-hook.mjs", "gone.mjs"), STOP)).code).toBe(0);

    bridge = await openCliChildBridge({ ...ALLOW, mayEnd: async () => { await pause(900); return HOLD; } }, CLAUDE, dir);
    expect(await hook(childEndCommand(join(dir, "judge"), 200), STOP)).toMatchObject({ code: 0, stderr: expect.stringContaining("no answer in time") });

    for (const [name, status, said] of [["broken", 200, "{"], ["odd", 200, '{"exit":3,"stdout":"","stderr":""}'], ["refusing", 500, '{"exit":2,"stdout":"","stderr":"no"}']] as const) {
      const server = createServer((_request, response) => { response.writeHead(status).end(said); });
      await new Promise<void>((listening) => { server.listen(join(dir, name), listening); });
      expect((await hook(childEndCommand(join(dir, name)), STOP)).code).toBe(0);
      expect((await hook(childHookCommand(join(dir, name)), pre("a"))).code).toBe(2);
      server.close();
    }
  });

  it("is waited for when the program is gone meanwhile: a check may still run in its worktree", async () => {
    let judged = false;
    let asked = false;
    const { end } = await openBoth({ ...ALLOW, mayEnd: async () => { asked = true; await pause(400); judged = true; return HOLD; } });
    const ended = end();
    while (!asked) await pause(10);
    await bridge?.close();
    expect(judged).toBe(true);
    expect((await ended).code).toBe(0);
  });

  it.each([
    ["one that asks for no end", "{"],
    ["another end", STOP],
  ])("is waited for also when %s came after it", async (_what, later) => {
    const judged: number[] = [];
    let asked = 0;
    const { end } = await openBoth({ ...ALLOW, mayEnd: async () => { const mine = asked += 1; await pause(400); judged.push(mine); return HOLD; } });
    const first = end();
    while (asked === 0) await pause(10);
    const second = end(later);
    // The one that asks for no end is answered at once; the other waits its turn.
    if (later === "{") await second;
    else await pause(150);
    await bridge?.close();
    expect(judged).toEqual(later === "{" ? [1] : [1, 2]);
    await Promise.all([first, second]);
  });

  it.each([["no end was asked for", 0], ["an end was answered", 1]])("leaves nothing that keeps the process alive once the bridge is closed when %s", (_what, ends) => {
    const program = `
      const { openCliChildBridge } = await import(${JSON.stringify(join(PACKAGE_PI, "cli-child-bridge.ts"))});
      const { claudeDialect } = await import(${JSON.stringify(join(PACKAGE_PI, "../engine/src/core/claude-child-tools.ts"))});
      const judge = { before: async () => null, after: async (result) => result, mayEnd: async () => ({ kind: "let-go" }) };
      const bridge = await openCliChildBridge(judge, claudeDialect("/repo", () => null), ${JSON.stringify(dir)});
      for (let at = 0; at < ${ends}; at += 1) await Bun.spawn(["sh", "-c", bridge.endCommand], { stdin: new Blob([${JSON.stringify(JSON.stringify(STOP))}]) }).exited;
      await bridge.close();
      console.log("closed");
    `;
    expect(spawnSync("bun", ["-e", program], { encoding: "utf8", timeout: 10_000 })).toMatchObject({ status: 0, signal: null, stdout: "closed\n" });
  }, 15_000);

  it("has more time than the checks may take, and claude more than the hook", () => {
    const waits = Number(/'?(\d+)'?; \[/.exec(childEndCommand("/judge"))?.[1]);
    expect(waits).toBeGreaterThan(STOP_HOOK_BUDGET_MS);
    expect(END_HOOK_SECONDS * 1000).toBeGreaterThan(waits);
  });
});

describe("the bridge of an agy", () => {
  it("lets every end go: agy has nothing to ask with", async () => {
    bridge = await openCliChildBridge({ ...ALLOW, mayEnd: async () => ({ kind: "hold", message: "no" }) }, agyDialect(() => null), dir);
    expect((await hook(bridge.endCommand, { hookEventName: "Stop" })).code).toBe(0);
  });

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
