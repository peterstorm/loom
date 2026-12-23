/**
 * Claude Code's hook scripts for an agent it isolated (ADR-0167), run as it
 * runs them: each process starts inside the agent's worktree, only
 * CLAUDE_PROJECT_DIR names the project, and nothing else points at the graph.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SUBAGENT_DIR } from "../../src/config";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { ARMED_ARTIFACT, armedClaudeImplementation, REGRESSION_ONLY, writesTranscript, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { git, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0)) one.dispose(); });

/** Run one hook script inside `cwd` with the payload Claude Code gives it. */
function hook(one: ArmedClaudeImplementation, cwd: string, script: string, input: object) {
  const { status, stderr } = spawnSync("bash", [join(LOOM_PACKAGE_ROOT, "hooks", "scripts", script)], {
    cwd, encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: LOOM_PACKAGE_ROOT, CLAUDE_PROJECT_DIR: one.root, LOOM_SUBAGENT_DIR: SUBAGENT_DIR, LOOM_GATE: "off" },
    input: JSON.stringify({ session_id: one.sessionId, agent_id: one.agentId, agent_type: "loom:code-implementer-agent", cwd, ...input }),
  });
  return { status, stderr };
}

it("governs an isolated agent from its first hook to its settlement", async () => {
  const one = await armedClaudeImplementation({
    label: "isolated-hooks", verificationPolicy: REGRESSION_ONLY, publishSidecar: false,
    seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } }) }),
  });
  armed.push(one);
  write(one.root, ARMED_ARTIFACT, "uncommitted\n");
  const worktree = join(one.root, ".claude", "worktrees", `agent-${one.agentId}`);
  git(one.root, ["worktree", "add", "--quiet", "--detach", worktree]);
  const transcript = join(one.root, ".claude", "transcript.jsonl");
  write(one.root, ".claude/transcript.jsonl", `${JSON.stringify({ type: "user", message: { role: "user", content: "**Task ID:** T1" } })}\n`);

  expect(hook(one, worktree, "mark-subagent-active.sh", { hook_event_name: "SubagentStart", agent_transcript_path: transcript })).toMatchObject({ status: 0 });
  const edit = (file_path: string) => hook(one, worktree, "block-direct-edits.sh", {
    hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path, content: "x" }, agent_transcript_path: transcript,
  });
  expect(edit(join(worktree, ARMED_ARTIFACT))).toEqual({ status: 0, stderr: "" });
  expect(readFileSync(join(worktree, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
  expect(edit(join(one.root, ARMED_ARTIFACT))).toMatchObject({ status: 2, stderr: expect.stringContaining(worktree) });

  write(one.root, ".claude/transcript.jsonl", writesTranscript("**Task ID:** T1", [join(worktree, ARMED_ARTIFACT)]));
  hook(one, worktree, "dispatch.sh", { hook_event_name: "SubagentStop", agent_transcript_path: transcript });
  const graph = JSON.parse(readFileSync(one.statePath, "utf8")) as { tasks: { implementation_attempt_history?: unknown[] }[] };
  expect(graph.tasks[0]?.implementation_attempt_history).toHaveLength(1);
}, 60_000);
