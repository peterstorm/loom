/**
 * The Open Stop Checks core (ADR-0171): the record's round trip and refusals,
 * which results leave a check open, which Tasks still show theirs, and the
 * status report with its lines.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { latestAttemptOf } from "../../src/core/attempt-worktree";
import {
  AFFECTED_NOTE_LEAVES_OPEN,
  findingStanding,
  NO_HOLDS,
  oneMoreHold,
  openStopChecksJson,
  openStopChecksNotObserved,
  openStopChecksReport,
  OPENABLE_CHECKS,
  parseHoldCount,
  parseOpenStopChecks,
  renderOpenStopChecks,
  restated,
  STILL_FAILED,
  tasksWithOpenChecks,
  undecided,
  type HoldCount,
  type OpenStanding,
  type OpenStopCheck,
  type OpenStopCheckName,
} from "../../src/core/open-stop-checks";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import type { OwnerVerificationFailure } from "../../src/core/owner-verification/types";
import type { TaskSurvivor } from "../../src/core/task-mutation-check";
import type { Task, TaskGraph } from "../../src/types";
import { attemptDigest } from "../fixtures/attempt-code-root";
import { heldReservation } from "../fixtures/graph-agents";
import { semanticAttemptReceipt } from "../fixtures/implementation-settlement";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { invariantId } from "../fixtures/owner-obligation";
import { frozenDocument } from "../fixtures/manifest-documents";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { task } from "../fixtures/contract-status-fixtures";

const ATTEMPT = attemptDigest("a");
const SURVIVOR: TaskSurvivor = {
  path: "src/a.ts", line: 2, column: 3, operator: "guard-removal", original: "if (x) return;", replacement: ";", coverage: "tested",
};
const MISSING_SIBLING: OwnerVerificationFailure = { kind: "missing-siblings", invariant: invariantId("INV-1"), matrixTest: "tests/rules.matrix.test.ts", paths: ["src/b.ts"] };
const COMMANDS = loomCommandsAt("/opt/loom");
const standingArb: fc.Arbitrary<OpenStanding> = fc.oneof(fc.constant(STILL_FAILED), fc.string().map(undecided));
const openArb: fc.Arbitrary<readonly OpenStopCheck[]> = fc.oneof(
  fc.uniqueArray(fc.record({ check: fc.constantFrom(...OPENABLE_CHECKS), standing: standingArb }), { selector: ({ check }) => check }),
  standingArb.map((standing): readonly OpenStopCheck[] => [{ check: "all", standing }]),
);

/** `count` holds, counted one by one as the store does. */
const heldTimes = (count: number): HoldCount => Array.from({ length: count }).reduce<HoldCount>(oneMoreHold, NO_HOLDS);

