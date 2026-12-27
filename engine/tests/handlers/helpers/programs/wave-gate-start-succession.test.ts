/**
 * What a fresh Wave Gate start carries from the retired run it succeeds
 * (ADR-0091), and what it tells the operator it did not, over real files and
 * in process, so the whole file runs alone in seconds. The full lifecycle
 * behind such a predecessor is driven through the real CLI in
 * reviewer-protocol-wave.integration.test.ts.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// The engine resolves its State File once, when it is imported, so this file's
// own is named before any engine import: a State File governing the checkout
// the suite runs in is never read or written.
const { root, statePath } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { canonicalTempDir } = await import("../../../fixtures/canonical-temp-dir");
  const root = canonicalTempDir("loom-start-succession-");
  const statePath = path.join(root, ".claude", "state", "active_task_graph.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "");
  vi.stubEnv("LOOM_STATE_PATH", statePath);
  return { root, statePath };
});
import { BASE_WAVE_REVIEW_AGENTS } from "../../../../src/core/agent-catalog-projections";
import type { CurrentAcceptedReviewAuthority } from "../../../../src/core/findings-shape";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../../../src/core/orchestration-contract";
import { acceptedSubjectDigest } from "../../../../src/core/review-subject";
import { REVIEWER_PROTOCOL_V6 } from "../../../../src/core/reviewer-contract";
import { derivedWaveTaskReview, waveTaskSubjectDigest } from "../../../../src/core/wave-review-authority";
import type { TaskNotCarried } from "../../../../src/core/wave-review-carry";
import { reportNotCarried } from "../../../../src/handlers/helpers/programs/wave-gate-outcome";
import { prepareWaveGateFacadeStart, startWaveGateFacade } from "../../../../src/handlers/helpers/programs/wave-gate-start";
import { observeReviewedWorkspace } from "../../../../src/handlers/helpers/reviewed-workspace";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import { parseNewTestEvidence, type RetiredWaveReviewRun, type Task, type TaskGraph } from "../../../../src/types";
import { stubParentAnnouncement } from "../../../fixtures/facade-parent";
import { committedRepository,ignoredRunsRoot } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { graphFixture, taskFixture } from "../../../fixtures/task-lifecycle";
import { wavePlan } from "../../../fixtures/wave-plan";

const REVIEWED_PLAN = "# Model-free plan\n";
const EDITED_PLAN = "# Another plan\n";
const REVIEWED_Y = "export const y = 2;\n";
const PREVIOUS: RetiredWaveReviewRun = {
  schemaVersion: 1, kind: "retired-wave-review-run", runId: value(parseOrchestrationRunId("run.previous")), wave: 1,
  authorityDigest: value(parseArtifactDigest("a".repeat(64))), retirement: "abandoned",
};
const PREVIOUS_AUTHORITY = { runId: PREVIOUS.runId, authorityDigest: PREVIOUS.authorityDigest };
const NEXT = "run.next";

const startingDirectory = process.cwd();
const planPath = join(root, "plan.md");
const siblingPath = join(root, "src", "y.ts");
const runsRoot = join(root, "runs");
/** Wave 1 with T1 and T2 accepted by `run.previous`, as each test finds it. */
let accepted: TaskGraph;

const implemented = (id: string, file: string): Task => taskFixture({
  id, description: `${id} work`, agent: "code-implementer-agent", wave: 1, depends_on: [], status: "implemented",
  file_list: [file], files_modified: [file], spec_anchors: [], spec_contributions: [],
  test_result: { verdict: "trusted-pass" }, test_evidence: "fixture checks passed",
  new_test_observation: parseNewTestEvidence(true, "fixture tests present"),
  review_generation: 0, review_status: "pending", findings: [], critical_findings: [], advisory_findings: [],
});

/** The acceptance `run.previous` recorded of `task` over the project's current files and plan. */
function sealedAcceptance(graph: TaskGraph, task: Task): CurrentAcceptedReviewAuthority {
  const [bytes] = observeReviewedWorkspace([task]);
  const review = derivedWaveTaskReview(graph, 2, task);
  if (bytes === undefined || review.kind !== "roster") throw new Error(`fixture Task ${task.id} must be reviewed`);
  return {
    generation: task.review_generation ?? 0, packet_id: "1".repeat(64), head_sha: bytes.headSha, scope: bytes.scope,
    run_id: PREVIOUS.runId, authority_digest: PREVIOUS.authorityDigest, reviewer_protocol: REVIEWER_PROTOCOL_V6,
    subject_digest: acceptedSubjectDigest(waveTaskSubjectDigest(graph, task, review, REVIEWER_PROTOCOL_V6, bytes), task),
    sealed_plan: wavePlan(planPath, REVIEWED_PLAN),
  };
}

const install = (graph: TaskGraph) => new StateManager(statePath).update(() => graph);

function prepared(options?: Readonly<{ freshReview: boolean }>) {
  const start = prepareWaveGateFacadeStart({ wave: 1 }, runsRoot, NEXT, options);
  if (!start.ok) throw new Error(start.message);
  return start.value;
}

const planDrift = (taskId: string): TaskNotCarried => ({ taskId, reason: {
  kind: "plan", sealed: wavePlan(planPath, REVIEWED_PLAN), plan: wavePlan(planPath, EDITED_PLAN), alsoDrifted: [],
} });
/** `planDrift` as the operator reads it: the reason as data, and as a sentence. */
const reportedPlanDrift = (taskId: string) =>
  ({ ...planDrift(taskId), message: expect.stringContaining(`the plan ${planPath} was edited since its review`) });

