/** One TaskGraph's project: observed once from its State File, wherever the process runs (loom#484). */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { locateInProject, observeGraphProject, requireGraphProject } from "../../src/orchestration/graph-project";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { withEnvOverlay } from "../fixtures/env-overlay";
import { git } from "../fixtures/git-repository";
import { graphOfUnknownProject, unknownProjectOf } from "../fixtures/graph-project";
import { answered, failedToStart, scriptedGitSpawn } from "../fixtures/scripted-git";

const cleanup: string[] = [];
const originalCwd = process.cwd();
afterEach(() => {
  process.chdir(originalCwd);
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(repository: boolean): string {
  const dir = canonicalTempDir("loom-graph-project-");
  cleanup.push(dir);
  if (repository) git(dir, ["init", "-q"]);
  return dir;
}

function stateIn(dir: string): string {
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  return statePath;
}

describe("observeGraphProject", () => {
  it.each([
    ["the repository that holds the State File", true, "git-repository"],
    ["outside any repository, the directory its State File layout names", false, "state-layout"],
  ])("is %s, though the process and CLAUDE_PROJECT_DIR are in another repository", async (_name, repository, kind) => {
    const root = directory(repository);
    const statePath = stateIn(root);
    const elsewhere = directory(true);
    process.chdir(elsewhere);

    expect(await withEnvOverlay({ CLAUDE_PROJECT_DIR: elsewhere }, () => observeGraphProject(statePath)))
      .toEqual({ ok: true, value: { kind, root, statePath } });
  });

  it("asks Git once, from the State File's own directory", () => {
    const root = directory(false);
    const statePath = stateIn(root);
    const { spawn, calls } = scriptedGitSpawn([answered(`${root}\n`)]);
    expect(observeGraphProject(statePath, spawn)).toMatchObject({ ok: true, value: { kind: "git-repository", root } });
    expect(calls.map(({ run }) => run.cwd)).toEqual([dirname(statePath)]);
  });

  it("is a refusal naming the graph and the cause when Git cannot answer", () => {
    const statePath = stateIn(directory(true));
    expect(observeGraphProject(statePath, scriptedGitSpawn([failedToStart("spawnSync git ENOENT", "ENOENT")]).spawn)).toEqual({
      ok: false,
      error: `the project of the TaskGraph ${statePath} cannot be determined: git rev-parse could not start: spawnSync git ENOENT`,
    });
  });
});

describe("requireGraphProject", () => {
  it("is the observed project, or throws the refusal for a shell whose refusals are thrown", () => {
    const root = directory(true);
    const statePath = stateIn(root);
    expect(requireGraphProject(statePath)).toEqual({ kind: "git-repository", root, statePath });
    const unknown = graphOfUnknownProject({});
    cleanup.push(unknown.dir);
    expect(() => requireGraphProject(unknown.statePath)).toThrow(unknownProjectOf(unknown.statePath));
  });
});

describe("locateInProject", () => {
  it("places a relative path under the project's root and leaves an absolute one as named", () => {
    expect(locateInProject({ root: "/the/project" }, ".claude/plans/plan.md")).toBe("/the/project/.claude/plans/plan.md");
    expect(locateInProject({ root: "/the/project" }, "/elsewhere/plan.md")).toBe("/elsewhere/plan.md");
  });
});
