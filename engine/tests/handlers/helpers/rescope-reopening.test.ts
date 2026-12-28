/**
 * `helper orchestration rescope-reopening` as a shell (ADR-0149, ADR-0151),
 * over an injected subagent probe and a real State File: its route, that
 * every refusal (arguments, an active subagent, a decided refusal) leaves the
 * State File byte-identical, and a refactor re-scope committed without
 * reading any Run Directory. The comments-only re-scope, read from a real
 * Review Basis, is driven end to end in the reviewer-protocol-wave
 * integration suite; the decisions and their refusals are the core suites'
 * (comments-only-reopening, refactor-reopening).
 */

import { readFileSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { createRescopeReopeningOperation } from "../../../src/handlers/helpers/rescope-reopening";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { writeStateFile } from "../../fixtures/contract-status-fixtures";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import { graphFixture, siblingTaskFixture } from "../../fixtures/task-lifecycle";
import { operatorManifest } from "../../fixtures/i6-runner-manifest";
import { value } from "../../fixtures/parse-result";
import {
  attemptedReopening,
  byId,
  FILES,
  IMPL,
  NEW_TESTS_WAIVED,
  REOPENED,
  reopeningGraph,
  reopeningOperations,
  reopenRequest,
  satisfiedUnder,
} from "../../fixtures/scoped-reopening";
import { i6PlanTask } from "../../fixtures/i6-plan-task";
import { parseTaskGraph } from "../../../src/state-file-wire";
import type { TaskGraph } from "../../../src/types";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
  vi.restoreAllMocks();
});

