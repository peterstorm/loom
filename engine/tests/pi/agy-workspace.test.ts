import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { initAgyGitWorkspace } from "../fixtures/agy-git-workspace";
import { gitResult } from "../fixtures/git-repository";
import { withAgyWorkerWorkspace } from "../../../pi/agy-workspace";

const env = createAgyTestEnv();
const tempDir = (): string => env.tempDir();

afterEach(() => env.cleanup());

describe("withAgyWorkerWorkspace", () => {
  it("runs in a detached copy carrying dirty bytes, with hooks stripped, and cleans up", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    writeFileSync(join(repo, "seed.txt"), "dirty\n");
    writeFileSync(join(repo, "untracked.txt"), "untracked\n");
    mkdirSync(join(repo, ".agents", "rules"), { recursive: true });
    mkdirSync(join(repo, ".agents", "skills", "keep"), { recursive: true });
    mkdirSync(join(repo, ".agents", "agents"), { recursive: true });
    mkdirSync(join(repo, ".agents", "plugins", "probe"), { recursive: true });
    mkdirSync(join(repo, ".gemini"), { recursive: true });
    writeFileSync(join(repo, ".agents", "hooks.json"), "{}");
    writeFileSync(join(repo, ".agents", "rules", "injected.md"), "rule");
    writeFileSync(join(repo, ".agents", "skills", "keep", "SKILL.md"), "skill");
    writeFileSync(join(repo, ".agents", "agents", "injected.md"), "agent");
    writeFileSync(join(repo, ".agents", "keep.txt"), "keep");
    writeFileSync(join(repo, "AGENTS.md"), "prompt");
    writeFileSync(join(repo, "GEMINI.md"), "prompt");
    writeFileSync(join(repo, ".gemini", "config.json"), "{}");

    let workerRoot = "";
    const { value: seen, leftover } = await withAgyWorkerWorkspace(repo, async ({ workerCwd }) => {
      workerRoot = workerCwd;
      expect(workerCwd).not.toBe(repo);
      expect(readFileSync(join(workerCwd, "seed.txt"), "utf8")).toBe("dirty\n");
      expect(readFileSync(join(workerCwd, "untracked.txt"), "utf8")).toBe("untracked\n");
      expect(existsSync(join(workerCwd, ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(workerCwd, ".agents", "rules"))).toBe(false);
      expect(existsSync(join(workerCwd, ".agents", "skills"))).toBe(false);
      expect(existsSync(join(workerCwd, ".agents", "agents"))).toBe(false);
      expect(existsSync(join(workerCwd, ".agents", "plugins"))).toBe(false);
      expect(existsSync(join(workerCwd, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(workerCwd, "GEMINI.md"))).toBe(false);
      expect(existsSync(join(workerCwd, ".gemini", "config.json"))).toBe(false);
      expect(existsSync(join(workerCwd, ".agents", "keep.txt"))).toBe(true);
      return workerCwd;
    });

    expect(seen).toBe(workerRoot);
    expect(leftover).toBeNull();
    expect(existsSync(workerRoot)).toBe(false);
    expect(readFileSync(join(repo, "seed.txt"), "utf8")).toBe("dirty\n");
    expect(existsSync(join(repo, ".agents", "hooks.json"))).toBe(true);
    expect(existsSync(join(repo, ".agents", "skills", "keep", "SKILL.md"))).toBe(true);
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(true);
  }, 30_000);

  it("takes its copy away also when the process ends during the work", () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const parent = join(tempDir(), "parent.ts");
    writeFileSync(parent, `import { withAgyWorkerWorkspace } from ${JSON.stringify(fileURLToPath(new URL("../../../pi/agy-workspace.ts", import.meta.url)))};
      await withAgyWorkerWorkspace(${JSON.stringify(repo)}, async ({ worktreeRoot }) => { console.log(worktreeRoot); process.exit(3); });`);
    const ended = spawnSync("bun", [parent], { encoding: "utf8", timeout: 20_000 });
    expect(ended).toMatchObject({ status: 3, stderr: "" });
    expect(ended.stdout.trim()).toContain("loom-isolated-worktree-");
    expect(existsSync(ended.stdout.trim())).toBe(false);
    expect(gitResult(repo, ["worktree", "list", "--porcelain"]).stdout.match(/^worktree /gm)).toHaveLength(1);
  }, 30_000);

  it("maps a workspace subdirectory to the same relative worktree cwd even when it is empty", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const sub = join(repo, "nested", "pkg");
    mkdirSync(sub, { recursive: true });

    await withAgyWorkerWorkspace(sub, async ({ workerCwd }) => {
      expect(workerCwd.endsWith(join("nested", "pkg"))).toBe(true);
      expect(existsSync(workerCwd)).toBe(true);
      expect(readFileSync(join(workerCwd, "..", "..", "seed.txt"), "utf8")).toBe("seed\n");
    });
  }, 30_000);

  it("strips customization entries at a nested worker cwd as well as the worktree root", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const sub = join(repo, "nested", "pkg");
    mkdirSync(join(sub, ".agents"), { recursive: true });
    writeFileSync(join(sub, ".agents", "hooks.json"), "{}");
    writeFileSync(join(sub, "AGENTS.md"), "nested prompt");
    mkdirSync(join(repo, ".agents", "skills", "evil"), { recursive: true });
    writeFileSync(join(repo, ".agents", "hooks.json"), "{}");
    writeFileSync(join(repo, ".agents", "skills", "evil", "SKILL.md"), "skill");

    await withAgyWorkerWorkspace(sub, async ({ workerCwd, stripped }) => {
      expect([...stripped].sort()).toEqual([".agents/hooks.json", ".agents/skills", "nested/pkg/.agents/hooks.json", "nested/pkg/AGENTS.md"]);
      expect(existsSync(join(workerCwd, ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(workerCwd, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(workerCwd, "..", "..", ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(workerCwd, "..", "..", ".agents", "skills"))).toBe(false);
      expect(existsSync(join(sub, ".agents", "hooks.json"))).toBe(true);
      expect(existsSync(join(sub, "AGENTS.md"))).toBe(true);
    });
  }, 30_000);

  it("refuses a workspace that is not a Git repository", async () => {
    const dir = tempDir();
    await expect(withAgyWorkerWorkspace(dir, async () => "unused"))
      .rejects.toThrow(/Cannot isolate agy worker workspace/);
  });

  const notRoot = it.skipIf(process.getuid?.() === 0 || process.platform === "win32");

  notRoot("removes a copy that holds folders nobody may write to", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const { value: copy, leftover } = await withAgyWorkerWorkspace(repo, async ({ worktreeRoot }) => {
      mkdirSync(join(worktreeRoot, "locked", "deep"), { recursive: true });
      writeFileSync(join(worktreeRoot, "locked", "deep", "a"), "x");
      for (const folder of ["locked/deep", "locked"]) chmodSync(join(worktreeRoot, folder), 0o500);
      return worktreeRoot;
    });
    expect(leftover).toBeNull();
    expect(existsSync(copy)).toBe(false);
  }, 30_000);

  notRoot("keeps what the worker gave when its copy cannot be removed, and says so", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const temporary = tempDir();
    env.setEnv("TMPDIR", temporary);
    try {
      const { value, leftover } = await withAgyWorkerWorkspace(repo, async ({ worktreeRoot }) => {
        expect(dirname(worktreeRoot)).toBe(temporary);
        chmodSync(temporary, 0o500);
        return "answer";
      });
      expect(value).toBe("answer");
      expect(leftover).toContain("could not be removed");
    } finally {
      chmodSync(temporary, 0o700);
    }
  }, 30_000);

  it("cleans up and rethrows when the worker use throws", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    let workerRoot = "";
    await expect(withAgyWorkerWorkspace(repo, async ({ workerCwd }) => {
      workerRoot = workerCwd;
      throw new Error("worker exploded");
    })).rejects.toThrow("worker exploded");
    expect(existsSync(workerRoot)).toBe(false);
  }, 30_000);
});
