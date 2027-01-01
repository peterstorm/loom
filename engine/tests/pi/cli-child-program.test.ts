/** What each program is started with, as its launch writes it down. The end-to-end tests are in `cli-child.test.ts` and `cli-interview.test.ts`. */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_CHILD } from "../../../pi/agy-child-program";
import { CLAUDE_CHILD, type ClaudeChildHooks } from "../../../pi/claude-child-program";
import { childEndCommand, childHookCommand, END_HOOK_SECONDS, HOOK_SECONDS } from "../../../pi/cli-child-bridge";
import type { CliChildProgram } from "../../../pi/cli-child-program";
import { WORK_ALLOWS, type JudgedWork } from "../../src/core/cli-backend";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository } from "../fixtures/git-repository";

let temp: string;
beforeEach(() => {
  temp = canonicalTempDir("loom-cli-program-");
  mkdirSync(join(temp, "project"));
  mkdirSync(join(temp, "run"));
  committedRepository(join(temp, "project"), { "README.md": "# Project\n" });
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

const launch = ({ launch: start }: CliChildProgram, work: JudgedWork) => {
  const [project, directory] = [join(temp, "project"), join(temp, "run")];
  return start({ job: { backend: "claude", work, task: "Do it.", systemPrompt: "You do it.", model: "m", effort: "high", cwd: project, directory }, root: project, project, prompt: "Do it.", hookCommand: childHookCommand("/judge"), endCommand: childEndCommand("/judge") });
};
const serversIn = (path: string): Record<string, unknown> => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers;
const asking = (toolFile: string) => ({ command: "sh", args: ["-c", expect.stringContaining(toolFile)] });

describe("the hooks claude is given", () => {
  const CALLS = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"];
  it.each(Object.entries(WORK_ALLOWS))("asks before its end only for work that writes, by a command of its own and with time for the checks: %s", (work, { writes }) => {
    const { args } = launch(CLAUDE_CHILD, work as JudgedWork);
    const { hooks } = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")) as { hooks: Record<string, unknown> };
    const running = (command: string, timeout: number) => [{ hooks: [{ type: "command", command, timeout }] }];
    expect(hooks).toEqual({
      ...Object.fromEntries(CALLS.map((event) => [event, running(childHookCommand("/judge"), HOOK_SECONDS)])),
      ...(writes ? { Stop: running(childEndCommand("/judge"), END_HOOK_SECONDS) } : {}),
    });
  });

  it("cannot be swapped: without an answer the hook of a call refuses, and the hook of an end lets go", () => {
    const running = <Command,>(command: Command) => [{ hooks: [{ type: "command" as const, command, timeout: 1 }] }];
    const [call, end] = [childHookCommand("/judge"), childEndCommand("/judge")];
    const right: Pick<ClaudeChildHooks, "PreToolUse" | "Stop"> = { PreToolUse: running(call), Stop: running(end) };
    // @ts-expect-error -- the command of a call at the end
    const atEnd: Pick<ClaudeChildHooks, "Stop"> = { Stop: running(call) };
    // @ts-expect-error -- the command of an end at a call
    const atCall: Pick<ClaudeChildHooks, "PreToolUse"> = { PreToolUse: running(end) };
    expect([atEnd.Stop, atCall.PreToolUse]).toEqual([right.PreToolUse, right.Stop]);
  });
});

describe("the servers a program is given", () => {
  const agyServers = (work: JudgedWork) => {
    const { args } = launch(AGY_CHILD, work);
    const home = args[args.indexOf("--add-dir") + 1]!;
    const name = args[args.indexOf("--agent") + 1]!;
    return serversIn(join(home, ".agents", "plugins", name, "mcp_config.json"));
  };

  it("lets agy ask in an interview, for a week and without a search for the tool", () => {
    expect(agyServers("interview")).toEqual({ user: { ...asking("question-tool.json"), tools: { ask_user: { eager: true } }, timeoutSeconds: 604_800 } });
  });

  it("lets agy search where it has no commands", () => {
    expect(agyServers("document-from-files")).toEqual({ loom: { command: expect.stringMatching(/node$/), args: [expect.stringMatching(/search\.mjs$/), join(temp, "project"), expect.stringMatching(/left-out\.json$/)], tools: { search: { eager: true }, list_files: { eager: true } } } });
  });

  it.each(["implement", "read", "document"] as const)("gives neither program one to %s", (work) => {
    expect(agyServers(work)).toEqual({});
    const { args, env } = launch(CLAUDE_CHILD, work);
    expect(args).not.toContain("--mcp-config");
    expect(args.join(" ")).not.toContain("ask_user");
    expect(env.MCP_TOOL_TIMEOUT).toBe(process.env.MCP_TOOL_TIMEOUT);
  });

  it("lets claude ask in an interview, for a week", () => {
    const { args, env } = launch(CLAUDE_CHILD, "interview");
    expect(serversIn(args[args.indexOf("--mcp-config") + 1]!)).toEqual({ loom: asking("question-tool.json") });
    expect(args[args.indexOf("--allowedTools") + 1]).toContain("mcp__loom__ask_user");
    expect(env.MCP_TOOL_TIMEOUT).toBe("604800000");
  });
});