/** Wave 1 with T1 implemented and never reopened, as this test's State File. */
function stateFile(): string {
  const root = canonicalTempDir("loom-rescope-reopening-");
  temporary.push(root);
  const graph = graphFixture([siblingTaskFixture({ id: "T1", wave: 1, status: "implemented", review_status: "passed" })]);
  const statePath = writeStateFile(root, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  return statePath;
}

const ARGS = ["--wave", "1", "--task", "T1", "--needs", "comments", "--runs-root", "runs", "--reason", "comment fix only"] as const;

describe("rescope-reopening: what it refuses without touching state", () => {
  it("is a parent-only operation that negotiates the runtime", () => {
    expect(ORCHESTRATION_OPERATIONS["rescope-reopening"]).toEqual({ input: "flags", runtimeSkew: "handshake-required", subagent: "parent-only" });
  });

  it.each([
    [["--wave", "1", "--task", "T1", "--needs", "tests", "--runs-root", "runs", "--reason", "x"], "--needs must be comments"],
    [["--wave", "1", "--task", "T1", "--needs", "comments", "--reason", "x"], "--needs comments reads the Review Basis from its Run Directory"],
    [["--wave", "1", "--task", "T1", "--needs", "refactor", "--runs-root", "runs", "--reason", "x"], "--runs-root is read only with --needs comments"],
  ] as const)("refuses %j before reading state", async (args, problem) => {
    const statePath = stateFile();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeReopeningOperation(quiescentActivity)(args);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(`rescope-reopening: ${problem}`) });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses while a subagent is active for the TaskGraph", async () => {
    const statePath = stateFile();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeReopeningOperation(heldActivity)(ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("refused while a subagent is active") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("refuses when a subagent becomes active before the commit", async () => {
    const statePath = stateFile();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeReopeningOperation(appearsUnderTheLock().probe)(ARGS);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("refused without changing state") });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("re-scopes a pending full reopening to a refactor, reading no Run Directory, and the State File loads it", async () => {
    const root = canonicalTempDir("loom-rescope-reopening-refactor-");
    temporary.push(root);
    const { committed } = reopeningOperations(reopenRequest(undefined, ["T1"], "advisory-3"));
    const statePath = writeStateFile(root, JSON.stringify(committed(reopeningGraph())));
    process.env.LOOM_STATE_PATH = statePath;
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const result = await createRescopeReopeningOperation(quiescentActivity)(
      ["--wave", "1", "--task", "T1", "--needs", "refactor", "--reason", "advisory-3 is behaviour-preserving"],
    );
    expect(result).toEqual({ kind: "allow" });
    const report = written.join("");
    expect(report).toContain("is re-scoped to a refactor");
    expect(report).toContain("a green run of src/order.test.ts before its first write to src/order.ts");
    const parsed = parseTaskGraph(JSON.parse(readFileSync(statePath, "utf8")));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(byId(parsed.value, "T1").reopen_scope).toMatchObject({ needs: "refactor", reopening: 0 });
    expect(parsed.value.reopening_rescope_history).toMatchObject([{ needs: "refactor", taskId: "T1", reopening: 0 }]);
  });

  describe("a widening to a full re-implementation (ADR-0189)", () => {
    const WIDEN = ["--wave", "1", "--task", "T1", "--needs", "implementation", "--reason", "the test shows a real bug"] as const;
    /** Run the widening twice over `state`: what each printed, and the State File after each. */
    async function widenedTwice(state: TaskGraph) {
      const root = canonicalTempDir("loom-widen-reopening-");
      temporary.push(root);
      const statePath = writeStateFile(root, JSON.stringify(state));
      process.env.LOOM_STATE_PATH = statePath;
      const run = async () => {
        const written: string[] = [];
        const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
        expect(await createRescopeReopeningOperation(quiescentActivity)(WIDEN)).toEqual({ kind: "allow" });
        stdout.mockRestore();
        return { report: written.join(""), stored: readFileSync(statePath, "utf8") };
      };
      return { first: await run(), second: await run() };
    }
    const reopened = (manifest?: TaskGraph["verification_manifest"]) => reopeningOperations(reopenRequest("tests", ["T1"], "advisory-3"))
      .committed(reopeningGraph(undefined, manifest === undefined ? {} : { verification_manifest: manifest }));

    it("commits it, says what the next attempt owes and starts from, and answers a repeat without a write", async () => {
      const { first, second } = await widenedTwice(reopened());
      expect(first.report).toContain(
        "Wave 1: T1's tests-only reopening 0 is widened to a full re-implementation. Its next attempt may change every file of its file list and owes ",
      );
      expect(first.report).toMatch(/owes [^.]*new-tests[^.]*red-then-green[^.]*\. It runs a failing test before its first implementation write\. Its attempt history/);
      expect(first.report).not.toContain("starts green");
      const parsed = value(parseTaskGraph(JSON.parse(first.stored)));
      expect(byId(parsed, "T1").reopen_scope).toBeUndefined();
      expect(parsed.reopening_rescope_history).toMatchObject([{ needs: "implementation", taskId: "T1", reopening: 0 }]);
      expect(second.report).toContain("T1's reopening 0 is already re-scoped to a full re-implementation; nothing changed.");
      expect(second.stored).toBe(first.stored);
    });

    it("speaks of no red to a Task whose policy waives new tests", async () => {
      const waived = reopeningGraph([i6PlanTask("T1", 1, FILES, {
        status: "implemented", verification_policy: NEW_TESTS_WAIVED, review_status: "passed", proof: satisfiedUnder(NEW_TESTS_WAIVED, FILES),
      })]);
      const scoped = reopeningOperations(reopenRequest("tests", ["T1"], "advisory-3")).committed(waived);
      const { first } = await widenedTwice(attemptedReopening(scoped, 1, REOPENED, { ...REOPENED, [IMPL]: "4" }).state);
      expect(first.report).toMatch(/owes [a-z, -]+\. Its attempt history, failure and owed retry are kept\./);
      expect(first.report).not.toMatch(/\bred\b/);
    });

    it("says what a red takes once the scoped attempt changed the implementation, by where that change lives", async () => {
      const changed = (state: TaskGraph) => attemptedReopening(state, 1, REOPENED, { ...REOPENED, [IMPL]: "4" }).state;
      const started = "Its last attempt already changed src/order.ts, so a test of that change starts green and shows no red: " +
        "have the next attempt add a test that fails against the changed code";
      expect((await widenedTwice(changed(reopened()))).first.report).toContain(`${started}, or undo that change before you dispatch.`);
      const isolated = operatorManifest({ schemaVersion: 2, attemptWorktrees: { use: "on", ignoredFiles: [] } });
      expect((await widenedTwice(changed(reopened(isolated)))).first.report).toContain(`${started}. Its attempt history`);
    });
  });

  it("refuses a comments re-scope of a Task the TaskGraph does not hold as unknown, though it has no Review Basis to read", async () => {
    const statePath = stateFile();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeReopeningOperation(quiescentActivity)(ARGS.map((arg) => (arg === "T1" ? "T9" : arg)));
    expect(result).toEqual({
      kind: "error", message: "rescope-reopening refused without changing state (unknown-task): T9 is not a Task of this TaskGraph",
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reports a decided refusal by kind, with its remedy, and writes nothing", async () => {
    const statePath = stateFile();
    const before = readFileSync(statePath, "utf8");
    const result = await createRescopeReopeningOperation(quiescentActivity)(ARGS);
    expect(result).toMatchObject({
      kind: "error",
      message: expect.stringMatching(/^rescope-reopening refused without changing state \(not-pending\): .*reopen-task --needs comments/),
    });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });
});
