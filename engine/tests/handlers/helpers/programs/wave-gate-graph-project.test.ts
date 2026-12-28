/**
 * Where a Wave Gate, `loom status` and a completed Wave's reopening read the
 * files of a graph: in the graph's project, wherever the process runs
 * (loom#484). One gate is driven through its whole life, over real files and
 * in process, and no step runs in the project itself: `elsewhere` holds
 * another file at each path the gate reads, and `reviewed` holds the bytes
 * the reviewers saw, so a gate that read there would accept a project edited
 * since. Each test goes on from where the one before it left the gate.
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
import reopenCompletedWave from "../../../../src/handlers/helpers/reopen-completed-wave";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import { stubParentAnnouncement } from "../../../fixtures/facade-parent";
import { committedRepository, ignoredRunsRoot, write } from "../../../fixtures/git-repository";
import {
  graphOfUnknownProject, repositoryElsewhere, repositoryHolding, unknownProjectOf, whileProjectUnknown,
} from "../../../fixtures/graph-project";
import { implementedTask } from "../../../fixtures/in-process-wave-gate";
import { value } from "../../../fixtures/parse-result";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";
import { specCheckFooter } from "../../../fixtures/spec-check-footer";
import { graphFixture, taskFixture } from "../../../fixtures/task-lifecycle";
import { specText } from "../../../fixtures/wave-gate-project";
import { issuedWaveReviewerPayload } from "../../../fixtures/wave-reviewer-payload";

const MACHINE = "src/order.machine.ts";
const PLAN = `# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** ${MACHINE}\n`;
const REVIEWED_MACHINE = "export const machine = 1;\n";
/** What the project holds once somebody edits it after its reviews: the same code, another comment. */
const EDITED_MACHINE = `/** The order machine. */\n${REVIEWED_MACHINE}`;
/** What `elsewhere` holds there: a file full-tier lint refuses. */
const NOISY_MACHINE = `console.log("debug");\n${REVIEWED_MACHINE}`;
const REVIEWED = { [MACHINE]: REVIEWED_MACHINE, "spec.md": specText, "plan.md": PLAN };
const STALE = "accepted Review Packet authority is stale";
const startingDirectory = process.cwd();
const runsRoot = join(root, "runs");
const elsewhere = repositoryElsewhere("plan.md");
const reviewed = repositoryHolding(REVIEWED);
let run: RunDirHandle;
let registration: RegisteredWaveGateProgram;

/** The process moves to `directory`, and its host names that as the project too. */
function runIn(directory: string): void {
  process.chdir(directory);
  vi.stubEnv("CLAUDE_PROJECT_DIR", directory);
}

/** Run `body` while the project holds edited, unreviewed bytes and the process runs where the reviewed ones are. */
async function overUnreviewedEdit<T>(body: () => Promise<T>): Promise<T> {
  write(root, MACHINE, EDITED_MACHINE);
  runIn(reviewed);
  try {
    return await body();
  } finally {
    write(root, MACHINE, REVIEWED_MACHINE);
  }
}

/** Capture a clean answer to each issued request `asked` selects. */
async function answer(asked: (request: AgentRequestAuthority) => boolean): Promise<void> {
  for (const request of value(run.readIssuedRequests()).filter(asked)) {
    const payload = request.role === "spec-check-invoker"
      ? specCheckFooter()
      : issuedWaveReviewerPayload(value(run.readContext(request.contextDigest)), { prior_findings: [], findings: [] });
    value(await captureReviewedTranscript(run, request, [...Buffer.from(payload)]));
  }
}

function prepared(runId: string) {
  const start = prepareWaveGateFacadeStart({ wave: 1 }, runsRoot, runId);
  if (!start.ok) throw new Error(start.message);
  return start.value;
}

