/**
 * Reconcile reads the main tree. An isolated attempt that is running, or that
 * was not implemented, has its files in a worktree of its own, so its stored
 * evidence says nothing about the bytes reconcile would read (ADR-0167).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateTaskProof, NO_CONTRACT_TASK_OBSERVATION, PI_STRUCTURED_EVIDENCE_POLICY } from "../../../src/core/proof-obligations";
import { attemptOnlySettlement, reconciledTaskLine, reconcileTaskFromStoredEvidence } from "../../../src/handlers/helpers/reconcile-implementation-proof";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN, type Task } from "../../../src/types";
import { runGit } from "../../../src/utils/git-execution-policy";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { heldReservation } from "../../fixtures/graph-agents";
import { semanticAttemptReceipt } from "../../fixtures/implementation-settlement";
import { frozenDocument } from "../../fixtures/manifest-documents";
import { observedEvidence, taskFixture } from "../../fixtures/task-lifecycle";

const CLI = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const using = (use: "on" | "off") => frozenDocument({ attemptWorktrees: { use, ignoredFiles: [] } });
const ISOLATED = using("on"), SHARED = using("off");

const FILE = "src/a.ts";
const POLICY = { declaredArtifactExpectation: "changed", newTestsRequired: false, declaredArtifacts: [FILE] } as const;
const PASSED = { verdict: "untrusted", passed: true, label: "pi-structured: bun: 25 pass", provenance: "pi-structured" } as const;

/** T1 after an attempt that completed and passed its tests but, as far as its settlement saw, changed no declared file. */
const unproven = (attempts: Partial<Task>): Task => ({
  ...taskFixture({
    id: "T1", description: "implementation", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [],
    file_list: [FILE], files_modified: [FILE], new_tests_required: false, test_result: PASSED, test_evidence: "bun: 25 pass",
    artifact_baseline: [{ artifact: FILE, snapshot: { kind: "missing" } }],
    proof: evaluateTaskProof(POLICY, observedEvidence({ taskCompleted: true, testResult: PASSED, filesModified: [], newTestsWritten: false }), PI_STRUCTURED_EVIDENCE_POLICY),
  }),
  ...attempts,
} as Task);

const RUNNING = heldReservation("T1", "2026-12-26T00:00:00.000Z", { taskScopeBaseline: [{ artifact: FILE, snapshot: { kind: "missing" } }] });
const FAILED = { retry_count: 1, implementation_retry_protocol: 2, implementation_retry_history_start: 0,
  implementation_attempt_history: [semanticAttemptReceipt("T1", 1, [])] } as const;

/** The receipt of an attempt that was implemented, by the one fact read of it here; only the pure rules see this Task. */
const INSTALLED = { implementation_attempt_history: [...FAILED.implementation_attempt_history,
  { ...FAILED.implementation_attempt_history[0], transition: "implemented" }] } as unknown as Partial<Task>;

const LINES = {
  running: "T1: status=pending, proof=failed, failures=[declared-artifact-not-changed:src/a.ts], left to its attempt: " +
    "its attempt is running in a worktree of its own, and reconcile reads the main tree",
  notInstalled: "T1: status=pending, proof=failed, failures=[declared-artifact-not-changed:src/a.ts], left to its attempt: " +
    "its last attempt was not implemented, so the main tree does not hold the files its evidence is about",
} as const;

