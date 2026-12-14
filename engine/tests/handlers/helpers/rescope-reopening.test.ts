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
import { byId, reopeningGraph, reopeningOperations, reopenRequest } from "../../fixtures/scoped-reopening";
import { parseTaskGraph } from "../../../src/state-file-wire";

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
