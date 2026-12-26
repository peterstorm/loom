/**
 * Which completion checks a suite answers from an earlier run (ADR-0192): when
 * a recorded pass still answers its check, what a suite leaves recorded, and the stored form.
 */

import { describe, expect, it } from "vitest";
import {
  answeredResults,
  parseCompletionCheckPasses,
  passesAfter,
  pathsLeftOut,
  reusableChecks,
  type CheckInput,
  type JudgedSuite,
} from "../../src/core/completion-check-passes";
import {
  createAuthorizedWaveCompletionSuite,
  parseCompletionCheckId,
  parseCompletionCheckResult,
  type CompletionCheckResult,
  type CompletionSuiteEvaluation,
} from "../../src/core/completion-suite";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { evaluateAsRecorded, greenCompletionSuiteResult } from "../fixtures/completion-suite-evaluation";
import { narrowed, present, value } from "../fixtures/parse-result";

const digestOf = (letter: string) => value(parseArtifactDigest(letter.repeat(64)));
const REPORT = ".loom/completion-reports/slow.xml";
const RUN = value(parseOrchestrationRunId("run.wave-1-second"));
const EARLIER = value(parseOrchestrationRunId("run.wave-1-first"));

const command = (checkId: string, overrides: object = {}) => ({
  kind: "project-command", checkId, scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 1000,
  reportPolicy: { kind: "not-required" }, ...overrides,
});
const SLOW = { reportPolicy: { kind: "required-file", path: REPORT }, unaffectedBy: ["docs", "*.md"] };
const suiteOf = (slow: object = {}) => value(createAuthorizedWaveCompletionSuite({
  runId: RUN, wave: 1, revision: 0, authorityDigest: digestOf("a"), manifestDigest: digestOf("b"), workspaceDigest: digestOf("c"),
  checks: [
    { kind: "engine-full-tier-lint", checkId: "loom:full-tier-lint", scope: "wave", reportPolicy: { kind: "not-required" } },
    command("project:plain"),
    command("project:quiet", { unaffectedBy: ["docs"] }),
    command("project:slow", { ...SLOW, ...slow }),
  ],
}));

const SUITE = suiteOf();
const [QUIET, SLOW_CHECK] = reusableChecks(SUITE);
const quiet: CheckInput = { check: present("the quiet check", QUIET), inputDigest: digestOf("d") };
const slow: CheckInput = { check: present("the slow check", SLOW_CHECK), inputDigest: digestOf("e") };

const passed = (checkId: string, report: object = { kind: "not-required" }, overrides: object = {}): CompletionCheckResult =>
  value(parseCompletionCheckResult({
    checkId, scope: "wave", outcome: { kind: "observed", exitCode: 0, timedOut: false, signal: null, report }, ...overrides,
  }));
const PRODUCED = { kind: "produced", path: REPORT, digest: digestOf("f"), byteLength: 3 };
const ACCEPTED = narrowed("a green suite", evaluateAsRecorded(SUITE, greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 })),
  (evaluation): evaluation is Extract<CompletionSuiteEvaluation, { kind: "accepted" }> => evaluation.kind === "accepted");

const judged = (overrides: Partial<JudgedSuite> = {}): JudgedSuite => ({
  runId: RUN, inputs: [quiet, slow], results: [passed("project:quiet"), passed("project:slow", PRODUCED)],
  evaluation: ACCEPTED, classLevel: [], ...overrides,
});
const recorded = (suite: JudgedSuite) => passesAfter(suite).map(({ checkId }) => checkId);
const BOTH = passesAfter(judged());

describe("which checks can be reused, and what they read", () => {
  it("offers only the project checks that declare what cannot affect them", () => {
    expect(reusableChecks(SUITE).map(({ checkId }) => checkId)).toEqual(["project:quiet", "project:slow"]);
  });
  it("leaves out the declared paths, but never an acceptance file", () => {
    const leftOut = pathsLeftOut(slow.check, ["docs/payload.acceptance.test.ts"]);
    expect(["docs/guide.md", "src/notes.md", "src/a.ts", "docs/payload.acceptance.test.ts"].map(leftOut)).toEqual([true, true, false, false]);
  });
});

