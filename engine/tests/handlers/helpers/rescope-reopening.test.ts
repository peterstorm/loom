/**
 * `helper orchestration rescope-reopening` as a shell (ADR-0147), over an
 * injected subagent probe and a real State File: its route, and that every
 * refusal (arguments, an active subagent, a decided refusal) leaves the
 * State File byte-identical. The re-scope itself, read from a real Review
 * Basis, is driven end to end in the reviewer-protocol-wave integration suite;
 * the decision and its refusals are the core suite's (comments-only-reopening).
 */

import { readFileSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_OPERATIONS } from "../../../src/handlers/helpers/orchestration-operations";
import { createRescopeReopeningOperation } from "../../../src/handlers/helpers/rescope-reopening";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { writeStateFile } from "../../fixtures/contract-status-fixtures";
import { appearsUnderTheLock, heldActivity, quiescentActivity } from "../../fixtures/subagent-activity";
import { graphFixture, siblingTaskFixture } from "../../fixtures/task-lifecycle";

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
    [["--wave", "1", "--task", "T1", "--needs", "comments", "--reason", "x"], "--runs-root must name"],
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
