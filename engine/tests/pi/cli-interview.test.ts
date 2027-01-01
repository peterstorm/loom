/**
 * An Agent that interviews the user on `claude` or `agy` (ADR-0198), end to end but for
 * the model: a real parent issues the write grant, the route sends the Agent to the
 * program, its questions come out of the parent's relay, and the parent ends the phase.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_CHILD_LIMITS, runCliChild } from "../../../pi/cli-child";
import type { DialogRelay } from "../../../pi/cli-interview";
import type { ExtensionUiRequest } from "../../../pi/interactive-rpc";
import { registerInteractiveSubagentTool, runInteractiveSubagent, type InteractiveAgentProgress } from "../../../pi/interactive-subagent";
import { CLI_BACKENDS, type CliBackend } from "../../src/core/cli-backend";
import { NO_BACKEND_OBSERVATION } from "../../src/core/backend-availability";
import { parseModelRoutingConfig } from "../../src/core/model-routing";
import { PHASE_END_MAX_BLOCKS } from "../../src/core/phase-end-refusal";
import { applyEnvOverlayUntilRestored } from "../fixtures/env-overlay";
import type { FakeCall } from "../fixtures/fake-cli-child";
import { piProcess, type FakePi } from "../fixtures/fake-pi";
import { committedRepository, write } from "../fixtures/git-repository";
import { installCliPrograms, PACKAGE } from "../fixtures/installed-cli-programs";
import { value } from "../fixtures/parse-result";
import { runTempRoot } from "../fixtures/run-temp-root";
import { CANONICAL_SPEC } from "../fixtures/spec-index-fixture";
import { graphFixture } from "../fixtures/task-lifecycle";

const { temp, piAgentDir, env } = installCliPrograms("loom-cli-interview-");

const SPEC_DIR = ".claude/specs/2026-12-26-an-idea";
const SPEC = `${SPEC_DIR}/spec.md`;
const TARGETS = { claude: "claude/claude-opus-5-6", agy: "agy/gemini-helium" } as const;
const COLOUR = { header: "Colour", question: "Which colour?", options: [{ label: "Red", description: "warm" }, { label: "Teal", description: "calm" }], multiSelect: false };

let count = 0;
let root: string;
let pi: FakePi;
let task: { agent: string; task: string };
let restore: () => void;
const at = (name: string) => join(temp, `${name}-${count}`);
const session = () => ({ cwd: root, hasUI: true, sessionManager: { getSessionId: () => "019fca39-f989-7510-8e62-50dadbcae003" } });

beforeEach(async () => {
  root = join(temp, `project-${count += 1}`);
  mkdirSync(root);
  committedRepository(root, { ".gitignore": ".pi/state/\n" });
  write(root, `${SPEC_DIR}/brainstorm.md`, "# Ideas\n");
  write(root, ".pi/state/active_task_graph.json", JSON.stringify({
    ...graphFixture([]), current_phase: "specify", phase_artifacts: { brainstorm: `${SPEC_DIR}/brainstorm.md` }, skipped_phases: [], spec_file: null, plan_file: null, spec_dir: SPEC_DIR,
  }));
  restore = applyEnvOverlayUntilRestored({
    // Not the folder that `env` names: macOS allows 103 characters for the path of a socket, and that one is too deep.
    ...env, TMPDIR: runTempRoot(), LOOM_SUBAGENT_DIR: at("subagents"), FAKE_CHILD_CALLS: at("calls"), FAKE_CHILD_HEARD: at("heard"), FAKE_CHILD_LOG: at("log"), MCP_TOOL_TIMEOUT: "1",
  });
  pi = piProcess();
  task = { agent: "specify-agent", task: `Use the specify skill. Ask the user, then write ${SPEC}.` };
  expect(await pi.emit("tool_call", { toolName: "loom_interactive_subagent", toolCallId: "call-1", input: task }, session())).toEqual([undefined]);
});
afterEach(() => restore());

/** Routing that sends every child to `backend`, or to the parent's model where that cannot do it. */
const routedTo = (backend: CliBackend) => ({
  context: {
    config: value(parseModelRoutingConfig({
      schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
      targets: { chosen: { model: TARGETS[backend], thinkingLevel: "high" }, list: { firstAvailable: ["chosen", "parent"] } },
      rules: [{ id: "all", when: { parentClass: "cloud" }, use: { kind: "named", target: "list" } }],
    })),
    parentRef: { provider: "openai-codex", model: "gpt" }, served: {},
    backends: { ...NO_BACKEND_OBSERVATION, logins: { claude: true, agy: true, "openai-codex": true } },
  },
});

