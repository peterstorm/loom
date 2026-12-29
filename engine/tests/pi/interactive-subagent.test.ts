import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { expectedPiAgentDefinition } from "../../src/utils/render-pi-agent";
import { LOCAL_PI_MODEL_ARGUMENT } from "../fixtures/local-pi-binding";
import type { ExtensionUiResponse } from "../../../pi/interactive-rpc";
import type { ChildEnd } from "../../../pi/child-end-report";
import { CHILD_HOLD_MESSAGE } from "../../../pi/child-stop-record";
import { parsePiMessages } from "../../../pi/transcript-adapter";
import {
  registerInteractiveSubagentTool,
  relayExtensionUiRequest,
  runInteractiveSubagent,
} from "../../../pi/interactive-subagent";

const ROOT = join(import.meta.dirname, "../../..");
const temporaries: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const path of temporaries.splice(0)) rmSync(path, { recursive: true, force: true });
});

const prepareAgentDir = (): string => {
  const piAgentDir = mkdtempSync(join(tmpdir(), "loom-interactive-agent-"));
  temporaries.push(piAgentDir);
  const agentsDir = join(piAgentDir, "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(agentsDir, "arch-interviewer-agent.md"),
    expectedPiAgentDefinition("arch-interviewer-agent", ROOT),
  );
  return piAgentDir;
};

const writeLocalParentRouting = (piAgentDir: string): void => {
  writeFileSync(join(piAgentDir, "model-routing.json"), JSON.stringify({
    schemaVersion: 1,
    defaultClass: "cloud",
    modelClasses: { local: ["desktop-vllm/*"] },
    targets: {},
    rules: [{ id: "local-parent", when: { parentClass: "local" }, use: { kind: "parent" } }],
  }));
};

const fakeRpcChildScript = String.raw`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  while (buffer.includes("\n")) {
    const at = buffer.indexOf("\n");
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    const frame = JSON.parse(line);
    if (frame.type === "prompt") {
      process.stdout.write(JSON.stringify({
        type: "extension_ui_request", id: "question-1", method: "select",
        title: "Choose architecture", options: ["Simple", "Typed"]
      }) + "\n");
    } else if (frame.type === "extension_ui_response") {
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Selected: " + frame.value }],
          model: "fake-model",
          stopReason: "stop",
          usage: {
            input: 12, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 18,
            cost: { total: 0.25 }
          }
        }
      }) + "\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
    }
  }
});
setInterval(() => {}, 1000);
`;