describe("answeredResults: the checks a suite need not run", () => {
  const REPORTS: ReadonlyMap<string, string> = new Map([[REPORT, digestOf("f")]]);
  const answered = (inputs: readonly CheckInput[], reports = REPORTS, passes = BOTH) => answeredResults(passes, inputs, reports).map(({ checkId }) => checkId);

  it("answers a check whose command, input and report are what they were, as a clean result naming the run that earned it", () => {
    const results = answeredResults(BOTH, [quiet, slow], REPORTS);
    expect(results).toEqual([passed("project:quiet", undefined, { reusedFrom: RUN }), passed("project:slow", PRODUCED, { reusedFrom: RUN })]);
    const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
    const checks = (green.checks as CompletionCheckResult[]).map((check) => results.find(({ checkId }) => checkId === check.checkId) ?? check);
    expect(evaluateAsRecorded(SUITE, { ...green, checks })).toMatchObject({ kind: "accepted", receipt: { checks: expect.arrayContaining([...results]) } });
  });
  it.each<[string, () => readonly string[]]>([
    ["other input", () => answered([{ ...slow, inputDigest: digestOf("0") }])],
    ["another command", () => answered([{ ...slow, check: present("the changed check", reusableChecks(suiteOf({ args: ["run", "test"] }))[1]) }])],
    ["another report on disk", () => answered([slow], new Map([[REPORT, digestOf("0")]]))],
    ["no report on disk", () => answered([slow], new Map())],
    ["no recorded pass", () => answered([slow], REPORTS, BOTH.slice(0, 1))],
    ["a check the suite does not ask about", () => answered([], REPORTS)],
  ])("does not answer %s", (_label, results) => {
    expect(results()).toEqual([]);
  });

  it.each([
    ["a failed run", { exitCode: 1 }],
    ["a run without its report", { report: { kind: "missing", path: REPORT } }],
  ])("a result reused from %s does not parse", (_label, outcome) => {
    const clean = passed("project:slow", PRODUCED, { reusedFrom: RUN });
    const parsed = parseCompletionCheckResult({ ...clean, outcome: { ...clean.outcome, ...outcome } });
    expect(parsed.ok ? "" : parsed.error.errors.join("; ")).toBe("result.reusedFrom is recorded only on a clean pass");
  });
  it("a result reused from no run id does not parse", () => {
    expect(parseCompletionCheckResult({ ...passed("project:slow", PRODUCED), reusedFrom: "" })).toMatchObject({ ok: false });
  });
  it.each(["loom:full-tier-lint", "project:plain"])("is refused by the suite for %s, which declares nothing", (checkId) => {
    const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
    const checks = (green.checks as CompletionCheckResult[]).map((check) => check.checkId === checkId ? { ...check, reusedFrom: RUN } : check);
    expect(evaluateAsRecorded(SUITE, { ...green, checks })).toEqual({
      kind: "rejected", cause: "authority", authorityFailures: [{ kind: "unauthorized-reuse", checkId }],
    });
  });
});

