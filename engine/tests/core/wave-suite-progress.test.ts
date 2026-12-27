/** The order a completion suite runs in, and the lines an operator follows it by (loom#257). */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { boundedFailureMessage } from "../../src/core/completion-suite";
import { parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { parseReviewPath } from "../../src/core/review-path";
import { authorizeWaveCompletionSuite } from "../../src/core/verification-manifest";
import { suiteProgressLine, suiteSteps, type SuiteCheckEnd, type SuiteProgress, type SuiteStep } from "../../src/core/wave-suite-progress";
import { digest } from "../fixtures/acceptance-fixtures";
import { frozenDocument } from "../fixtures/manifest-documents";
import { present, value } from "../fixtures/parse-result";
import { activeWaveGateFixture } from "../fixtures/task-lifecycle";

const LINT = "loom:full-tier-lint";
const OWNER = "loom:owner-verification";
const START = Date.UTC(2026, 11, 27, 3, 11, 4);

/** The steps of a suite of the lint, `projects` and, unless told otherwise, owner verification. */
function stepsOf(projects: readonly string[], ownerVerification = true) {
  const manifest = frozenDocument({ checks: projects.map((id) =>
    ({ id, scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 625_000, report: { kind: "not-required" } })) });
  const active = activeWaveGateFixture({ runId: "run.gate", wave: 1, authorityDigest: digest("a") });
  const owner = ownerVerification ? { obligationsDigest: digest("c"), owed: [] } : null;
  return suiteSteps(value(authorizeWaveCompletionSuite(manifest, active, digest("b"), owner, [])));
}

const inOrder = ({ lint, projects, owner }: ReturnType<typeof suiteSteps>): readonly SuiteStep[] =>
  [lint, ...projects, ...(owner === null ? [] : [owner])];
const places = (steps: ReturnType<typeof suiteSteps>) => inOrder(steps).map(({ checkId, position }) => [checkId, position]);

describe("the order a suite runs in", () => {
  it("is the lint, the manifest's checks, then owner verification, also for a check whose id sorts before the lint's", () => {
    expect(places(stepsOf(["project:slow", "build"]))).toEqual([
      [LINT, "1 of 4"], ["build", "2 of 4"], ["project:slow", "3 of 4"], [OWNER, "4 of 4"],
    ]);
  });

  it("ends with the manifest's checks when the suite authorizes no owner verification", () => {
    expect(places(stepsOf(["build"], false))).toEqual([[LINT, "1 of 2"], ["build", "2 of 2"]]);
  });

  it("hands each step the check it runs", () => {
    const { projects, owner } = stepsOf(["build", "project:slow"]);
    expect(projects.map(({ check }) => check.checkId)).toEqual(["build", "project:slow"]);
    expect(owner?.check.kind).toBe("engine-owner-verification");
  });

  it("gives the checks of any suite the places 1 to N, in the order they run", () => {
    const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/u), { maxLength: 6 });
    fc.assert(fc.property(names, fc.boolean(), (projects, ownerVerification) => {
      const steps = inOrder(stepsOf(projects, ownerVerification));
      expect(steps.map(({ position }) => position)).toEqual(steps.map((_step, index) => `${index + 1} of ${steps.length}`));
      expect(new Set(steps.map(({ checkId }) => checkId))).toEqual(new Set([LINT, ...projects, ...(ownerVerification ? [OWNER] : [])]));
    }));
  });
});

