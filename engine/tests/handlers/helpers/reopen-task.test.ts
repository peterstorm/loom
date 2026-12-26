/**
 * The `helper orchestration reopen-task` shell: route traits, the quiescence
 * protocol, and refusals that leave the State File untouched. The decision
 * itself is pinned in tests/core/task-reopening.test.ts and the end-to-end CLI
 * flow (abandoned run → reopen → status owes the dispatch → brief renders it)
 * in tests/handlers/helpers/orchestration.test.ts.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReopenTaskOperation } from "../../../src/handlers/helpers/reopen-task";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../../src/handler-routes";
import { settledByAttestation } from "../../fixtures/implementation-settlement";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import { preI6DefaultVerificationManifest } from "../../../src/core/verification-manifest";
import type { Finding, Task } from "../../../src/types";
import { findingFixture } from "../../fixtures/finding";
import { printedBy, RESTORED_NOTE, UNRECORDED_NOTE } from "../../fixtures/printed";
import { satisfiedProof, taskFixture } from "../../fixtures/task-lifecycle";

const cleanup: string[] = [];
let previousStatePath: string | undefined;
afterEach(() => {
  if (previousStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = previousStatePath;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const T1 = taskFixture({
  id: "T1", description: "d", agent: "code-implementer-agent", wave: 1, status: "implemented", proof: satisfiedProof([]), depends_on: [],
});

/** Wave 1 current with an implemented T1 (carrying `findings`) and T2 and no Wave Gate registered. */
function installState(findings: readonly Finding[] = [], first: Task = T1): string {
  previousStatePath = process.env.LOOM_STATE_PATH;
  const root = canonicalTempDir("loom-reopen-task-");
  cleanup.push(root);
  const statePath = join(root, ".claude", "state", "active_task_graph.json");
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    current_phase: "execute",
    verification_manifest: preI6DefaultVerificationManifest(),
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    executing_tasks: [],
    wave_gates: { "1": { impl_complete: true, tests_passed: null, reviews_complete: false, blocked: false } },
    tasks: [
      {
        ...first,
        ...(findings.length === 0 ? {} : { findings, critical_findings: [], advisory_findings: findings.map(({ claim }) => claim) }),
      },
      { id: "T2", description: "d", agent: "code-implementer-agent", wave: 1, status: "implemented", proof: satisfiedProof([]), depends_on: [] },
    ],
  }));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const ARGS = ["--wave", "1", "--task", "T1", "--reason", "fix the advisory"] as const;

describe("reopen-task route traits", () => {
  it("takes only flags, requires the Pi runtime handshake and is parent-only, like every mutating operation", () => {
    expect(ORCHESTRATION_OPERATIONS["reopen-task"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
    expect(routeConsumesStdin("helper", "orchestration", ["reopen-task", ...ARGS])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "orchestration", ["reopen-task", ...ARGS])).toBe(true);
  });
});

describe("reopen-task shell", () => {
  it("commits the reopening and leaves the other Task implemented", async () => {
    const statePath = installState();
    expect(await createReopenTaskOperation(quiescentActivity)([...ARGS])).toEqual({ kind: "allow" });
    const graph = JSON.parse(readFileSync(statePath, "utf8")) as {
      tasks: readonly { id: string; status: string; revalidation_required?: boolean }[];
      task_reopening_history: readonly unknown[];
    };
    expect(graph.tasks.map(({ id, status, revalidation_required }) => [id, status, revalidation_required ?? null]))
      .toEqual([["T1", "pending", true], ["T2", "implemented", null]]);
    expect(graph.task_reopening_history).toEqual([{
      schemaVersion: 1, kind: "implemented-tasks-reopened", wave: 1, reopenedTaskIds: ["T1"],
      reason: "fix the advisory", abandonedRunId: null,
    }]);
  });

  it("refuses a Task whose open Findings are not answered, and tells the operator the brief carries a named one (ADR-0176)", async () => {
    const statePath = installState([findingFixture("code-reviewer-1", "advisory")]);
    const before = readFileSync(statePath, "utf8");
    expect(await createReopenTaskOperation(quiescentActivity)([...ARGS]))
      .toMatchObject({ kind: "error", message: expect.stringContaining("--finding <task-id>:<finding-id>") });
    expect(readFileSync(statePath, "utf8")).toBe(before);

    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await createReopenTaskOperation(quiescentActivity)([...ARGS, "--finding", "T1:code-reviewer-1"])).toEqual({ kind: "allow" });
      expect(out.mock.calls.join("")).toContain("its brief carries each Finding you named: T1:code-reviewer-1");
    } finally {
      out.mockRestore();
    }
  });

  it.each([["recorded", () => RESTORED_NOTE("T1")], ["unrecorded", () => UNRECORDED_NOTE("T1")]] as const)(
    "says what a Task that settled by attestation owes again, its replaced policy %s (ADR-0188)", async (policy, note) => {
      installState([], settledByAttestation(T1, "implemented", policy));
      const { result, printed } = await printedBy(() => createReopenTaskOperation(quiescentActivity)([...ARGS]));
      expect(result).toEqual({ kind: "allow" });
      expect(printed).toContain(note());
      expect((await printedBy(() => createReopenTaskOperation(quiescentActivity)([...ARGS]))).printed).not.toContain("attestation");
    });

  it("refuses malformed arguments before reading any graph", async () => {
    const result = await createReopenTaskOperation(quiescentActivity)(["--wave", "1", "--reason", "r"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("--task must name at least one implemented Task") });
  });

  it("refuses without writing while a subagent is active", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createReopenTaskOperation(heldActivity)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("Task reopening refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-checks for a subagent under the lock and refuses without writing when one appeared", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const { probe, observations } = appearsUnderTheLock();
    const result = await createReopenTaskOperation(probe)([...ARGS]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("became active before the task reopening could commit") });
    expect(observations()).toBe(2);
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses --needs tests on a TaskGraph that froze no Test-File Classification, without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createReopenTaskOperation(quiescentActivity)([...ARGS, "--needs", "tests"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("froze no Test-File Classification") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses an unknown --needs before reading any graph", async () => {
    const result = await createReopenTaskOperation(quiescentActivity)([...ARGS, "--needs", "everything"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("--needs must be implementation, tests, comments or refactor") });
  });

  it("refuses --needs comments without the runs root its Review Basis is read from, before reading any graph (ADR-0149)", async () => {
    const result = await createReopenTaskOperation(quiescentActivity)([...ARGS, "--needs", "comments"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("--needs comments reads the Review Basis") });
  });

  it("refuses a precondition without writing", async () => {
    const statePath = installState();
    const before = readFileSync(statePath, "utf8");
    const result = await createReopenTaskOperation(quiescentActivity)(["--wave", "2", "--task", "T1", "--reason", "r"]);
    expect(result).toMatchObject({
      kind: "error",
      message: "reopen-task refused without changing state: Wave 2 is not the active Wave 1",
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});