describe("passesAfter: what a suite leaves recorded", () => {
  it("records each reusable check's clean pass, and keeps the run that earned a reused one", () => {
    expect(BOTH).toEqual([
      expect.objectContaining({ checkId: "project:quiet", inputDigest: digestOf("d"), runId: RUN, report: { kind: "not-required" } }),
      expect.objectContaining({ checkId: "project:slow", inputDigest: digestOf("e"), runId: RUN, report: PRODUCED }),
    ]);
    const [again] = passesAfter(judged({ inputs: [slow], results: [passed("project:slow", PRODUCED, { reusedFrom: EARLIER })] }));
    expect(again?.runId).toBe(EARLIER);
  });
  it.each<[string, object]>([
    ["exited non-zero", { exitCode: 1 }],
    ["timed out", { timedOut: true }],
    ["was killed", { signal: "SIGKILL" }],
    ["left no report", { report: { kind: "missing", path: REPORT } }],
  ])("records nothing for a check that %s", (_label, outcome) => {
    const failed = passed("project:slow", PRODUCED, { outcome: { kind: "observed", exitCode: 0, timedOut: false, signal: null, report: PRODUCED, ...outcome } });
    expect(recorded(judged({ results: [passed("project:quiet"), failed] }))).toEqual(["project:quiet"]);
  });
  it("records nothing for a check without a result", () => {
    expect(recorded(judged({ results: [passed("project:slow", PRODUCED)] }))).toEqual(["project:slow"]);
  });

  const plain = value(parseCompletionCheckId("project:plain"));
  it.each<[string, CompletionSuiteEvaluation, readonly string[]]>([
    ["another check failed", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [{ kind: "non-zero-exit", checkId: plain, exitCode: 1 }] }, ["project:quiet", "project:slow"]],
    ["the check itself failed", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [{ kind: "timed-out", checkId: quiet.check.checkId }] }, ["project:slow"]],
    ["the check could not be observed", { kind: "rejected", cause: "infrastructure", ownerUndecided: null, semanticFailures: [],
      infrastructureFailures: [{ kind: "incomplete-process-observation", checkId: slow.check.checkId }] }, ["project:quiet"]],
    ["acceptance was rejected, whichever check it names", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [{ kind: "acceptance-rejected", checkId: plain, failures: [{ kind: "acceptance-unobservable", contract: "CT-1", reason: "no report" }] }] }, ["project:quiet"]],
    ["the result was not the authorized one", { kind: "rejected", cause: "authority",
      authorityFailures: [{ kind: "acceptance-expectation-mismatch" }] }, []],
  ])("when %s", (_label, evaluation, expected) => {
    expect(recorded(judged({ evaluation }))).toEqual(expected);
  });
  it("forgets a check whose report holds a class-level error, even in an accepted suite", () => {
    const classLevel = [{ kind: "class-level-error" as const, checkId: slow.check.checkId, errors: [{ file: "com.acme.ReaderIT", exception: "no container" }] as const }];
    expect(recorded(judged({ classLevel }))).toEqual(["project:quiet"]);
  });
});

describe("parseCompletionCheckPasses", () => {
  const stored: readonly unknown[] = JSON.parse(JSON.stringify(BOTH));
  const slowWith = (overrides: object) => [{ ...(stored[1] as object), ...overrides }];
  it("reads back what was recorded", () => {
    expect(value(parseCompletionCheckPasses(stored))).toEqual(BOTH);
  });
  it.each<[string, unknown, string]>([
    ["no list", {}, "completion_check_passes must be an array when present"],
    ["a pass that is no object", [1], "completion_check_passes[0]"],
    ["an unknown field", slowWith({ note: "x" }), "note"],
    ["a malformed check id", slowWith({ checkId: "" }), "completion_check_passes[0].checkId"],
    ["a malformed check digest", slowWith({ checkDigest: "x" }), "completion_check_passes[0].checkDigest: "],
    ["a malformed input digest", slowWith({ inputDigest: "x" }), "completion_check_passes[0].inputDigest: "],
    ["a malformed run id", slowWith({ runId: "" }), "completion_check_passes[0].runId: "],
    ["a malformed report", slowWith({ report: {} }), "completion_check_passes[0].report"],
    ["a report no pass has", slowWith({ report: { kind: "missing", path: REPORT } }), "completion_check_passes[0].report is not the report of a pass"],
    ["two passes of one check", [stored[1], stored[1]], "completion_check_passes records project:slow more than once"],
  ])("refuses %s", (_label, raw, error) => {
    const parsed = parseCompletionCheckPasses(raw);
    expect(parsed.ok ? "" : parsed.error).toContain(error);
  });
});
