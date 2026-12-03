import { describe, expect, it } from "vitest";
import { isEngineOwnedRuntimePath } from "../../../src/core/engine-runtime-paths";
import { authoritativeStateRepositoryPath } from "../../../src/handlers/helpers/task-local-completion";
import { fakeResolvedBase } from "../../fixtures/canonical-temp-dir";

describe("exact Task-local runtime ownership", () => {
  it("projects only an in-repository authoritative State File", () => {
    expect(authoritativeStateRepositoryPath(
      fakeResolvedBase("/project"),
      "/project/.custom/state/active_task_graph.json",
    )).toBe(".custom/state/active_task_graph.json");
    expect(authoritativeStateRepositoryPath(fakeResolvedBase("/project"), "/other/state.json")).toBeNull();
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
