/**
 * The attempt's Bash guard in the real Pi extension (ADR-0221): `tool_call`
 * refuses a granted implementing child's Git write in its project, and every
 * command of a child whose write grant was rejected. What the guard decides of
 * a command, and why, is pinned in `attempt-bash-guard.test.ts`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { injectPiWriteGrant, issuePiWriteGrant } from "../../../pi/write-grant";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlay } from "../fixtures/env-overlay";
import { piProcess } from "../fixtures/fake-pi";
import { committedRepository, write } from "../fixtures/git-repository";
import { OWED_ERA, i6Graph, requiredTask } from "../fixtures/red-then-green-status-fixtures";
import { SPENDING_COMMAND } from "../fixtures/spending-command";
import { TOO_MUCH_ADVICE } from "../../src/core/shell-match-views";

const temp = canonicalTempDir("loom-pi-attempt-bash-");
const root = join(temp, "project");
const graph = join(root, ".pi/state/active_task_graph.json");
const agent = "code-implementer-agent";
const GRANT_REJECTED = { message: expect.objectContaining({ customType: "loom-write-grant-error" }) };

beforeAll(() => {
  const planFile = join(temp, "plan.md");
  mkdirSync(root);
  writeFileSync(planFile, "# Plan\n");
  committedRepository(root, { ".gitignore": ".pi/\n", "src/one.ts": "one\n" });
  write(root, ".pi/state/active_task_graph.json", JSON.stringify({
    ...i6Graph([requiredTask("T1", OWED_ERA, ["src/one.ts", "src/one.test.ts"])]),
    spec_trace_version: 2, plan_file: planFile, phase_artifacts: { architecture: planFile }, skipped_phases: ["plan-alignment"],
  }));
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const inProject = <T>(run: () => Promise<T>): Promise<T> => withEnvOverlay({
  LOOM_STATE_PATH: undefined, LOOM_ORCHESTRATION_RUNS_ROOT: undefined, LOOM_ORCHESTRATION_RUN_DIR: undefined,
  LOOM_SUBAGENT_DIR: join(temp, "subagents"),
}, run);

const grantedPrompt = (): string =>
  injectPiWriteGrant("Task ID: T1 implement the thing", issuePiWriteGrant({ agent, taskId: "T1", cwd: root, taskGraphPath: graph }));

/** One child process that was started with `prompt`, and what its extension answers a call. */
async function startedChild(id: string | undefined, prompt: string) {
  const pi = piProcess();
  const session = { cwd: root, sessionManager: { getSessionId: () => id }, hasUI: false };
  const told = await pi.emit("before_agent_start", {
    messageType: "user", prompt, systemPrompt: `<!-- LOOM_PI_AGENT_ID:${agent} -->`,
  }, session);
  const call = async (toolName: string, input: Record<string, unknown>) =>
    (await pi.emit("tool_call", { toolName, toolCallId: "call-1", input }, session))[0];
  return {
    told,
    call,
    bash: (command: string) => call("bash", { command }),
    write: (path: string) => call("write", { path, content: "x" }),
    end: () => pi.emit("session_shutdown", {}, session),
  };
}

describe("the Pi extension's tool_call, for a child's bash", () => {
  it("refuses a granted implementing child's Git write in its project, and lets it read", () => inProject(async () => {
    const child = await startedChild("019fca39-f989-7510-8e62-50dadbcae021", grantedPrompt());
    expect(child.told).not.toContainEqual(GRANT_REJECTED);
    expect(await child.bash("git commit -am x")).toEqual({ block: true, reason: expect.stringContaining("ADR-0221") });
    expect(await child.bash("git status")).toBeUndefined();
    await child.end();
  }));

  it("blocks a command too much to read, by the State File guard, which Pi asks first", () => inProject(async () => {
    const child = await startedChild("019fca39-f989-7510-8e62-50dadbcae025", grantedPrompt());
    const answer = await child.bash(SPENDING_COMMAND);
    expect(answer).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining(TOO_MUCH_ADVICE) }));
    expect(answer).toEqual(expect.objectContaining({ reason: expect.stringContaining("loom-guarded state") }));
    await child.end();
  }));

  it("blocks a call this guard crashes on, under the guard's own name", () => inProject(async () => {
    const child = await startedChild("019fca39-f989-7510-8e62-50dadbcae024", grantedPrompt());
    /** A harmless command that can be read `reads` times, then no more. */
    const unreadableAfter = (reads: number): Record<string, unknown> => {
      let left = reads;
      return { get command(): string { if (left-- <= 0) throw new Error("the input is gone"); return "git status"; } };
    };
    // Each guard reads the command, so allowing one read more each time crashes every one of them in turn.
    const answers: unknown[] = [];
    for (let reads = 0; reads < 20; reads++) answers.push(await child.call("bash", unreadableAfter(reads)));
    expect(answers).toContainEqual({ block: true, reason: "loom guard 'attempt-bash' crashed (failing closed): the input is gone" });
    expect(answers.at(-1)).toBeUndefined();
    await child.end();
  }));

  it("runs no command of a child whose write grant was rejected, as it makes no edit", () => inProject(async () => {
    // A grant is spent once: a second child that is started with it is refused.
    const prompt = grantedPrompt();
    const first = await startedChild("019fca39-f989-7510-8e62-50dadbcae022", prompt);
    const child = await startedChild("019fca39-f989-7510-8e62-50dadbcae023", prompt);
    expect(child.told).toContainEqual(GRANT_REJECTED);
    for (const command of ["git commit -am x", "git status", "npm test"]) {
      expect(await child.bash(command), command).toEqual({ block: true, reason: expect.stringMatching(/write grant was rejected[^]*final answer/u) });
    }
    expect(await child.write("src/one.test.ts")).toMatchObject({ block: true });
    await child.end();
    await first.end();
  }));

  it("holds a rejected child without a session id to the same, saying why its grant was rejected", () => inProject(async () => {
    const child = await startedChild(undefined, grantedPrompt());
    expect(child.told).toContainEqual(GRANT_REJECTED);
    for (const answer of [await child.bash("git status"), await child.write("src/one.test.ts")]) {
      expect(answer).toEqual({ block: true, reason: expect.stringContaining("(child session or grant agent identity is invalid)") });
    }
    await child.end();
  }));
});
