/**
 * The `helper orchestration disposition` shell (ADR-0090, ADR-0131): route traits, the
 * quiescence protocol, the anchor bytes it observes, and refusals that leave
 * the State File untouched. The decision itself is pinned in
 * tests/core/advisory-disposition.test.ts.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispositionAnchor } from "../../../src/core/advisory-anchor";
import { reviewedWorkspaceObservation } from "../../../src/core/reviewed-workspace";
import { taskReviewScope } from "../../../src/core/wave-review-authority";
import { newWaveGate } from "../../../src/core/wave-gate-model";
import { createAdvisoryDispositionOperation, type ReviewedWorkspaceObserver } from "../../../src/handlers/helpers/advisory-disposition";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../../src/handler-routes";
import { parseOrchestrationRunId } from "../../../src/core/orchestration-contract";
import { parseTaskId } from "../../../src/core/task-id";
import { reopenedTaskIds } from "../../../src/core/task-revalidation";
import type { Task, TaskGraph, TaskReopeningAudit } from "../../../src/types";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { findingFixture } from "../../fixtures/finding";
import { write } from "../../fixtures/git-repository";
import { graphOfUnknownProject, repositoryHolding, unknownProjectOf } from "../../fixtures/graph-project";
import { i6PlanTask } from "../../fixtures/i6-plan-task";
import { i6RunnerManifest } from "../../fixtures/i6-runner-manifest";
import { value } from "../../fixtures/parse-result";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import { activeWaveGateFixture, protectedGraphFixture } from "../../fixtures/task-lifecycle";

const cleanup: string[] = [];
let previousStatePath: string | undefined;
afterEach(() => {
  if (previousStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousStatePath;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const ADVICE = findingFixture("code-reviewer-1", "advisory", "src/t1.ts");

/** The reopening that spent Wave 1's first fix round. */
const FIRST_ROUND: TaskReopeningAudit = {
  schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, reason: "fix it",
  ...value(reopenedTaskIds([value(parseTaskId("T1"))], [])),
  abandonedRunId: value(parseOrchestrationRunId("run.first")),
  findings: [{ taskId: value(parseTaskId("T1")), findingId: ADVICE.id }],
};

/** Wave 1 under its second gate, that round spent. */
const LATER_ROUND: Partial<TaskGraph> = {
  active_wave_gate: activeWaveGateFixture({ runId: "run.second", wave: 1, authorityDigest: "a".repeat(64), revision: 1 }),
  task_reopening_history: [FIRST_ROUND],
};
const REMAINING = JSON.stringify({ dispositions: [], remaining: { decision: "deferred", reason: "round 2" } });

