/** Which files `helper lint-wave-gate` lints: those of the graph's project, wherever the process runs (loom#484). In process. */
import { rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
// The engine resolves its State File once, when it is imported, so this file's
// own is named before any engine import.
const { root, statePath } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { canonicalTempDir } = await import("../../fixtures/canonical-temp-dir");
  const root = canonicalTempDir("loom-lint-project-");
  const statePath = path.join(root, ".claude", "state", "active_task_graph.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "");
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  return { root, statePath };
});
import lintWaveGate from "../../../src/handlers/helpers/lint-wave-gate";
import { committedRepository } from "../../fixtures/git-repository";
import { repositoryHolding, unknownProjectOf, whileProjectUnknown } from "../../fixtures/graph-project";
import { implementedTask } from "../../fixtures/in-process-wave-gate";
import { graphFixture } from "../../fixtures/task-lifecycle";

const startingDirectory = process.cwd();
const elsewhere = repositoryHolding({ "src/x.ts": "export const x = 1;\n" });

beforeAll(() => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  committedRepository(root, { "src/x.ts": 'console.log("debug");\nexport const x = 1;\n' });
  writeFileSync(statePath, JSON.stringify({ ...graphFixture([implementedTask("T1", "src/x.ts")]), spec_trace_version: 2 }));
  process.chdir(elsewhere);
  vi.stubEnv("CLAUDE_PROJECT_DIR", elsewhere);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  for (const path of [root, elsewhere]) rmSync(path, { recursive: true, force: true });
});

it("refuses the project's violation although the process's repository holds a clean file of the same name", async () => {
  expect(await lintWaveGate("", [])).toEqual({ kind: "block", message: expect.stringContaining("no-console-log") });
});

it("is the engine-error block, naming the cause, when the graph's project cannot be known", async () => {
  expect(await whileProjectUnknown(root, () => lintWaveGate("", []))).toEqual({
    kind: "block", message: expect.stringContaining(`🚫 WAVE-GATE LINT ENGINE ERROR: ${unknownProjectOf(statePath)}`),
  });
});
