/** The repository read behind a start with Type Reshapes, and the registration that asks it (loom#375, ADR-0168). */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTaskExecutionBatch } from "../../src/handlers/task-execution";
import { reshapeStartRefusal } from "../../src/orchestration/reshape-start";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const graph = graphFixture([taskFixture({
  id: "T1", description: "one", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], file_list: ["src/kind.ts"],
  reshaped_types: [{ type: "Kind", path: "src/kind.ts", change: "case", waivers: [] }],
})]);

function repository(files: Readonly<Record<string, string>>): Readonly<{ root: ReturnType<typeof canonicalTempDir>; statePath: string }> {
  const root = canonicalTempDir("loom-reshape-start-");
  roots.push(root);
  const git = (...args: readonly string[]) => execFileSync("git", [...args], { cwd: root });
  git("init", "--quiet");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, ".loom-state"));
  for (const [path, text] of Object.entries({ ".gitignore": ".loom-state/\n", "src/kind.ts": "type Kind = 1", ...files })) writeFileSync(join(root, path), text);
  git("add", "-A");
  git("-c", "user.email=loom@example.test", "-c", "user.name=Loom Test", "commit", "--quiet", "-m", "seed");
  const statePath = join(root, ".loom-state", "active_task_graph.json");
  writeFileSync(statePath, JSON.stringify(graph));
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  vi.stubEnv("CLAUDE_PROJECT_DIR", root);
  vi.stubEnv("LOOM_SUBAGENT_DIR", join(root, ".loom-state", "subagents"));
  return { root, statePath };
}

const register = () => registerTaskExecutionBatch([{ kind: "implementation", prompt: "Task ID: T1", description: "" }]);

describe("starting a Task that reshapes a type", () => {
  it("is refused over a file that depends on the change, and reserves nothing", async () => {
    const { statePath } = repository({ "src/uses.ts": "switch (x as Kind) {}" });
    const before = readFileSync(statePath, "utf8");
    await expect(register()).resolves.toEqual({
      kind: "block",
      message: expect.stringMatching(/^BLOCKED: T1 adds a case to 'Kind' in 'src\/kind\.ts', and src\/uses\.ts .*--add-file 'src\/uses\.ts'/u),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("goes ahead when nothing depends on it", async () => {
    repository({ "src/uses.ts": "const k: Kind = 1" });
    await expect(register()).resolves.toMatchObject({ kind: "registered", authorities: [{ taskId: "T1" }] });
  });

  it("is refused when the repository cannot be read, naming why", () => {
    const root = canonicalTempDir("loom-reshape-start-none-");
    roots.push(root);
    expect(reshapeStartRefusal(join(root, "absent"), graph, { taskIds: ["T1"], reclaims: new Map() })).toMatch(/^the repository cannot be read for the types and functions T1 reshape: ./u);
  });

  it("reads no repository when no Task it starts reshapes a type", () => {
    expect(reshapeStartRefusal("/nowhere", graph, { taskIds: ["T2"], reclaims: new Map() })).toBeNull();
  });
});
