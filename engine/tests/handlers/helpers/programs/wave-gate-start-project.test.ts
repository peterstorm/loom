/**
 * Whose code a Wave Gate start judges before it claims a run: that of the
 * graph's project, although the process runs in another repository whose copy
 * of every file would pass (loom#484). Over real files and in process.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
// The engine resolves its State File once, when it is imported, so this file's
// own is named before any engine import: a State File governing the checkout
// the suite runs in is never read or written.
const { root, statePath } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { canonicalTempDir } = await import("../../../fixtures/canonical-temp-dir");
  const root = canonicalTempDir("loom-start-project-");
  const statePath = path.join(root, ".claude", "state", "active_task_graph.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "");
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  return { root, statePath };
});
import type { AcceptanceContract } from "../../../../src/core/acceptance-contract";
import { prepareWaveGateFacadeStart } from "../../../../src/handlers/helpers/programs/wave-gate-start";
import { committedRepository, ignoredRunsRoot, write } from "../../../fixtures/git-repository";
import { repositoryHolding, unknownProjectOf, whileProjectUnknown } from "../../../fixtures/graph-project";
import { implementedTask } from "../../../fixtures/in-process-wave-gate";
import { ACCEPTANCE, BREAKING_EARLY, CONFORMING_EARLY, EARLY, revisedContractFiles, underRevisedContract } from "../../../fixtures/revised-contract-wave";
import { graphFixture } from "../../../fixtures/task-lifecycle";
import { X_SURFACE } from "../../../fixtures/wave-gate-project";

const CODE = { ...revisedContractFiles(CONFORMING_EARLY), "src/y.ts": "export const y = 2;\n" };
const FILES = { ...CODE, "plan.md": "# Model-free plan\n" };
const NEXT = "run.next";
const startingDirectory = process.cwd();
const runsRoot = join(root, "runs");
/** Holds all the code as the start would pass it, its acceptance file naming the runtime seam too, and no plan. */
const elsewhere = repositoryHolding({ ...CODE, [X_SURFACE.acceptance]: `${ACCEPTANCE}serveRequest();\n` });

const install = (seams: Pick<AcceptanceContract, "runtimeSeams"> = {}) => write(root, ".claude/state/active_task_graph.json", JSON.stringify({
  ...underRevisedContract({ ...graphFixture([implementedTask("T1", "src/y.ts")]), spec_trace_version: 2 }, seams), plan_file: "plan.md",
}));
const start = () => prepareWaveGateFacadeStart({ wave: 2 }, runsRoot, NEXT);

beforeAll(() => {
  ignoredRunsRoot(root);
  committedRepository(root, FILES);
  process.chdir(elsewhere);
  vi.stubEnv("CLAUDE_PROJECT_DIR", elsewhere);
});

beforeEach(() => {
  for (const [path, contents] of Object.entries(FILES)) write(root, path, contents);
  install();
});

afterAll(() => {
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  for (const path of [root, elsewhere]) rmSync(path, { recursive: true, force: true });
});

it("starts when the project's own code passes, over the plan the project holds and the process's repository does not", () => {
  expect(start()).toMatchObject({ ok: true });
});

it.each([
  ["a lint violation", "wave 2 fails full-tier lint", () => write(root, "src/y.ts", 'console.log("debug");\nexport const y = 2;\n')],
  ["a bypassed runtime seam", "would refuse its completion for runtime seams", () => install({ runtimeSeams: [{ symbol: "serveRequest", source: "host" }] })],
  ["a settled file that breaks a revised contract", "code of completed Waves breaks a contract revised since", () => write(root, EARLY, BREAKING_EARLY)],
] as const)("refuses %s in the project, which the process's repository does not have", (_name, refusal, change) => {
  change();
  expect(start()).toEqual({ ok: false, message: expect.stringContaining(refusal) });
  expect(existsSync(join(runsRoot, NEXT))).toBe(false);
});

it("refuses, naming the cause, when the graph's project cannot be known", async () => {
  expect(await whileProjectUnknown(root, start)).toEqual({
    ok: false, message: expect.stringContaining(`wave 2 cannot start its Wave Gate: ${unknownProjectOf(statePath)}`),
  });
});