const interview = (backend: CliBackend, calls: readonly FakeCall[], relay: DialogRelay, more: Partial<Parameters<typeof runInteractiveSubagent>[0]> = {}) => {
  writeFileSync(at("calls"), JSON.stringify(calls));
  return runInteractiveSubagent({ ...task, cwd: root, packageRoot: PACKAGE, piAgentDir, routing: routedTo(backend), relay, ...more },
    { spawnChild: () => { throw new Error("a Pi child was started"); } });
};
const document = (content = CANONICAL_SPEC): FakeCall => ({ does: "write", path: join(root, SPEC), content });
const phase = () => JSON.parse(readFileSync(join(root, ".pi/state/active_task_graph.json"), "utf8")) as { current_phase: string; phase_artifacts: Record<string, string> };
const never: DialogRelay = async () => { throw new Error("the user was asked"); };

describe.each(CLI_BACKENDS)("an interview on %s", (backend) => {
  it("asks the user in the parent's own dialogs, writes its document, and ends the phase", async () => {
    const shown: ExtensionUiRequest[] = [];
    const progress: InteractiveAgentProgress[] = [];
    const relay: DialogRelay = async (request) => {
      shown.push(request);
      if (request.kind === "select") return { type: "extension_ui_response", id: request.id, value: shown.length === 1 ? request.options[1]! : request.options.at(-1)! };
      return { type: "extension_ui_response", id: request.id, value: "Ochre" };
    };
    const result = await interview(backend, [{ does: "ask", questions: [COLOUR, COLOUR] }, document()], relay, { onUpdate: (partial) => progress.push(partial) });
    expect(result).toMatchObject({ status: "completed", backend, evidence: `${backend}-transcript`, outcome: "success", exitCode: 0, requestedModel: `${TARGETS[backend]}:high`, routing: { decision: "override" } });
    expect(shown).toMatchObject([
      { kind: "select", title: "Colour: Which colour?", options: ["[ ] 1. Red — warm", "[ ] 2. Teal — calm", "Type a different answer…"] },
      { kind: "select" },
      { kind: "input", placeholder: "Type your answer" },
    ]);
    expect(new Set(shown.map((request) => "id" in request ? request.id : "")).size).toBe(3);
    expect(JSON.stringify(result.messages)).toContain("Colour: Teal\\nColour: Ochre");
    expect(progress.at(-1)).toMatchObject({ status: "running", agent: "specify-agent", messages: ["AskUserQuestion", "write"].map((name) => ({ role: "assistant", content: [{ type: "toolCall", name }] })) });

    await pi.emit("tool_result", { toolName: "loom_interactive_subagent", toolCallId: "call-1", content: [], details: { results: [result] } }, session());
    expect(readFileSync(join(root, SPEC), "utf8")).toBe(CANONICAL_SPEC);
    expect(phase().current_phase).not.toBe("specify");
    expect(phase().phase_artifacts.specify).toBe(SPEC);
  });

  it("does not end the phase on a document population would refuse, and tells the parent why (ADR-0202)", async () => {
    const result = await interview(backend, [document("# Spec\n")], never);
    // One answer per tool_result handler; settlement's replaces what the parent model reads.
    const answers = await pi.emit("tool_result", { toolName: "loom_interactive_subagent", toolCallId: "call-1", content: [], details: { results: [result] } }, session());
    expect(answers.filter((answer) => answer !== undefined)).toEqual([
      { content: [{ type: "text", text: expect.stringContaining("is not a canonical specification") }], isError: true },
    ]);
    expect(phase().current_phase).toBe("specify");
  });

  it("waits for the user past the time in which it may be silent, and leaves no desk open", async () => {
    writeFileSync(at("calls"), JSON.stringify([{ does: "ask", questions: [COLOUR] }]));
    const sockets = () => process.getActiveResourcesInfo().filter((name) => name === "PipeWrap").length;
    const before = sockets();
    const { end, report } = await runCliChild({
      backend, work: "interview", task: "Ask.", systemPrompt: "You ask.\n<!-- LOOM_PI_AGENT_ID:specify-agent -->", model: "m", effort: "high", cwd: root,
      limits: { ...CLI_CHILD_LIMITS[backend], silenceMs: 4_000 }, onLine: () => "answering",
      dialogs: () => ({ select: async (_title, options) => { expect(sockets()).toBeGreaterThan(before); await new Promise((next) => setTimeout(next, 5_000)); return options[0]; }, input: async () => undefined }),
    });
    expect([end.stopped, report.kind]).toEqual([null, "messages"]);
    expect(JSON.stringify(report)).toContain("Colour: Red");
    await vi.waitFor(() => expect(sockets()).toBe(before));
  });

  it.each([["cancels", { cancelled: true }], ["gives no answer", null]] as const)("goes on when the user %s, and is told so", async (_what, answer) => {
    const result = await interview(backend, [{ does: "ask", questions: [COLOUR] }, document()], async (request) => answer === null || !("id" in request) ? null : { type: "extension_ui_response", id: request.id, ...answer });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result.messages)).toContain("Colour: user cancelled");
  });

  it("is told why a question could not be asked, and the run still counts", async () => {
    const result = await interview(backend, [{ does: "ask", questions: [] }, document()], never);
    expect(result).toMatchObject({ exitCode: 0, evidence: `${backend}-transcript` });
    expect(JSON.stringify(result.messages)).toContain("do not fit the tool's schema");
  });

  it("closes an open question when the run is broken off", async () => {
    const stop = new AbortController();
    let closed = false;
    const result = await interview(backend, [{ does: "ask", questions: [COLOUR] }, document()], (request, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { closed = true; resolve(null); });
      expect(request.kind).toBe("select");
      stop.abort();
    }), { signal: stop.signal });
    expect(closed).toBe(true);
    expect(result).toMatchObject({ outcome: "aborted", stopReason: "aborted", messages: [], errorMessage: `${backend} was aborted` });
    expect(existsSync(join(root, SPEC))).toBe(false);
  });

  it("runs on another model without its permission to write, which is what confines it", async () => {
    await expect(interview(backend, [], never, { task: "Ask, then write." })).rejects.toThrow("a Pi child was started");
  });

  it("is told of the tool it asks with, by the name it has there, and to wait a week for it", async () => {
    await interview(backend, [document()], never);
    const { args, instructions, settings, waitsSeconds, offered } = JSON.parse(readFileSync(at("log"), "utf8")) as { args: string[]; instructions?: string; settings: unknown; waitsSeconds: number; offered?: string[] };
    if (backend === "agy") expect(offered).toEqual(["ask_user"]);
    expect(waitsSeconds).toBe(604_800);
    const told = instructions ?? args.join(" ");
    expect(settings).toBeDefined();
    expect(told).toContain("ask_user");
    if (backend === "claude") expect(args[args.indexOf("--allowedTools") + 1]!.split(",")).toEqual(["Read", "Grep", "Glob", "Edit", "Write", "Bash", "mcp__loom__ask_user"]);
  });
});