describe("a hold count", () => {
  it("counts up from none, and what it counted can always be read back", () => {
    expect([heldTimes(0), heldTimes(3)]).toEqual([0, 3]);
    const largest = parseHoldCount(Number.MAX_SAFE_INTEGER);
    if (largest === null) throw new Error("the largest safe integer is a count");
    expect(parseHoldCount(oneMoreHold(largest))).toBe(largest);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1", null])("is not %s", (raw) => expect(parseHoldCount(raw)).toBeNull());
});

describe("the record", () => {
  it("property: what is written for an attempt is read back for it, and for no other", () => {
    fc.assert(fc.property(openArb, fc.nat(9).map(heldTimes), (open, holds) => {
      const raw: unknown = JSON.parse(openStopChecksJson(ATTEMPT, { open, holds }));
      expect(parseOpenStopChecks(raw, ATTEMPT)).toEqual(success({ open, holds }));
      expect(parseOpenStopChecks(raw, attemptDigest("b"))).toEqual(failure("the record is another attempt's"));
    }));
  });

  const RECORD = { schemaVersion: 1, kind: "loom-open-stop-checks", attempt: ATTEMPT, open: [] };
  const FAILED = (check: OpenStopCheckName) => ({ check, standing: { kind: "failed" } });
  const entry = (check: unknown, standing: unknown) => ({ ...RECORD, open: [{ check, standing }] });
  it.each<[string, unknown, string]>([
    ["no object", [], "the record must be an object"],
    ["an extra key", { ...RECORD, note: "" }, "the record"],
    ["another version", { ...RECORD, schemaVersion: 2 }, "must be a version 1 loom-open-stop-checks"],
    ["another kind", { ...RECORD, kind: "loom-other" }, "must be a version 1 loom-open-stop-checks"],
    ["no list", { ...RECORD, open: {} }, "the record's open must be an array"],
    ["a hold count that is no number", { ...RECORD, holds: "2" }, "the record's holds must be a positive integer"],
    ["a hold count of none, which is left out", { ...RECORD, holds: 0 }, "the record's holds must be a positive integer"],
    ["a broken hold count", { ...RECORD, holds: 1.5 }, "the record's holds must be a positive integer"],
    ["an entry that is no object", { ...RECORD, open: ["affected"] }, "open[0] must be an object"],
    ["an entry with an extra key", { ...RECORD, open: [{ check: "affected", standing: { kind: "failed" }, at: 1 }] }, "open[0]"],
    ["the lint check, which its settlement answers", entry("lint", { kind: "failed" }), "open[0].check must be one of acceptance, affected, mutation, owner, all"],
    ["a standing that is no object", entry("affected", "failed"), "open[0].standing must be an object"],
    ["an unknown standing", entry("affected", { kind: "passed" }), 'open[0].standing.kind must be "undecided" or "failed"'],
    ["a failed standing with a reason", entry("affected", { kind: "failed", reason: "x" }), "open[0].standing"],
    ["an undecided standing with none", entry("affected", { kind: "undecided" }), "open[0].standing"],
    ["an undecided standing with an extra key", entry("affected", { kind: "undecided", reason: "x", at: 1 }), "open[0].standing has unknown key(s) at"],
    ["a reason that is no text", entry("affected", { kind: "undecided", reason: 1 }), "open[0].standing.reason must be a string"],
    ["one check twice", { ...RECORD, open: [FAILED("affected"), FAILED("owner"), FAILED("affected")] }, "the record names affected twice"],
    ["a stop that crashed as a whole beside a single check", { ...RECORD, open: [FAILED("affected"), FAILED("all")] }, "the record names all beside single checks"],
  ])("refuses %s", (_label, raw, message) => {
    expect(parseOpenStopChecks(raw, ATTEMPT)).toEqual({ ok: false, error: expect.stringContaining(message) });
  });
});

describe("which results leave a check open", () => {
  it.each<[string, Parameters<typeof findingStanding>[0], OpenStanding | null]>([
    ["a pass", { kind: "passed" }, null],
    ["findings another Task answers", { kind: "reported", reason: "only the matrix test answers this" }, null],
    ["a run that did not decide", { kind: "undecided", reason: "the baseline is red" }, undecided("the baseline is red")],
    ["a check that never ran", { kind: "failing", cause: { kind: "not-run" } }, undecided("it never ran")],
    ["a check over other bytes", { kind: "failing", cause: { kind: "stale" } }, undecided("files it covers changed after it ran")],
    ["survivors", { kind: "failing", cause: { kind: "survivors", survivors: [SURVIVOR] } }, STILL_FAILED],
    ["owner findings", { kind: "failing", cause: { kind: "findings", findings: [MISSING_SIBLING], noted: [] } }, STILL_FAILED],
  ])("%s", (_label, finding, standing) => expect(findingStanding(finding)).toEqual(standing));

  it("an affected-check note is open for every cause that kept the tests from an answer, and for no other", () => {
    expect(AFFECTED_NOTE_LEAVES_OPEN).toEqual({
      "no-changed-files": false, "zero-tests": false, "acceptance-red-excused": false, "only-unreached-test-support": false,
      "other-toolchain": true, "test-support-tests-outside-cwd": true, "timed-out": true, "killed": true, "no-readable-report": true, "failed-exit": true, "start-failed": true,
      "did-not-complete": true, "budget-exhausted": true, "cap-reached": true, "counter-unreadable": true, "command-refused": true,
      "lock-held": true, "repository-unavailable": true, "crashed": true,
    });
  });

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
    const never = taskFixture(task("T1", 1, ["src/a.ts"]));
    expect(latestAttemptOf({}, { ...never, ...both })).toEqual({ attempt: held.active_implementation_attempt?.authorityDigest, reachable: true });
    expect(latestAttemptOf({}, { ...never, implementation_attempt_history: settled })).toEqual({ attempt: settled[1]?.authorityDigest, reachable: true });
    expect(latestAttemptOf({}, never)).toBeNull();
  });

  it("reaches an isolated attempt in flight or installed, and every attempt of a shared tree", () => {
    const isolated = { ...graphFixture([]), verification_manifest: frozenDocument({ attemptWorktrees: { use: "on", ignoredFiles: [] } }) };
    const installed = { ...settled[0], transition: "implemented" };
    const row = (id: string, ...history: readonly object[]) =>
      ({ ...taskFixture(task(id, 1, [`src/${id}.ts`])), implementation_attempt_history: history }) as unknown as Task;
    const tasks = [row("T1", ...settled), { ...row("T2", ...settled), ...held }, row("T3", installed), row("T4", installed, ...settled)];
    const reachable = (graph: TaskGraph) => tasksWithOpenChecks({ ...graph, tasks }).map((attempted) => attempted.reachable);
    expect(reachable(isolated)).toEqual([false, true, true, false]);
    expect(reachable(graphFixture([]))).toEqual([true, true, true, true]);
  });

  it("lists attempted Tasks of the current execute Wave that its Wave Gate has not completed", () => {
    const row = (id: string, wave: number, status: "pending" | "completed" = "pending"): Task =>
      ({ ...taskFixture({ ...task(id, wave, [`src/${id}.ts`]), status }), implementation_attempt_history: settled });
    const graph: TaskGraph = {
      ...graphFixture([row("T1", 1), row("T2", 2), taskFixture(task("T3", 1, ["src/T3.ts"])), row("T4", 1, "completed")]),
      current_wave: 1,
    };
    expect(tasksWithOpenChecks(graph)).toEqual([{ taskId: "T1", attempt: settled[1]?.authorityDigest, reachable: true }]);
    expect(tasksWithOpenChecks({ ...graph, current_phase: "decompose" })).toEqual([]);
  });
});

