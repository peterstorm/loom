/**
 * A Task may declare a tracked symlink as an artifact, for example to delete
 * it (ADR-0141). Dispatch used to refuse it: "Cannot snapshot declared
 * artifacts for T9: declared artifact must not traverse a symlink". The
 * attempt baselines now snapshot the link itself, by its target text, and
 * never follow it, even when it points outside the repository. A symlink in
 * any parent component of a declared path still blocks dispatch.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalTaskGraphPath } from "../../src/core/engine-owned-paths";
import { registerTaskExecutionBatch } from "../../src/handlers/task-execution";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlay, type EnvironmentOverlay } from "../fixtures/env-overlay";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LINK = "workspace/skills/crossfit-coach";

type Fixture = Readonly<{ root: string; statePath: string; target: string; env: EnvironmentOverlay }>;

/** A repository tracking `LINK` as a symlink to a skill directory outside it,
 *  with a graph whose T9 declares `fileList`. */
function repositoryWithTrackedLink(fileList: readonly string[]): Fixture {
  const root = canonicalTempDir("loom-leaf-symlink-dispatch-");
  const outside = canonicalTempDir("loom-leaf-symlink-target-");
  roots.push(root, outside);
  const target = join(outside, "skills", "crossfit-coach");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "outside the repository\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  mkdirSync(join(root, "workspace", "skills"), { recursive: true });
  symlinkSync(target, join(root, LINK));
  writeFileSync(join(root, ".gitignore"), ".claude/\nsubagents/\n");
  execFileSync("git", ["add", ".gitignore", LINK], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  expect(execFileSync("git", ["ls-files", "-s", LINK], { cwd: root, encoding: "utf-8" })).toMatch(/^120000 /);
  const statePath = join(root, canonicalTaskGraphPath(".claude"));
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, JSON.stringify(graphFixture([
    taskFixture({
      id: "T9", description: "remove the crossfit-coach skill link", agent: "code-implementer-agent",
      wave: 1, status: "pending", depends_on: [], file_list: [...fileList],
    }),
  ]), null, 2));
  const env: EnvironmentOverlay = {
    LOOM_STATE_PATH: undefined, PI_CODING_AGENT: undefined, PI_CODING_AGENT_DIR: undefined,
    CLAUDE_PROJECT_DIR: root, LOOM_SUBAGENT_DIR: join(root, "subagents"),
  };
  return { root, statePath, target, env };
}

const spawn = { kind: "implementation" as const, prompt: "Task ID: T9", description: "" };

const dispatch = (repo: Fixture) =>
  withEnvOverlay(repo.env, () => registerTaskExecutionBatch([spawn], "parallel", undefined, repo.root));

const stored = (statePath: string): TaskGraph => JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;

describe("dispatch of a Task declaring a tracked leaf symlink", () => {
  it("registers, snapshotting the link by its target text without following it", async () => {
    const repo = repositoryWithTrackedLink([LINK]);

    await expect(dispatch(repo)).resolves.toMatchObject({ kind: "registered" });

    const task = stored(repo.statePath).tasks.find(({ id }) => id === "T9");
    const linkSnapshot = { kind: "symlink", digest: createHash("sha256").update(repo.target).digest("hex") };
    expect(task?.attempt_artifact_baseline).toEqual([{ artifact: LINK, snapshot: linkSnapshot }]);
    expect(stored(repo.statePath).executing_tasks).toEqual(["T9"]);
  });

  it("still blocks a declared path that traverses a symlinked parent component", async () => {
    const repo = repositoryWithTrackedLink([`${LINK}/SKILL.md`]);
    const before = readFileSync(repo.statePath, "utf8");

    await expect(dispatch(repo)).resolves.toEqual({
      kind: "block",
      message: `BLOCKED: Cannot snapshot declared artifacts for T9: declared artifact must not traverse a symlink: ${LINK}/SKILL.md`,
    });
    expect(readFileSync(repo.statePath, "utf8")).toBe(before);
  });
});