describe("an interview on claude whose document the next phase would refuse (ADR-0216)", () => {
  const settled = (result: unknown) => pi.emit("tool_result", { toolName: "loom_interactive_subagent", toolCallId: "call-1", content: [], details: { results: [result] } }, session());
  const holds = () => existsSync(at("heard")) ? readFileSync(at("heard"), "utf8").match(/^Stop: /gmu)?.length ?? 0 : 0;

  it("is told the parser's reason before it ends, repairs the document it wrote, and ends the phase with its last answer", async () => {
    const result = await interview("claude", [document("# Spec\n"), { does: "end", says: "FIRST: written" }, document(), { does: "end", says: "SECOND: the whole report" }], never);
    expect(holds()).toBe(1);
    expect(readFileSync(at("heard"), "utf8")).toContain("is not a canonical specification");
    expect(result).toMatchObject({ exitCode: 0, outcome: "success", evidence: "claude-transcript" });
    expect(JSON.stringify(result.messages?.at(-1))).toContain("SECOND: the whole report");
    await settled(result);
    expect(phase().phase_artifacts.specify).toBe(SPEC);
    expect(phase().current_phase).not.toBe("specify");
  });

  it("is let go at the cap when it does not repair it, and the parent says how often it was held", async () => {
    const result = await interview("claude", [document("# Spec\n")], never);
    expect(holds()).toBe(PHASE_END_MAX_BLOCKS);
    expect(JSON.stringify(await settled(result))).toContain(`this child was held open ${PHASE_END_MAX_BLOCKS} time(s)`);
    expect(phase().current_phase).toBe("specify");
  });
});

