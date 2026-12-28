/**
 * Where a Wave Gate and `loom status` look for the plan and the Lifecycle
 * Machines a graph records relative to its project: in that project, wherever
 * the process runs (loom#484). Over real files and in process.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
// The engine resolves its State File once, when it is imported, so this file's
// own is named before any engine import: a State File governing the checkout
// the suite runs in is never read or written.
const { root, statePath } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { canonicalTempDir } = await import("../../../fixtures/canonical-temp-dir");
  const root = canonicalTempDir("loom-wave-graph-project-");
  const statePath = path.join(root, ".claude", "state", "active_task_graph.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "");
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  return { root, statePath };
});
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import type { RegisteredWaveGateProgram } from "../../../../src/core/wave-gate-program";
import { currentOrchestrationStatus } from "../../../../src/handlers/helpers/orchestration";
import { resumeWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate";
import { prepareWaveGateFacadeStart, startWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate-start";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { stubParentAnnouncement } from "../../../fixtures/facade-parent";
import { committedRepository, ignoredRunsRoot } from "../../../fixtures/git-repository";
import { graphOfUnknownProject, repositoryElsewhere, unknownProjectOf } from "../../../fixtures/graph-project";
import { implementedTask } from "../../../fixtures/in-process-wave-gate";
import { value } from "../../../fixtures/parse-result";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";
import { specCheckFooter } from "../../../fixtures/spec-check-footer";
import { graphFixture } from "../../../fixtures/task-lifecycle";
import { specText } from "../../../fixtures/wave-gate-project";
import { issuedWaveReviewerPayload } from "../../../fixtures/wave-reviewer-payload";

const MACHINE = "src/order.machine.ts";
const PLAN = `# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** ${MACHINE}\n`;
const startingDirectory = process.cwd();
const runsRoot = join(root, "runs");
const elsewhere = repositoryElsewhere("plan.md");
let run: RunDirHandle;
let registration: RegisteredWaveGateProgram;

/** Capture a clean answer to each issued request `asked` selects. */
async function answer(asked: (request: AgentRequestAuthority) => boolean): Promise<void> {
  for (const request of value(run.readIssuedRequests()).filter(asked)) {
    const payload = request.role === "spec-check-invoker"
      ? specCheckFooter()
      : issuedWaveReviewerPayload(value(run.readContext(request.contextDigest)), { prior_findings: [], findings: [] });
    value(await captureReviewedTranscript(run, request, [...Buffer.from(payload)]));
  }
}

beforeAll(async () => {
  stubParentAnnouncement("unannounced", undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  ignoredRunsRoot(root);
  committedRepository(root, {
    [MACHINE]: "export const machine = 1;\n",
    "spec.md": specText,
    "plan.md": PLAN,
  });
  process.chdir(root);
  writeFileSync(statePath, JSON.stringify({
    ...graphFixture([{ ...implementedTask("T1", MACHINE), spec_anchors: ["FR-001", "AS-001"] }]),
    plan_file: "plan.md", spec_file: "spec.md", spec_trace_version: 2,
  }));
  const start = prepareWaveGateFacadeStart({ wave: 1 }, runsRoot, "run.project");
  if (!start.ok) throw new Error(start.message);
  registration = start.value.registration;
  run = value(createRunDirectory(runsRoot, "run.project"));
  await startWaveGateFacade(run, start.value);
  // Paused between its reviews and its spec-check: the reviews are accepted, so status re-proves their bytes.
  await answer(({ role }) => role !== "spec-check-invoker");
  await resumeWaveGateFacade(run, registration);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  for (const path of [root, elsewhere]) rmSync(path, { recursive: true, force: true });
});

it("status reads them there from another repository with a plan of the same name, and names the cause when it cannot know the project", async () => {
  // Its plan binds the same machine file, which it does not have.
  writeFileSync(join(elsewhere, "plan.md"), PLAN);
  process.chdir(elsewhere);
  const known = await currentOrchestrationStatus(["--json"], statePath);
  // Only what the Wave still owes: a machine file or reviewed byte looked for elsewhere would be another failure.
  expect(JSON.parse(known)).toMatchObject({ facts: { waveGateCompletionEligibility: { value: { failedPrerequisites: [
    expect.stringContaining("Spec alignment evidence is missing"),
  ] } } } });

  const unknown = graphOfUnknownProject(JSON.parse(readFileSync(statePath, "utf8")));
  try {
    const cause = unknownProjectOf(unknown.statePath);
    const status = await currentOrchestrationStatus(["--json"], unknown.statePath);
    expect(status).toContain(`workspace integrity could not be proven (fail-closed): ${cause}`);
    expect(status).toContain(`plan file 'plan.md' is unreadable — cannot verify lifecycle machine artifacts (fail-closed): ${cause}`);
  } finally {
    rmSync(unknown.dir, { recursive: true, force: true });
  }
});

it("the gate completes the Wave from a directory below the project's root", async () => {
  await answer(({ role }) => role === "spec-check-invoker");
  process.chdir(join(root, "src"));

  const done = await resumeWaveGateFacade(run, registration);

  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, action: { kind: "done" } });
});