describe("the status report", () => {
  const left = (open: readonly OpenStopCheck[], holds = 0) => success({ open, holds: heldTimes(holds) });

  it("names each open check with what still answers it, and each record it could not read", () => {
    const report = openStopChecksReport([
      { taskId: "T1", reachable: true, kept: left(OPENABLE_CHECKS.map((check) => ({ check, standing: check === "affected" ? STILL_FAILED : undecided("why") }))) },
      { taskId: "T2", reachable: true, kept: left([]) },
      { taskId: "T3", reachable: true, kept: failure("EACCES") },
      { taskId: "T4", reachable: true, kept: left([{ check: "all", standing: undecided("why") }]) },
    ], COMMANDS);
    expect(report).toMatchObject({ kind: "observed", tasks: [{ taskId: "T1" }, { taskId: "T4" }], unreadable: [{ taskId: "T3", reason: "EACCES" }] });
    expect(renderOpenStopChecks(report)).toEqual([
      "- openStopChecks (never blocking):",
      "  - T1 acceptance tests: undecided, why — the Wave Gate runs these tests",
      "  - T1 affected tests: failed — only the Wave's own checks can still run these tests",
      `  - T1 Task mutation check: undecided, why — nothing later decides it; run ${COMMANDS.mutationCheck("T1")}`,
      `  - T1 Task owner check: undecided, why — the Wave Gate verifies it; to know now, run ${COMMANDS.ownerCheck("T1")}`,
      "  - T4 stop checks: undecided, why — the Wave Gate still judges the Task",
      "  - T3: its record cannot be read (EACCES)",
    ]);
  });

  it("counts the stops that held an agent, and says whether its last one left a check open", () => {
    const report = openStopChecksReport([
      { taskId: "T1", reachable: true, kept: left([], 2) },
      { taskId: "T2", reachable: true, kept: left([{ check: "affected", standing: STILL_FAILED }], 1) },
      { taskId: "T3", reachable: true, kept: left([]) },
    ], COMMANDS);
    expect(report).toMatchObject({ held: [{ taskId: "T1", holds: 2, leftOpen: false }, { taskId: "T2", holds: 1, leftOpen: true }] });
    expect(renderOpenStopChecks(report)).toEqual([
      "- openStopChecks (never blocking):",
      "  - T2 affected tests: failed — only the Wave's own checks can still run these tests",
      "  - T1: its stops were held 2 time(s), and none of these checks is open now",
      "  - T2: its stops were held 1 time(s), and what is listed above is still open",
    ]);
  });

  it("names no command for an attempt whose files no check can read any more", () => {
    const kept = left(OPENABLE_CHECKS.map((check) => ({ check, standing: STILL_FAILED })));
    const gone = "that attempt's files were never installed; the Task's next attempt is checked anew";
    expect(renderOpenStopChecks(openStopChecksReport([{ taskId: "T1", reachable: false, kept }], COMMANDS)).slice(1)).toEqual([
      "  - T1 acceptance tests: failed — the Wave Gate runs these tests",
      "  - T1 affected tests: failed — only the Wave's own checks can still run these tests",
      `  - T1 Task mutation check: failed — ${gone}`,
      `  - T1 Task owner check: failed — ${gone}`,
    ]);
  });

  it("says so when nothing is open, and when it was not observed", () => {
    expect(renderOpenStopChecks(openStopChecksReport([], COMMANDS))).toEqual(["- openStopChecks: none"]);
    expect(renderOpenStopChecks(openStopChecksNotObserved("no graph"))).toEqual(["- openStopChecks: not observed (no graph)"]);
  });
});
