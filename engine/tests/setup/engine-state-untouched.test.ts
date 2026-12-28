/**
 * Pins the guard against state written under the real engine directory
 * (`engine-state-untouched.ts`), over a directory of this file's own: writing
 * the real one would fail the files running beside this one.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import config from "../../vitest.config";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { ENGINE_STATE_DIRECTORIES, stateWriteCheck } from "../fixtures/state-write-guard";

describe("the guard against state written under the engine directory", () => {
  let root: string;
  let state: string;
  beforeEach(() => {
    root = canonicalTempDir("loom-state-write-guard-");
    state = join(root, ".claude", "state");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const graph = () => join(state, "active_task_graph.json");
  /** The file system's clock is coarse: two writes in one of its ticks get the same time. */
  const nextTick = () => sleep(20);

  it("is registered for every test file, and watches where a process in engine/ finds its graph", () => {
    expect(config).toMatchObject({ test: { setupFiles: expect.arrayContaining(["./tests/setup/engine-state-untouched.ts"]) } });
    expect(ENGINE_STATE_DIRECTORIES).toEqual([resolve(".claude/state"), resolve(".pi/state")]);
  });

  it("says nothing while the directory is absent, or present and left alone", () => {
    expect(stateWriteCheck([state])).not.toThrow();
    mkdirSync(state, { recursive: true });
    writeFileSync(graph(), "{}");
    expect(stateWriteCheck([state])).not.toThrow();
  });

  it("notices a graph that was written and removed again, once", async () => {
    mkdirSync(state, { recursive: true });
    const check = stateWriteCheck([join(root, "other"), state]);
    await nextTick();
    writeFileSync(graph(), "{}");
    rmSync(graph());
    expect(check).toThrow(`A test wrote state under ${state}: this one`);
    expect(check).not.toThrow();
  });

  it("notices a directory made, and a graph rewritten in place", async () => {
    const check = stateWriteCheck([state]);
    mkdirSync(state, { recursive: true });
    expect(check).toThrow(state);
    writeFileSync(graph(), "{}");
    expect(check).toThrow(state);
    const later = stateWriteCheck([state]);
    await nextTick();
    writeFileSync(graph(), "{ }");
    expect(later).toThrow(state);
  });
});