describe("a progress line", () => {
  const slow = () => present("the slow check", stepsOf(["project:slow"]).projects[0]);
  const lineOf = (step: SuiteStep, progress: SuiteProgress) => suiteProgressLine(step, progress, START);

  it("names the check, its place among those that run, its time limit and the time", () => {
    expect(lineOf(slow(), { kind: "wave-suite-check-started" })).toBe('{"kind":"wave-suite-check-started","at":"2026-12-27T03:11:04.000Z",' +
      '"runId":"run.gate","check":"project:slow","position":"2 of 3","timeLimitMs":625000}');
  });

  it("gives no time limit for a check of the engine", () => {
    const { lint, owner } = stepsOf([]);
    const start = '{"kind":"wave-suite-check-started","at":"2026-12-27T03:11:04.000Z","runId":"run.gate",';
    expect(lineOf(lint, { kind: "wave-suite-check-started" })).toBe(`${start}"check":"${LINT}","position":"1 of 2"}`);
    expect(lineOf(present("owner verification", owner ?? undefined), { kind: "wave-suite-check-started" })).toBe(`${start}"check":"${OWNER}","position":"2 of 2"}`);
  });

  it("names the run whose pass answers a check", () => {
    const reusedFrom = value(parseOrchestrationRunId("run.earlier"));
    expect(JSON.parse(lineOf(slow(), { kind: "wave-suite-check-reused", reusedFrom }))).toMatchObject({ kind: "wave-suite-check-reused", reusedFrom: "run.earlier" });
  });

  const observed = { kind: "observed", exitCode: 0, timedOut: false, signal: null, report: { kind: "not-required" } } as const;
  const path = () => value(parseReviewPath(".loom/completion-reports/slow.xml"));
  const message = () => boundedFailureMessage("EACCES", "unreadable");
  it.each<[string, () => SuiteCheckEnd]>([
    ["exit 0", () => observed],
    ["exit 0", () => ({ ...observed, report: { kind: "produced", path: path(), digest: digest("d"), byteLength: 1 } })],
    ["exit 3", () => ({ ...observed, exitCode: 3 })],
    ["exit 0, report missing", () => ({ ...observed, report: { kind: "missing", path: path() } })],
    ["exit 0, report unreadable", () => ({ ...observed, report: { kind: "unreadable", path: path(), message: message() } })],
    ["stopped at its time limit", () => ({ ...observed, exitCode: null, timedOut: true, signal: "SIGTERM" })],
    ["ended by SIGKILL", () => ({ ...observed, exitCode: null, signal: "SIGKILL" })],
    ["undecided: no exit code", () => ({ ...observed, exitCode: null })],
    ["undecided: spawn-failed", () => ({ kind: "spawn-failed", message: message() })],
    ["undecided: memory-exhausted", () => ({ kind: "no-outcome", reason: "memory-exhausted" })],
  ])("says how a check ended: %s", (outcome, end) => {
    expect(JSON.parse(lineOf(slow(), { kind: "wave-suite-check-ended", end: end(), durationMs: 618_000 })))
      .toMatchObject({ kind: "wave-suite-check-ended", outcome, durationMs: 618_000 });
  });

  const noteOf = (step: SuiteStep, end: SuiteCheckEnd, durationMs: number): unknown =>
    JSON.parse(lineOf(step, { kind: "wave-suite-check-ended", end, durationMs })).note;

  it("says that a check that took nine tenths of its limit or more has little room", () => {
    expect(noteOf(slow(), observed, 562_500)).toBe("took 562500 ms of its limit of 625000 ms, so a busier machine may stop it: " +
      "the user can raise the limit for the Waves after this one (raise-time-limit, docs/reference/recovery.md)");
    expect(noteOf(slow(), { ...observed, exitCode: 3 }, 618_000)).toContain("took 618000 ms");
    expect(noteOf(slow(), observed, 562_499)).toBeUndefined();
  });

  it("says nothing of room when the limit or a signal stopped the check, when it has no outcome, or when it has no limit", () => {
    expect(noteOf(slow(), { ...observed, exitCode: null, timedOut: true, signal: "SIGTERM" }, 625_100)).toBeUndefined();
    expect(noteOf(slow(), { ...observed, exitCode: 1, timedOut: true }, 625_100)).toBeUndefined();
    expect(noteOf(slow(), { ...observed, exitCode: null, signal: "SIGKILL" }, 618_000)).toBeUndefined();
    expect(noteOf(slow(), { kind: "no-outcome", reason: "memory-exhausted" }, 625_000)).toBeUndefined();
    expect(noteOf(stepsOf([]).lint, observed, 625_000)).toBeUndefined();
  });

  it("is one line for any exit code, duration and time, and never throws", () => {
    fc.assert(fc.property(fc.integer(), fc.maxSafeNat(), fc.date({ noInvalidDate: true }), (exitCode, durationMs, at) => {
      const line = suiteProgressLine(slow(), { kind: "wave-suite-check-ended", end: { ...observed, exitCode }, durationMs }, at.getTime());
      expect(line).not.toMatch(/[\r\n]/u);
      expect(JSON.parse(line)).toMatchObject({ at: at.toISOString(), outcome: `exit ${exitCode}`, durationMs });
    }));
  });
});
