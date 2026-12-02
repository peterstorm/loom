/**
 * A spawn's declared cwd is resolved once, to its physical base, before its
 * TaskGraph is located (loom#296, ADR-0116). A cwd reached through a symlink
 * (macOS `/tmp`, a symlinked `~/dev`) used to stay a logical path, and the
 * State File's strict no-follow parent capture refused it with ELOOP: a false
 * refusal of every implementation spawn. The no-follow rule still covers every
 * component BELOW the resolved base, and a cwd that cannot be resolved still
 * blocks. Each case runs on Linux with a symlink the test creates.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalTaskGraphPath } from "../../src/core/engine-owned-paths";
import {
  registerTaskExecutionBatch,
  rollbackTaskExecutionRegistration,
} from "../../src/handlers/task-execution";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const ENV_KEYS = ["LOOM_STATE_PATH", "CLAUDE_PROJECT_DIR", "LOOM_SUBAGENT_DIR", "PI_CODING_AGENT", "PI_CODING_AGENT_DIR"] as const;
const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
const roots: string[] = [];

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Fixture = Readonly<{ root: string; statePath: string; alias: string }>;

/** A canonical repository holding a Claude Code graph at its native path, and
 *  `alias`, a symlink elsewhere that names the same repository. */
function symlinkedRepository(): Fixture {
  for (const key of ENV_KEYS) delete process.env[key];
  const root = canonicalTempDir("loom-symlinked-spawn-");
  const elsewhere = canonicalTempDir("loom-symlinked-spawn-alias-");
  roots.push(root, elsewhere);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  writeFileSync(join(root, "seed.txt"), "seed\n");
  writeFileSync(join(root, ".gitignore"), ".claude/\n.claude-real/\nsubagents/\n");
  execFileSync("git", ["add", "seed.txt", ".gitignore"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  const statePath = join(root, canonicalTaskGraphPath(".claude"));
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, JSON.stringify(graph(), null, 2));
  process.env.CLAUDE_PROJECT_DIR = root;
  process.env.LOOM_SUBAGENT_DIR = join(root, "subagents");
  const alias = join(elsewhere, "repository");
  symlinkSync(root, alias, "dir");
  return { root, statePath, alias };
}

function graph(): TaskGraph {
  return graphFixture([
    taskFixture({ id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/a.ts"] }),
  ]);
}

const spawn = { kind: "implementation" as const, prompt: "Task ID: T1", description: "" };

const stored = (statePath: string): TaskGraph => JSON.parse(readFileSync(statePath, "utf8")) as TaskGraph;

describe("a symlinked spawn cwd", () => {
  it("registers and rolls back against the canonical graph", async () => {
    const repo = symlinkedRepository();

    const registered = await registerTaskExecutionBatch([spawn], "parallel", undefined, repo.alias);

    expect(registered).toMatchObject({ kind: "registered" });
    if (registered.kind !== "registered") return;
    expect(registered.authorities.map(({ taskId }) => taskId)).toEqual(["T1"]);
    expect(stored(repo.statePath).executing_tasks).toEqual(["T1"]);

    await expect(rollbackTaskExecutionRegistration(registered.authorities, repo.alias)).resolves.toEqual({ kind: "allow" });
    expect(stored(repo.statePath).executing_tasks).toEqual([]);
  });

  it("resolves a subdirectory reached through the symlink to the same canonical graph", async () => {
    const repo = symlinkedRepository();
    mkdirSync(join(repo.root, "src"));

    const registered = await registerTaskExecutionBatch([spawn], "parallel", undefined, join(repo.alias, "src"));

    expect(registered).toMatchObject({ kind: "registered" });
    if (registered.kind !== "registered") return;
    expect(stored(repo.statePath).executing_tasks).toEqual(["T1"]);
    await expect(rollbackTaskExecutionRegistration(registered.authorities, join(repo.alias, "src"))).resolves.toEqual({ kind: "allow" });
    expect(stored(repo.statePath).executing_tasks).toEqual([]);
  });

  it("still refuses a symlink inside the repository, below the resolved base", async () => {
    const repo = symlinkedRepository();
    // `.claude` itself becomes a symlink: the graph is reachable, but only
    // through an engine-owned component the no-follow rule covers.
    renameSync(join(repo.root, ".claude"), join(repo.root, ".claude-real"));
    symlinkSync(join(repo.root, ".claude-real"), join(repo.root, ".claude"), "dir");
    const before = readFileSync(join(repo.root, ".claude-real", "state", "active_task_graph.json"), "utf8");

    for (const cwd of [repo.root, repo.alias]) {
      await expect(registerTaskExecutionBatch([spawn], "parallel", undefined, cwd)).resolves.toMatchObject({
        kind: "block",
        message: expect.stringMatching(/cannot establish task graph authority .*(ELOOP|ENOTDIR)/),
      });
    }
    expect(readFileSync(join(repo.root, ".claude-real", "state", "active_task_graph.json"), "utf8")).toBe(before);
  });

  it("blocks registration and rollback when the declared cwd cannot be resolved", async () => {
    const repo = symlinkedRepository();
    const missing = join(repo.alias, "missing");
    const before = readFileSync(repo.statePath, "utf8");

    await expect(registerTaskExecutionBatch([spawn], "parallel", undefined, missing)).resolves.toEqual({
      kind: "block",
      message: expect.stringContaining(`declared working directory ${missing} cannot be resolved`),
    });
    expect(readFileSync(repo.statePath, "utf8")).toBe(before);

    const registered = await registerTaskExecutionBatch([spawn], "parallel", undefined, repo.alias);
    if (registered.kind !== "registered") throw new Error(`fixture registration failed: ${registered.message}`);
    await expect(rollbackTaskExecutionRegistration(registered.authorities, missing)).resolves.toEqual({
      kind: "block",
      message: expect.stringContaining(`declared working directory ${missing} cannot be resolved`),
    });
    expect(stored(repo.statePath).executing_tasks).toEqual(["T1"]);
  });
});
