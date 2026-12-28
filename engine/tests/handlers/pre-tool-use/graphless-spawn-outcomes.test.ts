/**
 * What `validate-task-execution.sh` does to a spawn when no TaskGraph exists
 * (ADR-0214): stating an answer format adds text and enforces nothing.
 *
 * Before the format was stated, a graphless spawn that carried no spawn marker
 * reached no gate at all: the shim exited 0 and said nothing. That outcome is
 * the baseline of every row here, and two differences are allowed: the prompt
 * of a Loom role the parent briefs itself, and a note to the operator when a
 * payload that names such a role cannot be read. A payload that mentions a
 * marker keeps the whole gate, as before.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANSWER_FORMATS, withAnswerFormat } from "../../../src/core/answer-formats";
import { AGENT_POLICIES } from "../../../src/core/model-profiles";
import { FAIL_CLOSED_ROUTES, KNOWN_HANDLERS } from "../../../src/handler-routes";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SESSION = "5f0c3a1e-2b4d-4c6e-8f10-123456789abc";
const SPAWNED = AGENT_POLICIES.map(({ agent }) => agent).filter((agent) => ANSWER_FORMATS[agent].kind === "spawned");

let project: string;
beforeAll(() => {
  project = canonicalTempDir("loom-graphless-spawn-");
  mkdirSync(join(project, "subagents"));
});
afterAll(() => rmSync(project, { recursive: true, force: true }));

const environment = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: PACKAGE_ROOT,
  LOOM_STATE_PATH: join(project, ".claude", "state", "active_task_graph.json"), LOOM_SUBAGENT_DIR: join(project, "subagents"),
});
const run = (command: string, args: readonly string[], input: string) => {
  const { status, stdout, stderr } = spawnSync(command, args, { input, encoding: "utf-8", cwd: project, env: environment() });
  return { status, stdout, stderr };
};
const shim = (stdin: string) => run("bash", [join(PACKAGE_ROOT, "hooks", "scripts", "validate-task-execution.sh")], stdin);
/** The whole gate, which the shim hands a payload that mentions a marker. */
const wholeGate = (stdin: string) => run("bun", [join(PACKAGE_ROOT, "engine", "src", "cli.ts"), "pre-tool-use", "validate-task-execution"], stdin);

type ToolInput = Readonly<Record<string, unknown>>;
const call = (toolInput: ToolInput, toolName = "Agent"): string =>
  JSON.stringify({ session_id: SESSION, tool_name: toolName, tool_input: toolInput });

/** The outcome of every one of these spawns before a format was stated: it proceeds and the hook says nothing. */
const UNTOUCHED = { status: 0, stdout: "", stderr: "" };

describe("a graphless spawn of a Loom role the parent briefs itself gains its answer format and nothing else", () => {
  const rows: readonly (readonly [string, ToolInput & Readonly<{ subagent_type: string; prompt: string }>])[] = [
    ...SPAWNED.map((agent) => [`${agent}, no model`, { subagent_type: `loom:${agent}`, prompt: "Do the work." }] as const),
    ["a model its LLM Profile does not name", { subagent_type: "loom:security-hunter-agent", model: "haiku", prompt: "Hunt." }],
    ["an unfilled template variable", { subagent_type: "loom:security-critic-agent", prompt: "Judge {wave_tasks}." }],
    ["another call's fields kept", { subagent_type: "loom:security-hunter-agent", description: "hunt", run_in_background: true, prompt: "Hunt." }],
    ["text naming an issued request", { subagent_type: "loom:security-hunter-agent", prompt: "LOOM_REQUEST_ID: request:x:1\nLOOM_CONTEXT_DIGEST: none" }],
  ];

  it.each(rows)("%s", (_name, toolInput) => {
    const told = withAnswerFormat(toolInput.subagent_type, toolInput.prompt);
    expect(told.startsWith(`${toolInput.prompt}\n\n`)).toBe(true);
    const { status, stdout, stderr } = shim(call(toolInput));
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...toolInput, prompt: told } } });
  });
});

describe("every other graphless spawn is left exactly as it was", () => {
  it.each([
    ["a reviewer that mentions a told role, no model", { subagent_type: "loom:code-reviewer", prompt: "Look at decompose-agent." }],
    ["an implementer that mentions one, no model", { subagent_type: "loom:code-implementer-agent", prompt: "Edit agents/security-critic-agent.md." }],
    ["a foreign agent that mentions one", { subagent_type: "Explore", prompt: "Find security-hunter-agent." }],
    ["no agent type, and a mention", { prompt: "Find security-critic-agent." }],
    ["a project's own agent of the same bare name", { subagent_type: "decompose-agent", prompt: "Decompose." }],
    ["another plugin's agent of the same name", { subagent_type: "other:security-critic-agent", prompt: "Judge." }],
    ["a judge, whose issued request states the format", { subagent_type: "loom:arch-judge-agent", prompt: "Judge." }],
    ["a told role with no prompt", { subagent_type: "loom:security-hunter-agent" }],
    ["a told role whose prompt states the format", { subagent_type: "loom:security-critic-agent", prompt: withAnswerFormat("security-critic-agent", "Judge.") }],
    ["no mention at all", { subagent_type: "loom:deepen-agent", prompt: "Look around." }],
  ] as const satisfies readonly (readonly [string, ToolInput])[])("%s", (_name, toolInput) => {
    expect(shim(call(toolInput))).toEqual(UNTOUCHED);
  });

  it("lets a call that spawns nothing through", () => {
    expect(shim(call({ subagent_type: "loom:security-hunter-agent", prompt: "Hunt." }, "Bash"))).toEqual(UNTOUCHED);
  });

  it("lets a payload it cannot read through, and tells the operator no format was added", () => {
    const { status, stdout, stderr } = shim("{ security-hunter-agent");
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ systemMessage: expect.stringMatching(/^state-answer-format: .*no answer format was added/) });
  });

  it("blocks nothing when the route itself crashes: it is a known handler and not fail-closed", () => {
    expect(KNOWN_HANDLERS["pre-tool-use"]?.has("state-answer-format")).toBe(true);
    expect(FAIL_CLOSED_ROUTES.has("pre-tool-use/state-answer-format")).toBe(false);
  });
});

describe("a graphless spawn that mentions a marker keeps the whole gate", () => {
  it.each([
    ["a review request no run issued", { subagent_type: "loom:review-verifier-agent", prompt: "LOOM_REVIEW_REQUEST: request:elsewhere:1" }, "unknown request"],
    ["a brief with no TaskGraph", { subagent_type: "loom:code-implementer-agent", prompt: "LOOM_IMPLEMENTATION_BRIEF: T1" }, "cannot expand"],
    ["a told role that also mentions a marker, no model", { subagent_type: "loom:security-hunter-agent", prompt: "Read about LOOM_REVIEW_REQUEST." }, "missing an explicit claude-code model"],
  ] as const)("%s", (_name, toolInput, refusal) => {
    const outcome = shim(call(toolInput));
    expect(outcome).toEqual(wholeGate(call(toolInput)));
    expect(outcome.status).toBe(2);
    expect(outcome.stderr).toContain(refusal);
  });
});