beforeAll(async () => {
  stubParentAnnouncement("unannounced", undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  ignoredRunsRoot(root);
  committedRepository(root, REVIEWED);
  write(elsewhere, MACHINE, NOISY_MACHINE);
  runIn(elsewhere);
  writeFileSync(statePath, JSON.stringify({
    ...graphFixture([
      { ...implementedTask("T1", MACHINE), spec_anchors: ["FR-001", "AS-001"] },
      taskFixture({ id: "T2", description: "later", agent: "code-implementer-agent", wave: 2, status: "pending", depends_on: [], spec_anchors: [], spec_contributions: [] }),
    ]),
    plan_file: "plan.md", spec_file: "spec.md", spec_trace_version: 2,
  }));
  const start = prepared("run.project");
  registration = start.registration;
  run = value(createRunDirectory(runsRoot, "run.project"));
  await startWaveGateFacade(run, start);
  // Paused between its reviews and its spec-check: the reviews are accepted, so status re-proves their bytes.
  await answer(({ role }) => role !== "spec-check-invoker");
  await resumeWaveGateFacade(run, registration);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  for (const path of [root, elsewhere, reviewed]) rmSync(path, { recursive: true, force: true });
});

it("status reads them there from another repository with a plan of the same name, and names the cause when it cannot know the project", async () => {
  // Its plan binds the same machine file, which it does not have.
  write(elsewhere, "plan.md", PLAN);
  rmSync(join(elsewhere, MACHINE));
  runIn(elsewhere);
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

it("status reports the project's unreviewed edit though the process's repository holds the reviewed bytes", async () => {
  expect(await overUnreviewedEdit(() => currentOrchestrationStatus(["--json"], statePath))).toContain(STALE);
});

it("the gate refuses to complete over the project's unreviewed edit though the process's repository holds the reviewed bytes", async () => {
  await answer(({ role }) => role === "spec-check-invoker");

  const refused = await overUnreviewedEdit(() => resumeWaveGateFacade(run, registration));

  expect(refused).toMatchObject({ ok: true, action: { kind: "blocked", diagnostic: { message: expect.stringContaining(STALE) } } });
  expect(new StateManager(statePath).load().active_wave_gate?.runId).toBe(run.runId);
});

it("the gate refuses, naming the cause, when the graph's project cannot be known", async () => {
  expect(await whileProjectUnknown(root, () => resumeWaveGateFacade(run, registration))).toMatchObject({
    ok: true, action: { kind: "blocked", diagnostic: { message: expect.stringContaining(unknownProjectOf(statePath)) } },
  });
});

it("the gate completes the Wave over the project's reviewed files from a repository where each would be refused", async () => {
  write(elsewhere, "plan.md", "# Another plan\n\n## Lifecycles\n\n### LC-1: Order\n\nNo machine file.\n");
  write(elsewhere, MACHINE, NOISY_MACHINE);
  runIn(elsewhere);

  const done = await resumeWaveGateFacade(run, registration);

  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, action: { kind: "done" } });
});

it("a completed Wave is reopened for the project's drift alone, and its next start reviews that drift", async () => {
  const reopen = () => reopenCompletedWave(JSON.stringify({
    runId: run.runId, wave: 1, authorityDigest: registration.authorityDigest, taskIds: ["T1"],
  }), ["--runs-root", runsRoot]);
  // The project still holds the reviewed bytes; only `elsewhere` differs.
  expect(await reopen()).toEqual({ kind: "error", message: expect.stringContaining("reopening proof requires at least one completed-Wave Task ID") });
  expect(new StateManager(statePath).load().current_wave).toBe(2);

  await overUnreviewedEdit(async () => {
    expect(await reopen()).toMatchObject({ kind: "passthrough" });
    await new StateManager(statePath).update((graph) => ({ ...graph, tasks: graph.tasks.map((task) => task.id !== "T1" ? task : {
      ...implementedTask("T1", MACHINE), spec_anchors: task.spec_anchors, review_generation: task.review_generation,
      ...(task.review_basis === undefined ? {} : { review_basis: task.review_basis }),
    }) }));
    // The process's repository holds the reviewed bytes, so read there the change would not be a comment's.
    expect(prepared("run.next").rosters).toMatchObject([
      { taskId: "T1", kind: "narrowed", review: { roster: ["comment-analyzer"], change: ["comment"] } },
    ]);
  });
});
