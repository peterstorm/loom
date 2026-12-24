/**
 * The Open Stop Checks core (ADR-0171): the record's round trip and refusals,
 * how a record check's verdict leaves it open, which Tasks still show theirs,
 * and the status report with its lines.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  OPEN_STOP_CHECK_NAMES,
  latestAttemptOf,
  openStopChecksJson,
  openStopChecksNotObserved,
  openStopChecksReport,
  parseOpenStopChecks,
  recordStanding,
  renderOpenStopChecks,
  restated,
  STILL_FAILED,
  tasksWithOpenChecks,
  undecided,
  type OpenStanding,
  type OpenStopCheck,
} from "../../src/core/open-stop-checks";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import type { Task, TaskGraph } from "../../src/types";
import { attemptDigest } from "../fixtures/attempt-code-root";
import { heldReservation } from "../fixtures/graph-agents";
import { semanticAttemptReceipt } from "../fixtures/implementation-settlement";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { task } from "../fixtures/contract-status-fixtures";

const ATTEMPT = attemptDigest("a");
const COMMANDS = loomCommandsAt("/opt/loom");
const standingArb: fc.Arbitrary<OpenStanding> = fc.oneof(fc.constant(STILL_FAILED), fc.string().map(undecided));
const openArb: fc.Arbitrary<readonly OpenStopCheck[]> = fc.uniqueArray(
  fc.record({ check: fc.constantFrom(...OPEN_STOP_CHECK_NAMES), standing: standingArb }),
  { selector: ({ check }) => check },
);

describe("the record", () => {
  it("property: what is written for an attempt is read back for it, and for no other", () => {
    fc.assert(fc.property(openArb, (open) => {
      const raw: unknown = JSON.parse(openStopChecksJson(ATTEMPT, open));
      expect(parseOpenStopChecks(raw, ATTEMPT)).toEqual(success(open));
      expect(parseOpenStopChecks(raw, attemptDigest("b"))).toEqual(failure("the record is another attempt's"));
    }));
  });

  const RECORD = { schemaVersion: 1, kind: "loom-open-stop-checks", attempt: ATTEMPT, open: [] };
  const entry = (check: unknown, standing: unknown) => ({ ...RECORD, open: [{ check, standing }] });
  it.each<[string, unknown, string]>([
    ["no object", [], "the record must be an object"],
    ["an extra key", { ...RECORD, note: "" }, "the record"],
    ["another version", { ...RECORD, schemaVersion: 2 }, "must be a version 1 loom-open-stop-checks"],
    ["another kind", { ...RECORD, kind: "loom-other" }, "must be a version 1 loom-open-stop-checks"],
    ["no list", { ...RECORD, open: {} }, "the record's open must be an array"],
    ["an entry that is no object", { ...RECORD, open: ["affected"] }, "open[0] must be an object"],
    ["an entry with an extra key", { ...RECORD, open: [{ check: "affected", standing: { kind: "failed" }, at: 1 }] }, "open[0]"],
    ["the lint check, which its settlement answers", entry("lint", { kind: "failed" }), "open[0].check must be one of acceptance, affected, mutation, owner, all"],
    ["a standing that is no object", entry("affected", "failed"), "open[0].standing must be an object"],
    ["an unknown standing", entry("affected", { kind: "passed" }), 'open[0].standing.kind must be "undecided" or "failed"'],
    ["a failed standing with a reason", entry("affected", { kind: "failed", reason: "x" }), "open[0].standing"],
    ["an undecided standing with none", entry("affected", { kind: "undecided" }), "open[0].standing"],
    ["a reason that is no text", entry("affected", { kind: "undecided", reason: 1 }), "open[0].standing.reason must be a string"],
  ])("refuses %s", (_label, raw, message) => {
    expect(parseOpenStopChecks(raw, ATTEMPT)).toEqual({ ok: false, error: expect.stringContaining(message) });
  });
});

describe("how a record check's verdict leaves it", () => {
  const failing = (kind: string) => ({ kind: "failing" as const, cause: { kind }, command: "run it" });
  it.each<[string, Parameters<typeof recordStanding>[0], OpenStanding | null]>([
    ["nothing owed", { kind: "idle" }, null],
    ["a pass", { kind: "passed" }, null],
    ["a note", { kind: "note", reason: "the baseline is red", note: "a whole sentence" }, undecided("the baseline is red")],
    ["a check that never ran", failing("not-run"), undecided("it never ran")],
    ["a check over other bytes", failing("stale"), undecided("files it covers changed after it ran")],
    ["survivors", failing("survivors"), STILL_FAILED],
  ])("%s", (_label, verdict, standing) => expect(recordStanding(verdict)).toEqual(standing));

  const OPEN: readonly OpenStopCheck[] = [{ check: "mutation", standing: undecided("it never ran") }, { check: "affected", standing: STILL_FAILED }];
  it("a later run closes or restates its own entry only, and opens none", () => {
    expect(restated(OPEN, "mutation", null)).toEqual([OPEN[1]]);
    expect(restated(OPEN, "mutation", STILL_FAILED)).toEqual([{ check: "mutation", standing: STILL_FAILED }, OPEN[1]]);
    expect(restated(OPEN, "owner", STILL_FAILED)).toEqual(OPEN);
  });
});

describe("the Tasks whose open checks still matter", () => {
  const held = heldReservation("T2", "2026-12-24T00:00:00.000Z");
  const receipts = [semanticAttemptReceipt("T3", 1, [])];
  const settled = [...receipts, semanticAttemptReceipt("T3", 2, receipts)];
  const both = { implementation_attempt_history: settled, ...held };

  it("reads the attempt in flight before the last one settled, and none from a Task never attempted", () => {
    expect(latestAttemptOf({ ...taskFixture(task("T1", 1, ["src/a.ts"])), ...both })).toBe(held.active_implementation_attempt?.authorityDigest);
    expect(latestAttemptOf({ ...taskFixture(task("T1", 1, ["src/a.ts"])), implementation_attempt_history: settled })).toBe(settled[1]?.authorityDigest);
    expect(latestAttemptOf(taskFixture(task("T1", 1, ["src/a.ts"])))).toBeNull();
  });

  it("lists attempted Tasks of the current execute Wave that its Wave Gate has not completed", () => {
    const row = (id: string, wave: number, status: "pending" | "completed" = "pending"): Task =>
      ({ ...taskFixture({ ...task(id, wave, [`src/${id}.ts`]), status }), implementation_attempt_history: settled });
    const graph: TaskGraph = {
      ...graphFixture([row("T1", 1), row("T2", 2), taskFixture(task("T3", 1, ["src/T3.ts"])), row("T4", 1, "completed")]),
      current_wave: 1,
    };
    expect(tasksWithOpenChecks(graph)).toEqual([{ taskId: "T1", attempt: settled[1]?.authorityDigest }]);
    expect(tasksWithOpenChecks({ ...graph, current_phase: "decompose" })).toEqual([]);
  });
});

describe("the status report", () => {
  it("names each open check with what still answers it, and each record it could not read", () => {
    const report = openStopChecksReport([
      { taskId: "T1", open: success(OPEN_STOP_CHECK_NAMES.map((check) => ({ check, standing: check === "affected" ? STILL_FAILED : undecided("why") }))) },
      { taskId: "T2", open: success([]) },
      { taskId: "T3", open: failure("EACCES") },
    ], COMMANDS);
    expect(report).toMatchObject({ kind: "observed", tasks: [{ taskId: "T1" }], unreadable: [{ taskId: "T3", reason: "EACCES" }] });
    expect(renderOpenStopChecks(report)).toEqual([
      "- openStopChecks (never blocking):",
      "  - T1 acceptance tests: undecided, why — the Wave Gate runs these tests",
      "  - T1 affected tests: failed — only the Wave's own checks can still run these tests",
      `  - T1 Task mutation check: undecided, why — nothing later decides it; run ${COMMANDS.mutationCheck("T1")}`,
      `  - T1 Task owner check: undecided, why — the Wave Gate verifies it; to know now, run ${COMMANDS.ownerCheck("T1")}`,
      "  - T1 stop checks: undecided, why — the Wave Gate still judges the Task",
      "  - T3: its record cannot be read (EACCES)",
    ]);
  });

  it("says so when nothing is open, and when it was not observed", () => {
    expect(renderOpenStopChecks(openStopChecksReport([], COMMANDS))).toEqual(["- openStopChecks: none"]);
    expect(renderOpenStopChecks(openStopChecksNotObserved("no graph"))).toEqual(["- openStopChecks: not observed (no graph)"]);
  });
});