/** Wave 1 current: T1 carries one advisory, T2 none; T3 is a pending Task of Wave 2. */
function installState(extra: Partial<TaskGraph> = {}): string {
  previousStatePath = process.env.LOOM_STATE_PATH;
  const root = canonicalTempDir("loom-advisory-disposition-");
  cleanup.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  const graph: TaskGraph = protectedGraphFixture({
    spec_trace_version: 2,
    current_phase: "execute",
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    executing_tasks: [],
    verification_manifest: i6RunnerManifest(),
    wave_gates: { "1": newWaveGate() },
    tasks: [
      i6PlanTask("T1", 1, ["src/t1.ts", "src/t1.test.ts"], {
        findings: [ADVICE], critical_findings: [], advisory_findings: [ADVICE.claim],
      }),
      i6PlanTask("T2", 1, ["src/t2.ts", "src/t2.test.ts"]),
      i6PlanTask("T3", 2, ["src/t3.ts", "src/t3.test.ts"]),
    ],
    ...extra,
  });
  writeFileSync(statePath, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

/** The reviewed bytes of each Task, as its declared files holding `content`. */
const observer = (content: string) => (tasks: readonly Task[]): ReturnType<ReviewedWorkspaceObserver> => tasks.map((task) => {
  const scope = taskReviewScope(task);
  return value(reviewedWorkspaceObservation(task.id, scope, scope.map((path) => ({ path, bytes: Buffer.from(`${path}:${content}`) }))));
});

const STDIN = JSON.stringify({ dispositions: [{ finding: "T1:code-reviewer-1", decision: "deferred", reason: "next Wave owns it", target: "T3" }] });
type Written = Readonly<{ advisory_dispositions?: readonly Readonly<Record<string, unknown>>[] }>;
const written = (statePath: string): Written => JSON.parse(readFileSync(statePath, "utf8")) as Written;

describe("disposition route traits", () => {
  it("reads stdin, requires the Pi runtime handshake and is parent-only, like every mutating operation", () => {
    expect(ORCHESTRATION_OPERATIONS.disposition).toEqual({ input: "stdin", runtimeSkew: "handshake-required", subagent: "parent-only" });
    expect(routeConsumesStdin("helper", "orchestration", ["disposition"])).toBe(true);
    expect(piRuntimeHandshakeRequired("helper", "orchestration", ["disposition"])).toBe(true);
  });
});

describe("disposition shell", () => {
  it("commits the record anchored to the observed bytes, and repeating it changes nothing", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const statePath = installState();
    const observe = observer("v1");
    expect(await createAdvisoryDispositionOperation(quiescentActivity, observe)(STDIN)).toEqual({ kind: "allow" });
    const [t1] = JSON.parse(readFileSync(statePath, "utf8")).tasks;
    const [workspace] = observe([t1]);
    expect(written(statePath).advisory_dispositions).toEqual([{
      schemaVersion: 2, wave: 1, advisory: { kind: "finding", taskId: "T1", findingId: "code-reviewer-1" }, decision: "deferred",
      reason: "next Wave owns it", target: { kind: "task", taskId: "T3" }, anchor: dispositionAnchor(ADVICE, workspace!.artifacts),
    }]);
    const before = readFileSync(statePath, "utf8");
    expect(await createAdvisoryDispositionOperation(quiescentActivity, observe)(STDIN)).toEqual({ kind: "allow" });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reports only once committed: a failed report is never a refusal that left the record behind", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => { throw new Error("stdout closed"); });
    const statePath = installState();
    await expect(createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(STDIN)).rejects.toThrow("stdout closed");
    expect(written(statePath).advisory_dispositions).toHaveLength(1);
  });

  it("observes only the named Tasks of the active Wave", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    installState();
    const seen: string[] = [];
    const recording: ReviewedWorkspaceObserver = (tasks) => {
      seen.push(...tasks.map(({ id }) => id));
      return observer("v1")(tasks);
    };
    expect(await createAdvisoryDispositionOperation(quiescentActivity, recording)(STDIN)).toEqual({ kind: "allow" });
    expect(seen).toEqual(["T1"]);
  });

  it("refuses to defer the rest in the first review round, without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    expect(await createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(REMAINING)).toMatchObject({
      kind: "error", message: expect.stringContaining("decide each advisory by name"),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("defers all that is open in a later round, over the workspaces of the Tasks that raised it", async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const statePath = installState(LATER_ROUND);
    expect(await createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(REMAINING)).toEqual({ kind: "allow" });
    expect(written(statePath).advisory_dispositions).toMatchObject([
      { advisory: { taskId: "T1", findingId: "code-reviewer-1" }, decision: "deferred", reason: "round 2", target: { kind: "after-run" } },
    ]);
  });

  it("refuses to defer the rest when the round has no default any more under the lock", async () => {
    const statePath = installState(LATER_ROUND);
    const { task_reopening_history: _spent, ...firstRound } = JSON.parse(readFileSync(statePath, "utf8"));
    const overtaken: ReviewedWorkspaceObserver = (tasks) => {
      writeFileSync(statePath, JSON.stringify(firstRound));
      return observer("v1")(tasks);
    };
    expect(await createAdvisoryDispositionOperation(quiescentActivity, overtaken)(REMAINING)).toMatchObject({
      kind: "error", message: expect.stringContaining("decide each advisory by name"),
    });
    expect(written(statePath)).toEqual(firstRound);
  });

  it("refuses malformed input before reading any graph", async () => {
    const result = await createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(JSON.stringify({ dispositions: [] }));
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("dispositions must be a non-empty array") });
  });

  it("refuses an advisory the active Wave does not hold, without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const stdin = JSON.stringify({ dispositions: [{ finding: "T2:code-reviewer-1", decision: "fixed", reason: "done" }] });
    const result = await createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(stdin);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("is not an advisory the active Wave 1's gate decides") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses a deferral to a target that is not a pending Task of a later Wave, without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    for (const target of ["Wave 2", "T9", "T2"]) {
      const stdin = JSON.stringify({ dispositions: [{ finding: "T1:code-reviewer-1", decision: "deferred", reason: "later", target }] });
      expect(await createAdvisoryDispositionOperation(quiescentActivity, observer("v1"))(stdin)).toMatchObject({
        kind: "error", message: expect.stringContaining("target"),
      });
    }
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses without writing when the workspace cannot be observed", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const failing: ReviewedWorkspaceObserver = () => { throw new Error("git is unavailable"); };
    expect(await createAdvisoryDispositionOperation(quiescentActivity, failing)(STDIN)).toMatchObject({
      kind: "error", message: expect.stringContaining("git is unavailable"),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  describe("run in another repository that holds the reviewed bytes (loom#484)", () => {
    const startingDirectory = process.cwd();
    const REVIEWED = "export const t1 = 1;\n";
    beforeEach(() => {
      const elsewhere = repositoryHolding({ "src/t1.ts": REVIEWED });
      cleanup.push(elsewhere);
      process.chdir(elsewhere);
      vi.stubEnv("CLAUDE_PROJECT_DIR", elsewhere);
    });
    afterEach(() => {
      process.chdir(startingDirectory);
      vi.unstubAllEnvs();
    });

    it("anchors the record to the project's edited bytes", async () => {
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const statePath = installState();
      const edited = "export const t1 = 2;\n";
      write(join(statePath, "..", "..", ".."), "src/t1.ts", edited);
      const t1 = i6PlanTask("T1", 1, ["src/t1.ts", "src/t1.test.ts"]);
      const anchorOver = (text: string) => {
        const scope = taskReviewScope(t1);
        return dispositionAnchor(ADVICE, value(reviewedWorkspaceObservation(t1.id, scope, scope.map((path) =>
          ({ path, bytes: path === "src/t1.ts" ? Buffer.from(text) : null })))).artifacts);
      };

      expect(await createAdvisoryDispositionOperation(quiescentActivity)(STDIN)).toEqual({ kind: "allow" });

      expect(written(statePath).advisory_dispositions).toMatchObject([{ anchor: anchorOver(edited) }]);
      expect(anchorOver(edited)).not.toEqual(anchorOver(REVIEWED));
    });

    it("refuses, naming the cause and writing nothing, when the graph's project cannot be known", async () => {
      const unknown = graphOfUnknownProject(JSON.parse(readFileSync(installState(), "utf8")));
      cleanup.push(unknown.dir);
      process.env.LOOM_STATE_PATH = unknown.statePath;
      const before = readFileSync(unknown.statePath, "utf8");
      expect(await createAdvisoryDispositionOperation(quiescentActivity)(STDIN)).toMatchObject({
        kind: "error", message: expect.stringContaining(unknownProjectOf(unknown.statePath)),
      });
      expect(readFileSync(unknown.statePath, "utf8")).toBe(before);
    });
  });

  it("refuses without writing while a subagent is active, before or under the lock", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    expect(await createAdvisoryDispositionOperation(heldActivity, observer("v1"))(STDIN)).toMatchObject({
      kind: "error", message: expect.stringContaining("refused while a subagent is active"),
    });
    expect(await createAdvisoryDispositionOperation(appearsUnderTheLock().probe, observer("v1"))(STDIN)).toMatchObject({ kind: "error" });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});
