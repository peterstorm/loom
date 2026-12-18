import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyTestEnv } from "../fixtures/agy-test-env";
import { initAgyGitWorkspace } from "../fixtures/agy-git-workspace";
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
    mkdirSync(join(repo, ".agents"), { recursive: true });
    writeFileSync(join(repo, ".agents", "hooks.json"), "{}");

    let workerRoot = "";
    const seen = await withAgyWorkerWorkspace(repo, async (workerCwd) => {
      workerRoot = workerCwd;
      expect(workerCwd).not.toBe(repo);
      expect(readFileSync(join(workerCwd, "seed.txt"), "utf8")).toBe("dirty\n");
      expect(readFileSync(join(workerCwd, "untracked.txt"), "utf8")).toBe("untracked\n");
      expect(existsSync(join(workerCwd, ".agents", "hooks.json"))).toBe(false);
      return workerCwd;
    });

    expect(seen).toBe(workerRoot);
    expect(existsSync(workerRoot)).toBe(false);
    expect(readFileSync(join(repo, "seed.txt"), "utf8")).toBe("dirty\n");
    expect(existsSync(join(repo, ".agents", "hooks.json"))).toBe(true);
  }, 30_000);

  it("maps a workspace subdirectory to the same relative worktree cwd even when it is empty", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const sub = join(repo, "nested", "pkg");
    mkdirSync(sub, { recursive: true });

    await withAgyWorkerWorkspace(sub, async (workerCwd) => {
      expect(workerCwd.endsWith(join("nested", "pkg"))).toBe(true);
      expect(existsSync(workerCwd)).toBe(true);
      expect(readFileSync(join(workerCwd, "..", "..", "seed.txt"), "utf8")).toBe("seed\n");
    });
  }, 30_000);

  it("strips hook entries at a nested worker cwd as well as the worktree root", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    const sub = join(repo, "nested", "pkg");
    mkdirSync(join(sub, ".agents"), { recursive: true });
    writeFileSync(join(sub, ".agents", "hooks.json"), "{}");
    mkdirSync(join(repo, ".agents"), { recursive: true });
    writeFileSync(join(repo, ".agents", "hooks.json"), "{}");

    await withAgyWorkerWorkspace(sub, async (workerCwd) => {
      expect(existsSync(join(workerCwd, ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(workerCwd, "..", "..", ".agents", "hooks.json"))).toBe(false);
      expect(existsSync(join(sub, ".agents", "hooks.json"))).toBe(true);
    });
  }, 30_000);

  it("refuses a workspace that is not a Git repository", async () => {
    const dir = tempDir();
    await expect(withAgyWorkerWorkspace(dir, async () => "unused"))
      .rejects.toThrow(/Cannot isolate agy worker workspace/);
  });

  it("cleans up and rethrows when the worker use throws", async () => {
    const repo = tempDir();
    initAgyGitWorkspace(repo);
    let workerRoot = "";
    await expect(withAgyWorkerWorkspace(repo, async (workerCwd) => {
      workerRoot = workerCwd;
      throw new Error("worker exploded");
    })).rejects.toThrow("worker exploded");
    expect(existsSync(workerRoot)).toBe(false);
  }, 30_000);
});
