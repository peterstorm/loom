import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isEngineOwnedRuntimePath } from "../../../src/core/engine-runtime-paths";
import { authoritativeStateRepositoryPath } from "../../../src/handlers/helpers/task-local-completion";
import { canonicalTempDir, fakeResolvedBase } from "../../fixtures/canonical-temp-dir";
import { committedRepository, git, write } from "../../fixtures/git-repository";

describe("exact Task-local runtime ownership", () => {
  it("projects only an in-repository authoritative State File", () => {
    expect(authoritativeStateRepositoryPath(
      fakeResolvedBase("/project"),
      "/project/.custom/state/active_task_graph.json",
    )).toBe(".custom/state/active_task_graph.json");
    expect(authoritativeStateRepositoryPath(fakeResolvedBase("/project"), "/other/state.json")).toBeNull();
    // The root itself and what is above it are not in it; a name that only begins with dots is.
    for (const outside of ["/project", "/", "/projects/state.json"]) expect(authoritativeStateRepositoryPath(fakeResolvedBase("/project"), outside)).toBeNull();
    expect(authoritativeStateRepositoryPath(fakeResolvedBase("/project"), "/project/..state.json")).toBe("..state.json");
  });

  it("names one outside the judged worktree by its place in the main tree, and none of another repository's", () => {
    const [root, other] = [canonicalTempDir("loom-state-place-"), canonicalTempDir("loom-state-other-")];
    const worktree = `${root}/.claude/worktrees/agent-1`;
    try {
      for (const repository of [root, other]) {
        committedRepository(repository, { "a.ts": "a\n" });
        write(repository, ".custom/state/active_task_graph.json", "{}");
      }
      git(root, ["worktree", "add", "--quiet", "--detach", worktree]);
      const named = (repository: string) => authoritativeStateRepositoryPath(fakeResolvedBase(worktree), `${repository}/.custom/state/active_task_graph.json`);
      expect(named(root)).toBe(".custom/state/active_task_graph.json");
      expect(named(other)).toBeNull();
      // Inside Git's own directory it is in no tree, but it shares the repository: that is never read as "elsewhere".
      expect(() => authoritativeStateRepositoryPath(fakeResolvedBase(worktree), `${root}/.git/state.json`)).toThrow(/repository root is unavailable: ./);
    } finally {
      for (const repository of [root, other]) rmSync(repository, { recursive: true, force: true });
    }
  });

  it("claims the authoritative State File but no other runtime artifact", () => {
    const statePath = ".custom/state/active_task_graph.json";
    expect(isEngineOwnedRuntimePath(statePath, statePath)).toBe(true);
    expect(isEngineOwnedRuntimePath(".claude/state/other.json", statePath)).toBe(false);
    expect(isEngineOwnedRuntimePath(
      ".claude/reviews/wave-gate-runs/run.x/authority.json",
      statePath,
    )).toBe(false);
    expect(isEngineOwnedRuntimePath(
      ".claude/specs/feature/panel-runs/run.abc/interview.md",
      statePath,
    )).toBe(false);
  });
});
