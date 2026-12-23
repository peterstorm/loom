/**
 * Claude Code's hook scripts for an agent it isolated (ADR-0167), run as it
 * runs them: each process starts inside the agent's worktree, only
 * CLAUDE_PROJECT_DIR names the project, and nothing else points at the graph.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SUBAGENT_DIR } from "../../src/config";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { ARMED_ARTIFACT, armedClaudeImplementation, armedTask, REGRESSION_ONLY, writesTranscript, type ArmedClaudeImplementation } from "../fixtures/claude-implementation-attempt";
import { git, write } from "../fixtures/git-repository";
import { frozenDocument } from "../fixtures/manifest-documents";

const armed: ArmedClaudeImplementation[] = [];
afterEach(() => { for (const one of armed.splice(0)) one.dispose(); });

/** Run one hook script inside `cwd` with the payload Claude Code gives it. */
function hook(one: ArmedClaudeImplementation, cwd: string, script: string, input: object, project = one.root) {
  const { status, stderr } = spawnSync("bash", [join(LOOM_PACKAGE_ROOT, "hooks", "scripts", script)], {
    cwd, encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: LOOM_PACKAGE_ROOT, CLAUDE_PROJECT_DIR: project, LOOM_SUBAGENT_DIR: SUBAGENT_DIR, LOOM_GATE: "off" },
    input: JSON.stringify({ session_id: one.sessionId, agent_id: one.agentId, agent_type: "loom:code-implementer-agent", cwd, ...input }),
  });
  return { status, stderr };
}

/** T1's agent is dispatched and has not started; T2 waits for its spawn. */
async function isolating(use: "on" | "off" = "on"): Promise<ArmedClaudeImplementation> {
  const one = await armedClaudeImplementation({
    label: "isolated-hooks", verificationPolicy: REGRESSION_ONLY, publishSidecar: false,
    siblings: [armedTask(["src/two.ts"], REGRESSION_ONLY, "T2")],
    seed: (graph) => ({ ...graph, verification_manifest: frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } }) }),
  });
  armed.push(one);
  return one;
}

it.each(["on", "off"] as const)("refuses a spawn whose TaskGraph no hook in a worktree would find, only where attempts are isolated: %s", async (use) => {
  const one = await isolating(use);
  const project = join(one.root, "pkg");
  const moved = join(project, ".claude", "state", "active_task_graph.json");
  write(project, ".claude/plans/plan.md", "# Plan\n");
  const plan = join(project, ".claude", "plans", "plan.md");
  const graph = JSON.parse(readFileSync(one.statePath, "utf8")) as object;
  rmSync(one.statePath);
  write(project, ".claude/state/active_task_graph.json", JSON.stringify({ ...graph, plan_file: plan, phase_artifacts: { architecture: plan }, skipped_phases: ["plan-alignment"] }));
  const spawned = hook(one, project, "validate-task-execution.sh", {
    hook_event_name: "PreToolUse", tool_name: "Agent", agent_id: undefined, agent_type: undefined,
    tool_input: { subagent_type: "loom:code-implementer-agent", prompt: "**Task ID:** T2\nUse the code-implementer skill.", description: "two", model: "opus" },
  }, project);
  const refusal = `look for the TaskGraph at ${join(one.root, ".claude/state/active_task_graph.json")}; this one is at ${moved}`;
  expect(spawned).toEqual(use === "on" ? { status: 2, stderr: expect.stringContaining(refusal) } : { status: 0, stderr: "" });
}, 60_000);

it("governs an isolated agent from its first hook to its settlement", async () => {
  const one = await isolating();
  write(one.root, ARMED_ARTIFACT, "uncommitted\n");
  const worktree = join(one.root, ".claude", "worktrees", `agent-${one.agentId}`);
  git(one.root, ["worktree", "add", "--quiet", "--detach", worktree]);
  const transcript = join(one.root, ".claude", "transcript.jsonl");
  write(one.root, ".claude/transcript.jsonl", `${JSON.stringify({ type: "user", message: { role: "user", content: "**Task ID:** T1" } })}\n`);

  expect(hook(one, worktree, "mark-subagent-active.sh", { hook_event_name: "SubagentStart", agent_transcript_path: transcript })).toMatchObject({ status: 0 });
  // A project without uncommitted work of its own would not show it: the read comes first, and must find that work.
  expect(hook(one, worktree, "ready-attempt-worktree.sh", {
    hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(worktree, ARMED_ARTIFACT) }, agent_transcript_path: transcript,
  })).toEqual({ status: 0, stderr: "" });
  expect(readFileSync(join(worktree, ARMED_ARTIFACT), "utf8")).toBe("uncommitted\n");
  const edit = (file_path: string) => hook(one, worktree, "block-direct-edits.sh", {
    hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path, content: "x" }, agent_transcript_path: transcript,
  });
  expect(edit(join(worktree, ARMED_ARTIFACT))).toEqual({ status: 0, stderr: "" });
  expect(edit(join(one.root, ARMED_ARTIFACT))).toMatchObject({ status: 2, stderr: expect.stringContaining(worktree) });

  write(one.root, ".claude/transcript.jsonl", writesTranscript("**Task ID:** T1", [join(worktree, ARMED_ARTIFACT)]));
  hook(one, worktree, "dispatch.sh", { hook_event_name: "SubagentStop", agent_transcript_path: transcript });
  const graph = JSON.parse(readFileSync(one.statePath, "utf8")) as { tasks: { implementation_attempt_history?: unknown[] }[] };
  expect(graph.tasks[0]?.implementation_attempt_history).toHaveLength(1);
}, 60_000);
