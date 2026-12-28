/**
 * What an exhausted Wave Gate restart does with the plan it observes
 * (ADR-0089, loom#237): it refuses one it cannot read, and it tells the
 * operator which Tasks an edited one kept it from carrying. Over real files
 * and in process, so the whole file runs alone in seconds; the full lifecycle
 * is driven through the real CLI in reviewer-protocol-wave.integration.test.ts.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The engine resolves its State File once, when it is imported, so this file's
// own is named before any engine import: a State File governing the checkout
// the suite runs in is never read or written.
const { root, statePath } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { canonicalTempDir } = await import("../../../fixtures/canonical-temp-dir");
  const root = canonicalTempDir("loom-restart-not-carried-");
  const statePath = path.join(root, ".claude", "state", "active_task_graph.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "");
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  return { root, statePath };
});
import type { RegisteredWaveGateProgram } from "../../../../src/core/wave-gate-program";
import { resumeWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate";
import { restartWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate-replacement";
import { prepareWaveGateFacadeStart, startWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate-start";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import type { TaskGraph } from "../../../../src/types";
import { stubParentAnnouncement } from "../../../fixtures/facade-parent";
import { committedRepository, ignoredRunsRoot, write } from "../../../fixtures/git-repository";
import { repositoryHolding, unknownProjectOf, whileProjectUnknown } from "../../../fixtures/graph-project";
import { diagnosticLines, implementedTask } from "../../../fixtures/in-process-wave-gate";
import { value } from "../../../fixtures/parse-result";
import { graphFixture } from "../../../fixtures/task-lifecycle";
import { changedPlan, wavePlan } from "../../../fixtures/wave-plan";

const REVIEWED_PLAN = "# Model-free plan\n";
const EDITED_PLAN = "# Another plan\n";
/** The plan as the graph records it, relative to its project, and as every message names it. */
const PLAN_FILE = "plan.md";
const REVIEWED = { "src/x.ts": "export const x = 1;\n", [PLAN_FILE]: REVIEWED_PLAN };
const NEXT = "run.next";
const startingDirectory = process.cwd();
const planPath = join(root, PLAN_FILE);
const runsRoot = join(root, "runs");
/** Holds the reviewed code, and no plan. */
const elsewhere = repositoryHolding({ "src/x.ts": REVIEWED["src/x.ts"] });

/** `run.previous`, its registration, and the State File once every reviewer of T1 failed both attempts. */
let previous: RunDirHandle;
let registration: RegisteredWaveGateProgram;
let exhausted: TaskGraph;

/** End every request issued at `attempt`, the spec check's included, with no capture. */
async function failRequests(attempt: 1 | 2): Promise<void> {
  const issued = value(previous.readIssuedRequests()).filter((request) => request.attempt === attempt);
  if (issued.length === 0) throw new Error(`fixture run must have issued requests at attempt ${attempt}`);
  for (const request of issued) value(await previous.rejectCapture(request, "no-final-payload: the reviewer said nothing"));
}

beforeAll(async () => {
  stubParentAnnouncement("unannounced", undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  ignoredRunsRoot(root);
  committedRepository(root, REVIEWED);
  process.chdir(root);
  writeFileSync(statePath, JSON.stringify({
    ...graphFixture([implementedTask("T1", "src/x.ts")]), plan_file: PLAN_FILE, spec_trace_version: 2,
  }));

  const start = prepareWaveGateFacadeStart({ wave: 1 }, runsRoot, "run.previous");
  if (!start.ok) throw new Error(start.message);
  registration = start.value.registration;
  previous = value(createRunDirectory(runsRoot, "run.previous"));
  await startWaveGateFacade(previous, start.value);
  await failRequests(1);
  await resumeWaveGateFacade(previous, registration);
  await failRequests(2);
  exhausted = new StateManager(statePath).load();
});

beforeEach(async () => {
  process.chdir(root);
  vi.stubEnv("CLAUDE_PROJECT_DIR", undefined);
  for (const [path, contents] of Object.entries(REVIEWED)) write(root, path, contents);
  await new StateManager(statePath).update(() => exhausted);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(join(runsRoot, NEXT), { recursive: true, force: true });
});

afterAll(() => {
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  for (const path of [root, elsewhere]) rmSync(path, { recursive: true, force: true });
});

describe("an exhausted restart", () => {
  it("is refused before it registers or replaces anything when the plan cannot be read", async () => {
    rmSync(planPath);
    const next = value(createRunDirectory(runsRoot, NEXT));
    expect(await restartWaveGateFacade(previous, next, registration)).toMatchObject({
      ok: false, message: expect.stringContaining(`cannot read Wave spec-check document ${PLAN_FILE}`),
    });
    expect(value(next.readProgramRegistration())).toBeNull();
    expect(new StateManager(statePath).load().active_wave_gate).toEqual(exhausted.active_wave_gate);
  });

  it("tells the operator, once it replaced the run, which Tasks the edited plan kept it from carrying", async () => {
    writeFileSync(planPath, EDITED_PLAN);
    const lines = diagnosticLines();
    await restartWaveGateFacade(previous, value(createRunDirectory(runsRoot, NEXT)), registration);
    expect(new StateManager(statePath).load().active_wave_gate?.runId).toBe(NEXT);
    expect(lines()).toContainEqual({ kind: "wave-gate-restart-not-carried", runId: NEXT, notCarried: [{
      taskId: "T1",
      reason: { kind: "plan", change: changedPlan(wavePlan(PLAN_FILE, REVIEWED_PLAN), wavePlan(PLAN_FILE, EDITED_PLAN)), alsoDrifted: [] },
      message: expect.stringContaining(`the plan ${PLAN_FILE} was edited since its review`),
    }] });
  });

  it("does not carry a Task whose file was edited in the project, though the process's repository holds the reviewed bytes (loom#484)", async () => {
    writeFileSync(join(root, "src", "x.ts"), "export const x = 2;\n");
    process.chdir(elsewhere);
    vi.stubEnv("CLAUDE_PROJECT_DIR", elsewhere);
    const lines = diagnosticLines();
    await restartWaveGateFacade(previous, value(createRunDirectory(runsRoot, NEXT)), registration);
    expect(lines()).toContainEqual({ kind: "wave-gate-restart-not-carried", runId: NEXT, notCarried: [
      expect.objectContaining({ taskId: "T1", reason: expect.objectContaining({ kind: "drift" }) }),
    ] });
  });

  it("is refused, naming the cause and replacing nothing, when the graph's project cannot be known (loom#484)", async () => {
    const next = value(createRunDirectory(runsRoot, NEXT));
    expect(await whileProjectUnknown(root, () => restartWaveGateFacade(previous, next, registration))).toMatchObject({
      ok: false, message: expect.stringContaining(`Wave Gate restart refused: ${unknownProjectOf(statePath)}`),
    });
    expect(new StateManager(statePath).load().active_wave_gate).toEqual(exhausted.active_wave_gate);
  });
});
