/** The lines an operator follows a running completion suite by (loom#257). */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { boundedFailureMessage, type AuthorizedWaveCompletionSuite, type CompletionCheckId } from "../../src/core/completion-suite";
import { parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { parseReviewPath } from "../../src/core/review-path";
import { authorizeWaveCompletionSuite } from "../../src/core/verification-manifest";
import { suiteProgressLine, type SuiteCheckEnd, type SuiteProgress } from "../../src/core/wave-suite-progress";
import { digest } from "../fixtures/acceptance-fixtures";
import { frozenDocument } from "../fixtures/manifest-documents";
import { present, value } from "../fixtures/parse-result";
import { activeWaveGateFixture } from "../fixtures/task-lifecycle";

const OWNER = "loom:owner-verification";
const START = Date.UTC(2026, 11, 27, 3, 11, 4);

/** A suite of the lint, owner verification and `projects`. */
function suiteOf(projects: readonly string[]): AuthorizedWaveCompletionSuite {
  const manifest = frozenDocument({ checks: projects.map((id) =>
    ({ id, scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 625_000, report: { kind: "not-required" } })) });
  const active = activeWaveGateFixture({ runId: "run.gate", wave: 1, authorityDigest: digest("a") });
  return value(authorizeWaveCompletionSuite(manifest, active, digest("b"), { obligationsDigest: digest("c"), owed: [] }, []));
}

const idOf = (suite: AuthorizedWaveCompletionSuite, id: string): CompletionCheckId =>
  present(id, suite.checks.find(({ checkId }) => checkId === id)).checkId;

const lineOf = (id: string, progress: SuiteProgress) => {
  const suite = suiteOf(["project:slow"]);
  return suiteProgressLine(suite, idOf(suite, id), progress, START);
};

describe("a progress line", () => {
  it("names the check, its place among those that run, its time limit and the time", () => {
    expect(lineOf("project:slow", { kind: "wave-suite-check-started" })).toBe('{"kind":"wave-suite-check-started","at":"2026-12-27T03:11:04.000Z",' +
      '"runId":"run.gate","check":"project:slow","position":"2 of 3","timeLimitMs":625000}');
  });

  it("gives no time limit for a check of the engine, and puts owner verification last, as it runs", () => {
    expect(lineOf(OWNER, { kind: "wave-suite-check-started" })).toBe('{"kind":"wave-suite-check-started","at":"2026-12-27T03:11:04.000Z",' +
      '"runId":"run.gate","check":"loom:owner-verification","position":"3 of 3"}');
  });

  it("names the run whose pass answers a check", () => {
    const reusedFrom = value(parseOrchestrationRunId("run.earlier"));
    expect(JSON.parse(lineOf("project:slow", { kind: "wave-suite-check-reused", reusedFrom }))).toMatchObject({ kind: "wave-suite-check-reused", reusedFrom: "run.earlier" });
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
    expect(JSON.parse(lineOf("project:slow", { kind: "wave-suite-check-ended", end: end(), durationMs: 618_000 })))
      .toMatchObject({ kind: "wave-suite-check-ended", outcome, durationMs: 618_000 });
  });

  it("is one line, and the checks of any suite have each their own position", () => {
    const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/u), { maxLength: 6 });
    fc.assert(fc.property(names, fc.string(), (projects, reason) => {
      const suite = suiteOf(projects.map((name) => `project:${name}`));
      const lines = suite.checks.map(({ checkId }) =>
        suiteProgressLine(suite, checkId, { kind: "wave-suite-check-ended", end: { kind: "no-outcome", reason }, durationMs: 1 }, START));
      expect(lines.filter((line) => /[\r\n]/u.test(line))).toEqual([]);
      const total = projects.length + 2;
      const positions = lines.map((line) => (JSON.parse(line) as { position: string }).position);
      expect(new Set(positions)).toEqual(new Set(Array.from({ length: total }, (_none, index) => `${index + 1} of ${total}`)));
    }));
  });
});