describe("the tool that starts an interview", () => {
  type Execute = (id: string, params: object, signal: undefined, onUpdate: (partial: { content: { text: string }[] }) => void, ctx: object) => Promise<{ content: { text: string }[]; details: { results: unknown[] } }>;
  const registered = () => {
    let execute: Execute | undefined;
    let shutDown: (() => Promise<void>) | undefined;
    const ends: (readonly [channel: string, end: unknown])[] = [];
    registerInteractiveSubagentTool({
      on: (_event: string, handler: () => Promise<void>) => { shutDown = handler; },
      events: { emit: (channel: string, end: unknown) => { ends.push([channel, end]); } },
      registerTool: (tool: { execute: Execute }) => { execute = tool.execute; },
    } as never, PACKAGE, piAgentDir);
    return { execute: execute!, shutDown: shutDown!, ends };
  };
  const context = (ui: object) => ({ hasUI: true, cwd: root, model: { provider: "openai-codex", id: "gpt" }, thinkingLevel: "high", ui });
  beforeEach(() => {
    writeFileSync(join(piAgentDir, "model-routing.json"), JSON.stringify({
      schemaVersion: 1, defaultClass: "cloud", modelClasses: { local: ["desktop-vllm/*"] },
      targets: { chosen: { model: TARGETS.claude, thinkingLevel: "high" }, list: { firstAvailable: ["chosen"] } },
      rules: [{ id: "all", when: { parentClass: "cloud" }, use: { kind: "named", target: "list" } }],
    }));
    write(join(temp, "home"), ".claude.json", JSON.stringify({ oauthAccount: {} }));
  });

  it("says where the Agent runs and what it does, and gives back its answer", async () => {
    writeFileSync(at("calls"), JSON.stringify([{ does: "ask", questions: [COLOUR] }, document()]));
    const updates: string[] = [];
    const result = await registered().execute("call-1", task, undefined, ({ content }) => updates.push(content[0]!.text), context({ select: async (_title: string, options: string[]) => options[0] }));
    expect(result.content).toEqual([{ type: "text", text: "All done." }]);
    expect(result.details.results).toMatchObject([{ backend: "claude", exitCode: 0 }]);
    expect(updates).toEqual(["waits for your answer", "write"].map((step) => `specify-agent runs on claude/claude-opus-5-6:high (${step})…`));
  });

  it("ends the program, and its open question, when the session shuts down", async () => {
    writeFileSync(at("calls"), JSON.stringify([{ does: "ask", questions: [COLOUR] }]));
    const { execute, shutDown } = registered();
    let asked: () => void;
    const open = new Promise<void>((resolve) => { asked = resolve; });
    let closed = false;
    const run = execute("call-1", task, undefined, () => undefined, context({
      select: (_title: string, _options: string[], { signal }: { signal: AbortSignal }) => new Promise((resolve) => { signal.addEventListener("abort", () => { closed = true; resolve(undefined); }); asked(); }),
    }));
    await open;
    await shutDown();
    expect(closed).toBe(true);
    expect((await run).details.results).toMatchObject([{ outcome: "aborted" }]);
  });

  it("tells the launcher how the program ended, and of an outage it met, by which the launcher routes the next start", async () => {
    const start = async (calls: readonly FakeCall[]) => {
      writeFileSync(at("calls"), JSON.stringify(calls));
      const { execute, ends } = registered();
      await execute("call-1", task, undefined, () => undefined, context({}));
      return ends;
    };
    const known = { provider: "claude", model: "claude-opus-5-6" };
    expect(await start([{ does: "run", command: "true", wrong: "limited" }])).toMatchObject([
      ["subagent:child-ended:v1", { ...known, exitCode: 1, outage: { reason: "rate limited", scope: "backend" } }],
    ]);
  });
});