describe("a Task whose latest attempt is not in the main tree", () => {
  const judged = (task: Task, manifest: typeof ISOLATED): Task => reconcileTaskFromStoredEvidence(
    task, [FILE], NEW_TEST_EVIDENCE_NOT_WRITTEN, manifest, NO_CONTRACT_TASK_OBSERVATION, { kind: "clean" });

  it.each([
    ["running", RUNNING, "isolated-attempt-running", LINES.running],
    ["not implemented", FAILED, "isolated-attempt-not-installed", LINES.notInstalled],
  ] as const)("is left exactly as it is while the attempt is %s, and reconcile says why", (_name, attempts, reason, line) => {
    const task = unproven(attempts);
    expect(attemptOnlySettlement(task, ISOLATED)).toBe(reason);
    expect(judged(task, ISOLATED)).toBe(task);
    expect(reconciledTaskLine(task, ISOLATED)).toBe(line);
  });

  it.each([
    ["a running attempt shares the main tree", RUNNING, SHARED],
    ["a failed one shared it", FAILED, SHARED],
    ["none was made", {}, ISOLATED],
    ["the last one was implemented, and so installed, after one that failed", INSTALLED, ISOLATED],
  ] as const)("is judged when %s", (_name, attempts, manifest) => {
    const task = unproven(attempts);
    expect(attemptOnlySettlement(task, manifest)).toBeNull();
    expect(judged(task, manifest).proof.state).toBe("satisfied");
  });
});

describe("helper reconcile-implementation-proof", () => {
  /** The main tree holds an earlier version of the Task's file, which would satisfy its Proof. */
  function reconcile(task: Task, manifest: typeof ISOLATED, ...args: readonly string[]) {
    const root = canonicalTempDir("loom-reconcile-isolated-");
    roots.push(root);
    const git = (...command: string[]) => runGit(command, { output: "discard", cwd: root });
    git("init", "--quiet");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "start");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, FILE), "export const earlier = 1;\n");
    const statePath = join(root, ".claude", "state", "active_task_graph.json");
    mkdirSync(join(root, ".claude", "state"), { recursive: true });
    writeFileSync(statePath, JSON.stringify({ current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
      current_wave: 1, executing_tasks: task.active_implementation_attempt === undefined ? [] : ["T1"], wave_gates: {}, tasks: [task],
      verification_manifest: manifest }));
    const run = spawnSync("bun", [CLI, "helper", "reconcile-implementation-proof", "--wave", "1",
      ...args.map((arg) => arg === "HEAD" ? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf-8" }).trim() : arg)], {
      cwd: root, encoding: "utf-8", env: { ...process.env, LOOM_STATE_PATH: statePath },
    });
    const [stored] = (JSON.parse(readFileSync(statePath, "utf-8")) as { tasks: readonly Task[] }).tasks;
    return { status: run.status, stderr: run.stderr, proof: stored.proof.state };
  }

  it("does not prove a failed attempt with the bytes an earlier one left in the main tree", () => {
    const run = reconcile(unproven(FAILED), ISOLATED);
    expect(run.stderr).toContain(LINES.notInstalled);
    expect(run).toMatchObject({ status: 1, proof: "failed" });
  });

  it("leaves a Task alone while its attempt runs", () => {
    const run = reconcile(unproven(RUNNING), ISOLATED);
    expect(run.stderr).toContain(LINES.running);
    expect(run).toMatchObject({ status: 1, proof: "failed" });
  });

  it("reads no baseline of such a Task: an attestation whose failed attempt left none does not stop the reconcile", () => {
    const policy = { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } } as const;
    // Without a stored Proof the State File derives the one an attestation owes.
    const run = reconcile(unproven({ ...FAILED, implementation_attestation: true, new_tests_required: undefined, verification_policy: policy, proof: undefined }), ISOLATED);
    expect(run.stderr).toContain("proof=pending, left to its attempt: its last attempt was not implemented");
  });

  it("refuses a recovery packet for such a Task instead of dropping it, and changes nothing", () => {
    const run = reconcile(unproven(FAILED), ISOLATED, "--baseline-sha", "HEAD", "--packet", "T1=packet.json");
    expect(run.stderr).toContain("failed without changing state: packet binding names T1, which only its attempt can settle: its last attempt was not implemented");
    expect(run).toMatchObject({ status: 1, proof: "failed" });
  });

  it("still proves the same Task from the main tree where attempts share it", () => {
    expect(reconcile(unproven(FAILED), SHARED)).toMatchObject({ status: 0, proof: "satisfied" });
  });
});