describe("interactive Pi subagent shell", () => {
  it("relays an exact request id and preserves the same child turn through completion", async () => {
    const piAgentDir = prepareAgentDir();
    const relayed: string[] = [];
    let invocation: Readonly<{ command: string; args: readonly string[]; cwd: string }> | undefined;
    let childEnv: Readonly<Record<string, string | undefined>> | undefined;
    const updates: unknown[] = [];

    const result = await runInteractiveSubagent({
      agent: "arch-interviewer-agent",
      task: "Ask and write the interview digest",
      cwd: ROOT,
      packageRoot: ROOT,
      piAgentDir,
      relay: async (request): Promise<ExtensionUiResponse> => {
        relayed.push(`${request.kind}:${request.id}`);
        return { type: "extension_ui_response", id: request.id, value: "Typed" };
      },
      onUpdate: (update) => updates.push(update),
    }, {
      spawnChild: (command, args, cwd, env) => {
        invocation = { command, args, cwd };
        childEnv = env;
        return spawn(process.execPath, ["-e", fakeRpcChildScript], {
          cwd: ROOT,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });

    expect(invocation).toBeDefined();
    expect(invocation?.cwd).toBe(ROOT);
    // The `--mode rpc` child carries the explicit subagent marker (ADR-0067, amended).
    expect(childEnv?.["LOOM_PI_SUBAGENT"]).toBe("1");
    expect(childEnv?.["PATH"]).toBe(process.env["PATH"]);
    expect(invocation?.args).toEqual(expect.arrayContaining([
      "--mode", "rpc",
      "--no-session",
      "--no-extensions",
      "--extension", join(ROOT, "pi", "extension.ts"),
      "--extension", join(ROOT, "pi", "ask-user-question.ts"),
      "--model", LOCAL_PI_MODEL_ARGUMENT,
    ]));
    const toolFlag = invocation?.args.indexOf("--tools") ?? -1;
    expect(toolFlag).toBeGreaterThanOrEqual(0);
    expect(invocation?.args[toolFlag + 1]?.split(",")).toContain("AskUserQuestion");
    expect(relayed).toEqual(["select:question-1"]);
    expect(updates).toEqual([
      expect.objectContaining({ status: "running", agent: "arch-interviewer-agent" }),
    ]);
    expect(updates[0]).not.toHaveProperty("exitCode");
    expect(result).toMatchObject({
      status: "completed",
      agent: "arch-interviewer-agent",
      task: "Ask and write the interview digest",
      exitCode: 0,
      stopReason: "stop",
      model: "fake-model",
      usage: { input: 12, output: 3, cacheRead: 2, cacheWrite: 1, cost: 0.25, contextTokens: 18, turns: 1 },
    });
    expect(result.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "Selected: Typed" }],
      }),
    ]);
  });

  it("routes an interactive child through the active local parent's exact binding", async () => {
    const piAgentDir = prepareAgentDir();
    writeLocalParentRouting(piAgentDir);
    let invocationArgs: readonly string[] = [];
    type ToolExecute = (
      toolCallId: string,
      params: { agent: string; task: string; agentScope: "user" },
      signal: AbortSignal | undefined,
      onUpdate: undefined,
      ctx: {
        hasUI: boolean;
        cwd: string;
        model: { provider: string; id: string };
        thinkingLevel: "max";
        ui: { select: () => Promise<string> };
      },
    ) => Promise<{ details: { results: Array<{ requestedModel: string; routing: unknown }> } }>;
    let execute: ToolExecute | undefined;
    registerInteractiveSubagentTool({
      on: () => undefined,
      registerTool: (tool: { execute: ToolExecute }) => { execute = tool.execute; },
    } as never, ROOT, piAgentDir, {
      spawnChild: (_command, args) => {
        invocationArgs = args;
        return spawn(process.execPath, ["-e", fakeRpcChildScript], {
          cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });
    if (execute === undefined) throw new Error("interactive subagent tool was not registered");

    const result = await execute("tool-routed", {
      agent: "arch-interviewer-agent",
      task: "Ask and return",
      agentScope: "user",
    }, undefined, undefined, {
      hasUI: true,
      cwd: ROOT,
      model: { provider: "desktop-vllm", id: "glm-5.3-flash-exl3-k4-vision-mtp" },
      thinkingLevel: "max",
      ui: { select: async () => "Typed" },
    });

    expect(invocationArgs).toEqual(expect.arrayContaining([
      "--model", "desktop-vllm/glm-5.3-flash-exl3-k4-vision-mtp:max",
    ]));
    expect(result.details.results[0]).toMatchObject({
      requestedModel: "desktop-vllm/glm-5.3-flash-exl3-k4-vision-mtp:max",
      routing: {
        decision: "override",
        declared: LOCAL_PI_MODEL_ARGUMENT,
        effective: "desktop-vllm/glm-5.3-flash-exl3-k4-vision-mtp:max",
      },
    });
  });

  it("accepts more than 64 MiB of valid transient RPC updates", async () => {
    const piAgentDir = prepareAgentDir();
    const streamingScript = String.raw`
process.stdin.once("data", () => {
  const padding = "x".repeat(1024 * 1024);
  const update = JSON.stringify({ type: "message_update", padding }) + "\n";
  let remaining = 65;
  const writeNext = () => {
    while (remaining > 0) {
      remaining -= 1;
      if (!process.stdout.write(update)) {
        process.stdout.once("drain", writeNext);
        return;
      }
    }
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "STREAM_OK" }], stopReason: "stop" }
    }) + "\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
  };
  writeNext();
});
setInterval(() => {}, 1000);
`;
    const result = await runInteractiveSubagent({
      agent: "arch-interviewer-agent",
      task: "stream",
      cwd: ROOT,
      packageRoot: ROOT,
      piAgentDir,
      relay: async () => null,
    }, {
      spawnChild: () => spawn(process.execPath, ["-e", streamingScript], {
        cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"],
      }),
    });

    expect(result).toMatchObject({ exitCode: 0, stopReason: "stop" });
    expect(result.messages).toEqual([
      expect.objectContaining({ content: [{ type: "text", text: "STREAM_OK" }] }),
    ]);
  }, 15_000);

  it("cancels an open relay when the RPC child exits, and reports that end with the model it ran on", async () => {
    const piAgentDir = prepareAgentDir();
    const ends: unknown[] = [];
    const crashScript = String.raw`
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({type:"extension_ui_request",id:"open",method:"input",title:"Open"}) + "\n");
  setTimeout(() => process.exit(7), 10);
});
`;
    let relayWasCancelled = false;
    const result = await runInteractiveSubagent({
      agent: "arch-interviewer-agent",
      task: "interview",
      cwd: ROOT,
      packageRoot: ROOT,
      piAgentDir,
      relay: async (request, signal) => new Promise<ExtensionUiResponse>((resolveResponse) => {
        signal.addEventListener("abort", () => {
          relayWasCancelled = true;
          resolveResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
        }, { once: true });
      }),
      onEnd: (end) => ends.push(end),
    }, {
      spawnChild: () => spawn(process.execPath, ["-e", crashScript], {
        cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"],
      }),
    });

    expect(relayWasCancelled).toBe(true);
    expect(result).toMatchObject({ exitCode: 7, stopReason: "error" });
    // Loom's own words for it are left out: the launcher reads what the child said.
    const [provider, model] = LOCAL_PI_MODEL_ARGUMENT.replace(/:[^:]*$/u, "").split("/");
    expect(ends).toEqual([{ provider, model, exitCode: 7, stderr: result.stderr, messages: result.messages }]);
  });

  describe("the report of how a Pi child ended", () => {
    const ending = async (script: string, dependencies: Parameters<typeof runInteractiveSubagent>[1] = {}, stopAtFirstWord = false) => {
      const ends: ChildEnd[] = [];
      const stop = new AbortController();
      await runInteractiveSubagent({
        agent: "arch-interviewer-agent", task: "interview", cwd: ROOT, packageRoot: ROOT, piAgentDir: prepareAgentDir(), signal: stop.signal,
        relay: async () => null, onEnd: (end) => ends.push(end), onUpdate: () => { if (stopAtFirstWord) stop.abort(); },
      }, {
        ...dependencies,
        spawnChild: () => {
          const child = spawn(process.execPath, ["-e", script], { cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"] });
          children.push(child);
          return child;
        },
      });
      return ends;
    };
    const send = (frame: object) => `process.stdout.write(${JSON.stringify(`${JSON.stringify(frame)}\n`)});`;
    const FAILED = send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "fetch failed" } });
    const WAITS = "setInterval(() => {}, 1000);";

    it("holds the error a child gave up on", async () => {
      expect(await ending(`${FAILED}${send({ type: "agent_settled" })}${WAITS}`)).toMatchObject([{ messages: [{ errorMessage: "fetch failed" }] }]);
    });

    it("is none for a child that Loom ended while Pi may still have retried", async () => {
      expect(await ending(`${FAILED}${WAITS}`, {}, true)).toEqual([]);
      expect(await ending(`${FAILED}${WAITS}`, { runtimeLimitMs: 1_000 })).toEqual([]);
    });

    it("holds the login that Pi lacks, which it says in its answer to the prompt", async () => {
      const error = "No API key found for openrouter.";
      const ends = await ending(`${send({ type: "response", command: "prompt", success: false, error })}${WAITS}`);
      expect(ends).toMatchObject([{ messages: [], exitCode: 1 }]);
      expect(ends[0]!.stderr.split("\n")).toContain(error);
    });
  });

  it("relays every supported parent dialog with method-correct responses", async () => {
    const calls: string[] = [];
    const ctx = {
      ui: {
        select: async () => { calls.push("select"); return "A"; },
        confirm: async () => { calls.push("confirm"); return true; },
        input: async () => { calls.push("input"); return "typed"; },
        editor: async () => { calls.push("editor"); return "edited"; },
      },
    };
    await expect(relayExtensionUiRequest(
      { kind: "select", id: "s", title: "S", options: ["A"] }, ctx as never,
    )).resolves.toEqual({ type: "extension_ui_response", id: "s", value: "A" });
    await expect(relayExtensionUiRequest(
      { kind: "confirm", id: "c", title: "C", message: "sure?" }, ctx as never,
    )).resolves.toEqual({ type: "extension_ui_response", id: "c", confirmed: true });
    await expect(relayExtensionUiRequest(
      { kind: "input", id: "i", title: "I" }, ctx as never,
    )).resolves.toEqual({ type: "extension_ui_response", id: "i", value: "typed" });
    await expect(relayExtensionUiRequest(
      { kind: "editor", id: "e", title: "E", prefill: "" }, ctx as never,
    )).resolves.toEqual({ type: "extension_ui_response", id: "e", value: "edited" });
    expect(calls).toEqual(["select", "confirm", "input", "editor"]);
  });

  it("declines a child editor request instead of opening a dialog that abort cannot dismiss", async () => {
    const controller = new AbortController();
    let editorOpened = false;

    await expect(relayExtensionUiRequest(
      { kind: "editor", id: "e", title: "Edit", prefill: "draft" },
      { ui: { editor: async () => { editorOpened = true; return "edited"; } } } as never,
      controller.signal,
    )).resolves.toEqual({ type: "extension_ui_response", id: "e", cancelled: true });
    expect(editorOpened).toBe(false);
  });

  it("returns the subagent-compatible details envelope from the registered tool", async () => {
    const piAgentDir = prepareAgentDir();
    type ToolExecute = (
      toolCallId: string,
      params: { agent: string; task: string; agentScope: "user" },
      signal: AbortSignal | undefined,
      onUpdate: undefined,
      ctx: { hasUI: boolean; cwd: string; ui: { select: () => Promise<string> } },
    ) => Promise<{ details: unknown }>;
    let execute: ToolExecute | undefined;
    registerInteractiveSubagentTool({
      on: () => undefined,
      registerTool: (tool: { execute: ToolExecute }) => { execute = tool.execute; },
    } as never, ROOT, piAgentDir, {
      spawnChild: () => spawn(process.execPath, ["-e", fakeRpcChildScript], {
        cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"],
      }),
    });
    if (execute === undefined) throw new Error("interactive subagent tool was not registered");

    const result = await execute("tool-1", {
      agent: "arch-interviewer-agent",
      task: "Ask and return",
      agentScope: "user",
    }, undefined, undefined, {
      hasUI: true,
      cwd: ROOT,
      ui: { select: async () => "Typed" },
    });

    expect(result.details).toMatchObject({
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [{ status: "completed", agent: "arch-interviewer-agent", task: "Ask and return", exitCode: 0 }],
    });
  });

  it.each([
    ["the report after the hold", [{ type: "text", text: "SECOND: the whole report" }], "SECOND: the whole report"],
    ["nothing, when the Agent said nothing after the hold", [], "(no output)"],
  ])("answers a held Agent with %s (ADR-0216)", async (_label, content, answer) => {
    const piAgentDir = prepareAgentDir();
    const said = (parts: readonly unknown[]) => ({ type: "message_end", message: { role: "assistant", content: parts } });
    const entry = (customType: string) => ({ type: "entry_appended", entry: { type: "custom_message", customType, content: "HELD: repair it", display: true } });
    const lines = [said([{ type: "text", text: "FIRST: done" }]), entry("another-extension"), entry(CHILD_HOLD_MESSAGE), said(content), { type: "agent_settled" }];
    const script = `process.stdin.once("data", () => process.stdout.write(${JSON.stringify(lines.map((line) => `${JSON.stringify(line)}\n`).join(""))}));`;
    type Result = Readonly<{ content: readonly unknown[]; details: { results: readonly { messages: readonly unknown[] }[] } }>;
    let execute: ((...args: readonly unknown[]) => Promise<Result>) | undefined;
    registerInteractiveSubagentTool({
      on: () => undefined,
      registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; },
    } as never, ROOT, piAgentDir, {
      spawnChild: () => spawn(process.execPath, ["-e", script], { cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"] }),
    });
    const result = await execute?.("tool-held", { agent: "arch-interviewer-agent", task: "Return", agentScope: "user" }, undefined, undefined,
      { hasUI: true, cwd: ROOT, ui: {} });

    expect(result?.content).toEqual([{ type: "text", text: answer }]);
    // The parent settles this transcript, and reads the hold in it as one more message.
    const messages = result?.details.results[0]?.messages ?? [];
    expect(messages[1]).toMatchObject({ role: "custom", customType: CHILD_HOLD_MESSAGE, content: "HELD: repair it" });
    expect(messages).toHaveLength(3);
    expect(parsePiMessages(messages)).toMatchObject({ ok: true });
  });

  it("rejects duplicate child UI request ids", async () => {
    const piAgentDir = prepareAgentDir();
    const duplicateScript = String.raw`
process.stdin.once("data", () => {
  const request = JSON.stringify({type:"extension_ui_request",id:"same",method:"input",title:"Value"}) + "\n";
  process.stdout.write(request + request);
});
setInterval(() => {}, 1000);
`;
    const result = await runInteractiveSubagent({
      agent: "arch-interviewer-agent",
      task: "interview",
      cwd: ROOT,
      packageRoot: ROOT,
      piAgentDir,
      relay: async (request) => ({ type: "extension_ui_response", id: request.id, value: "answer" }),
    }, {
      spawnChild: () => spawn(process.execPath, ["-e", duplicateScript], {
        cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"],
      }),
    });
    expect(result).toMatchObject({
      exitCode: 1,
      stopReason: "error",
      errorMessage: "Pi RPC child repeated UI request id same",
    });
  });

  it("ends a child that will not end itself when the session shuts down, and waits for nothing it left running", async () => {
    const piAgentDir = prepareAgentDir();
    const stubborn = `process.on("SIGTERM", () => {}); require("node:child_process").spawn("sleep", ["12"], { stdio: ["ignore", "inherit", "inherit"], detached: true }); process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "q", method: "input", title: "Open" }) + "\\n"); setInterval(() => {}, 1000)`;
    let shutDown: (() => Promise<void>) | undefined;
    let execute: ((...args: unknown[]) => Promise<{ details: unknown }>) | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    registerInteractiveSubagentTool({
      on: (_event: string, handler: () => Promise<void>) => { shutDown = handler; },
      registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; },
    } as never, ROOT, piAgentDir, {
      stopGraceMs: 20,
      spawnChild: () => {
        const started = spawn(process.execPath, ["-e", stubborn], { cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"] });
        child = started;
        return started;
      },
    });
    const asked = new Promise<void>((resolveAsked) => {
      void execute!("tool-1", { agent: "arch-interviewer-agent", task: "interview" }, undefined, undefined, {
        hasUI: true, cwd: ROOT, ui: { input: () => new Promise((resolveInput) => { resolveAsked(); setTimeout(resolveInput, 0); }) },
      });
    });
    await asked;
    const began = performance.now();
    await shutDown!();
    expect(child!.signalCode).toBe("SIGKILL");
    expect(performance.now() - began).toBeLessThan(6_000);
  });

  it("counts no time in which it waits for the user against its limit, and ends a child that takes longer by itself", async () => {
    const run = (answerAfterMs: number, script: string) => runInteractiveSubagent({
      agent: "arch-interviewer-agent", task: "interview", cwd: ROOT, packageRoot: ROOT, piAgentDir: prepareAgentDir(),
      relay: async (request) => { await new Promise((next) => setTimeout(next, answerAfterMs)); return { type: "extension_ui_response", id: request.id, value: "Typed" }; },
    }, {
      runtimeLimitMs: 1_500,
      spawnChild: () => {
        const child = spawn(process.execPath, ["-e", script], { cwd: ROOT, shell: false, stdio: ["pipe", "pipe", "pipe"] });
        children.push(child);
        return child;
      },
    });
    const [waited, slow] = await Promise.all([run(2_500, fakeRpcChildScript), run(0, "setInterval(() => {}, 1000)")]);
    expect(waited).toMatchObject({ exitCode: 0, stopReason: "stop" });
    expect(slow).toMatchObject({ exitCode: 1, stopReason: "error", errorMessage: "the interview took longer than 1.5 seconds beside the time it waited for you" });
  });

  it("fails instead of falling back to PATH when the active Pi entry point disappears", async () => {
    const piAgentDir = prepareAgentDir();
    const previousScript = process.argv[1];
    process.argv[1] = join(tmpdir(), `missing-pi-entry-${process.pid}`);
    try {
      await expect(runInteractiveSubagent({
        agent: "arch-interviewer-agent",
        task: "interview",
        cwd: ROOT,
        packageRoot: ROOT,
        piAgentDir,
        relay: async () => null,
      }, {
        spawnChild: () => { throw new Error("spawn should not be reached"); },
      })).rejects.toThrow("refusing PATH fallback");
    } finally {
      process.argv[1] = previousScript;
    }
  });

  it("fails before spawn when the generated Pi Agent is not the active package render", async () => {
    const piAgentDir = mkdtempSync(join(tmpdir(), "loom-interactive-stale-agent-"));
    temporaries.push(piAgentDir);
    const agentsDir = join(piAgentDir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "arch-interviewer-agent.md"), "---\nname: arch-interviewer-agent\n---\nstale");

    await expect(runInteractiveSubagent({
      agent: "arch-interviewer-agent",
      task: "interview",
      cwd: ROOT,
      packageRoot: ROOT,
      piAgentDir,
      relay: async () => null,
    })).rejects.toThrow("differs from active package");
  });
});
