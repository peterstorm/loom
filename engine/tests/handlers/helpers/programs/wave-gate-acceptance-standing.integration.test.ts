/** What a completed Wave Gate tells the operator about its contracts' acceptance tests (loom#278), through the real CLI. */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { specCheckFooter } from "../../../fixtures/spec-check-footer";
import { capture, contractWave, disposeWaveProjects, payload, project, resume, start, X_CONTRACT_FILES } from "../../../fixtures/wave-gate-project";

afterEach(disposeWaveProjects);

it("leaves no fixture project on disk once they are disposed of", () => {
  const { root } = project();
  expect(existsSync(root)).toBe(true);
  disposeWaveProjects();
  expect(existsSync(root)).toBe(false);
});

describe("a completed Wave Gate", () => {
  it("tells the operator how the contract's acceptance tests stand when the Wave completes, on a replay, and after a crash before the checkpoint (loom#278)", async () => {
    const p = project([], X_CONTRACT_FILES);
    await contractWave(p);
    const { handle, action } = await start(p);
    // Only a reviewer that was issued a Task has a Task payload.
    expect(() => payload(handle, action.requests![0]!.authority)).toThrow("expected issued Task context");
    await capture(handle, action.requests![0]!.authority, specCheckFooter());
    for (const { authority } of action.requests!.slice(1)) await capture(handle, authority, payload(handle, authority));
    const done = await resume(p, handle);
    expect(done, JSON.stringify(done)).toMatchObject({ kind: "done", acceptanceStanding: ["CT-1: 0 of 1 acceptance tests pass at Wave 1"] });
    expect(await resume(p, handle)).toEqual(done);
    // A crash between the commit and the terminal checkpoint: the history entry alone answers.
    rmSync(join(handle.runDirectory, "checkpoint.json"));
    expect(await resume(p, handle)).toEqual(done);
  }, 60_000);
});