/** Capture the diagnostic output; the returned reader parses its JSON lines. */
function diagnosticLines(): () => readonly unknown[] {
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => write.mock.calls.flatMap(([text]) => String(text).split("\n"))
    .filter((line) => line.startsWith("{")).map((line): unknown => JSON.parse(line));
}

beforeAll(async () => {
  ignoredRunsRoot(root);
  committedRepository(root, { "src/x.ts": "export const x = 1;\n", "src/y.ts": REVIEWED_Y, "plan.md": REVIEWED_PLAN });
  process.chdir(root);
  writeFileSync(statePath, JSON.stringify({
    ...graphFixture([implemented("T1", "src/x.ts"), implemented("T2", "src/y.ts")]), plan_file: planPath, spec_trace_version: 2,
  }));

  const graph = new StateManager(statePath).load();
  accepted = {
    ...graph,
    tasks: graph.tasks.map((task): Task => ({ ...task, review_status: "passed", accepted_review_authority: sealedAcceptance(graph, task) })),
    retired_wave_review_runs: [PREVIOUS],
  };
  const previous = value(createRunDirectory(runsRoot, PREVIOUS.runId));
  value(await previous.registerProgram({
    schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V6, kind: "wave-gate", input: { wave: 1 },
    taskIds: ["T1", "T2"], authorityDigest: PREVIOUS.authorityDigest,
  }));
});

beforeEach(async () => {
  writeFileSync(planPath, REVIEWED_PLAN);
  writeFileSync(siblingPath, REVIEWED_Y);
  await install(accepted);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(join(runsRoot, NEXT), { recursive: true, force: true });
});

afterAll(() => {
  vi.unstubAllEnvs();
  process.chdir(startingDirectory);
  rmSync(root, { recursive: true, force: true });
});

describe("a fresh start after a retired run", () => {
  const carriedTask = (taskId: string) =>
    ({ kind: "accepted-task", taskId, roster: BASE_WAVE_REVIEW_AGENTS, acceptance: PREVIOUS_AUTHORITY });

  it("carries every unchanged Task from the run it succeeds", () => {
    const start = prepared();
    expect(start.registration.succession).toEqual({
      previousRunId: PREVIOUS.runId, previousAuthorityDigest: PREVIOUS.authorityDigest, kind: "abandoned",
      carry: { lineage: [PREVIOUS_AUTHORITY], carried: [carriedTask("T1"), carriedTask("T2")] },
    });
    expect(start.notCarried).toEqual([]);
    expect(start.rosters).toEqual([{ taskId: "T1", kind: "carried" }, { taskId: "T2", kind: "carried" }]);
  });

  it("carries an unchanged Task although its sibling's file changed, and names the sibling", () => {
    writeFileSync(siblingPath, "export const y = 3;\n");
    const start = prepared();
    expect(start.registration.succession?.carry.carried).toEqual([carriedTask("T1")]);
    expect(start.notCarried).toEqual([{ taskId: "T2", reason: { kind: "drift", fields: ["head", "subject"] } }]);
  });

  it("carries nothing once the plan was edited, and names every Task", () => {
    writeFileSync(planPath, EDITED_PLAN);
    const start = prepared();
    expect(start.registration).not.toHaveProperty("succession");
    expect(start.notCarried).toEqual([planDrift("T1"), planDrift("T2")]);
    expect(start.rosters.map(({ taskId, kind }) => [taskId, kind])).toEqual([["T1", "full"], ["T2", "full"]]);
  });

  it("carries and names nothing for --fresh-review", () => {
    const start = prepared({ freshReview: true });
    expect(start.registration).not.toHaveProperty("succession");
    expect(start.notCarried).toEqual([]);
  });

  it("carries and names nothing for a Wave with no run to succeed", async () => {
    await install({ ...accepted, retired_wave_review_runs: undefined });
    const start = prepared();
    expect(start.registration).not.toHaveProperty("succession");
    expect(start.notCarried).toEqual([]);
  });

  it.each([{ freshReview: false }, { freshReview: true }])("is refused before it claims a run when the plan cannot be read: %o", (options) => {
    rmSync(planPath);
    expect(prepareWaveGateFacadeStart({ wave: 1 }, runsRoot, NEXT, options)).toEqual({
      ok: false, message: expect.stringContaining(`wave 1 cannot start its Wave Gate: cannot read Wave spec-check document ${planPath}`),
    });
    expect(existsSync(join(runsRoot, NEXT))).toBe(false);
  });

  it("tells the operator, once it started, which Tasks it did not carry", async () => {
    writeFileSync(planPath, EDITED_PLAN);
    stubParentAnnouncement("unannounced", undefined);
    const start = prepared();
    const lines = diagnosticLines();
    await startWaveGateFacade(value(createRunDirectory(runsRoot, NEXT)), start);
    expect(lines()).toContainEqual({
      kind: "wave-gate-start-not-carried", runId: NEXT, notCarried: [reportedPlanDrift("T1"), reportedPlanDrift("T2")],
    });
  });
});

describe("the not-carried report", () => {
  it.each([
    ["start", "wave-gate-start-not-carried"],
    ["restart", "wave-gate-restart-not-carried"],
  ] as const)("of a %s is one line of kind %s, each reason as data and as a sentence", (operation, kind) => {
    const lines = diagnosticLines();
    reportNotCarried(operation, NEXT, [planDrift("T1")]);
    expect(lines()).toEqual([{ kind, runId: NEXT, notCarried: [reportedPlanDrift("T1")] }]);
  });

  it("is silent when every Task carried", () => {
    const lines = diagnosticLines();
    reportNotCarried("start", NEXT, []);
    expect(lines()).toEqual([]);
  });
});
