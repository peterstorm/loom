/**
 * `observeResolvedTaskGraphProjectBoundary` (ADR-0116): a TaskGraph's project
 * boundary with its root resolved once, on one string error channel, for the
 * shells that compare repository paths with it. Git is the injected
 * `GitSpawn` port, scripted with the shared fixture, so each arm is reached
 * without a real repository.
 */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeResolvedTaskGraphProjectBoundary } from "../src/config";
import { canonicalTempDir } from "./fixtures/canonical-temp-dir";
import { answered, exited, scriptedGitSpawn } from "./fixtures/scripted-git";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateDirectory(): Readonly<{ dir: string; statePath: string }> {
  const dir = canonicalTempDir("loom-resolved-boundary-");
  dirs.push(dir);
  const statePath = join(dir, "active_task_graph.json");
  writeFileSync(statePath, JSON.stringify({ current_phase: "execute" }));
  return { dir, statePath };
}

describe("observeResolvedTaskGraphProjectBoundary", () => {
  it("answers the Git boundary with its root resolved", () => {
    const { dir, statePath } = stateDirectory();
    expect(observeResolvedTaskGraphProjectBoundary(statePath, scriptedGitSpawn([answered(`${dir}\n`)]).spawn))
      .toEqual({ ok: true, value: { kind: "git-repository", root: dir } });
  });

  it("renders a Git observation that throws into its error, never throwing itself", () => {
    const { dir, statePath } = stateDirectory();
    const observed = observeResolvedTaskGraphProjectBoundary(
      statePath,
      scriptedGitSpawn([exited(0, ""), exited(0, ""), exited(0, "")]).spawn,
    );
    expect(observed).toMatchObject({
      ok: false,
      error: expect.stringContaining(`git rev-parse returned an empty repository root for ${dir}`),
    });
  });

  it("names the project root when Git answers one that cannot be resolved", () => {
    const { dir } = stateDirectory();
    const gone = join(dir, "gone");
    const observed = observeResolvedTaskGraphProjectBoundary(
      join(gone, "active_task_graph.json"),
      scriptedGitSpawn([answered(`${gone}\n`)]).spawn,
    );
    expect(observed).toMatchObject({
      ok: false,
      error: expect.stringMatching(new RegExp(`^the TaskGraph's project root ${gone} cannot be resolved: ENOENT`)),
    });
  });
});
