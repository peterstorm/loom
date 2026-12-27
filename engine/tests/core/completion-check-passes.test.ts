/**
 * Which completion checks a suite answers from an earlier run (ADR-0194): when
 * a recorded pass still answers its check, what a suite leaves recorded, and the stored form.
 */

import { describe, expect, it } from "vitest";
import {
  answeredResults,
  checkInputs,
  overtakenChecks,
  parseCompletionCheckPasses,
  passesAfter,
  type CheckInput,
  type JudgedSuite,
} from "../../src/core/completion-check-passes";
import {
  createAuthorizedWaveCompletionSuite,
  parseAcceptedWaveCompletionReceipt,
  parseCompletionCheckId,
  parseCompletionCheckResult,
  type CompletionCheckResult,
  type CompletionSemanticFailure,
  type CompletionSuiteEvaluation,
  type SuiteAcceptance,
} from "../../src/core/completion-suite";
import { parseArtifactDigest, parseOrchestrationRunId } from "../../src/core/orchestration-contract";
import { evaluateAsRecorded, greenCompletionSuiteResult } from "../fixtures/completion-suite-evaluation";
import { present, value } from "../fixtures/parse-result";
import type { AcceptanceContract } from "../../src/core/acceptance-contract";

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
/** The input of one of `suite`'s checks, with `inputDigest` as the digest of what it reads. */
const inputOf = (checkId: string, inputDigest: ReturnType<typeof digestOf>, suite = SUITE): CheckInput =>
  present(checkId, checkInputs(suite, [], () => inputDigest).find(({ check }) => check.checkId === checkId));
const quiet = inputOf("project:quiet", digestOf("d"));
const slow = inputOf("project:slow", digestOf("e"));

const passed = (checkId: string, report: object = { kind: "not-required" }, overrides: object = {}): CompletionCheckResult =>
  value(parseCompletionCheckResult({
    checkId, scope: "wave", outcome: { kind: "observed", exitCode: 0, timedOut: false, signal: null, report }, ...overrides,
  }));
const PRODUCED = { kind: "produced", path: REPORT, digest: digestOf("f"), byteLength: 3 };
const GREEN_SUITE = evaluateAsRecorded(SUITE, greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 }));

const judged = (overrides: Partial<JudgedSuite> = {}): JudgedSuite => ({
  runId: RUN, inputs: [quiet, slow], results: [passed("project:quiet"), passed("project:slow", PRODUCED)],
  evaluation: GREEN_SUITE, classLevel: [], ...overrides,
});
const recorded = (suite: JudgedSuite) => passesAfter(suite).map(({ checkId }) => checkId);
const BOTH = passesAfter(judged());

describe("which checks can be reused, and what they read", () => {
  it("offers only the project checks that declare what cannot affect them", () => {
    expect(checkInputs(SUITE, [], () => digestOf("d")).map(({ check }) => check.checkId)).toEqual(["project:quiet", "project:slow"]);
  });
  it("digests the workspace without the paths each declares, but never without a contract's file", () => {
    const contract: AcceptanceContract = {
      schemaVersion: 1, id: "CT-1", title: "Payload", statement: "One valid call wins.", contractTask: "T1",
      types: { kind: "none", reason: "no shared surface" }, acceptance: [{ path: "docs/payload.acceptance.test.ts", anchors: ["AS-001"] }],
      supportedDomain: null, revisions: [], freeze: { state: "awaiting-red" },
    };
    const paths = ["docs/guide.md", "src/notes.md", "src/a.ts", "docs/payload.acceptance.test.ts"];
    const leftOut: (readonly string[])[] = [];
    const inputs = checkInputs(SUITE, [contract], (leaveOut) => {
      leftOut.push(paths.filter(leaveOut));
      return digestOf(leftOut.length === 1 ? "d" : "e");
    });
    expect(leftOut).toEqual([["docs/guide.md"], ["docs/guide.md", "src/notes.md"]]);
    expect(inputs).toEqual([quiet, slow]);
  });
});

describe("answeredResults: the checks a suite need not run", () => {
  const REPORTS = new Map([[REPORT, digestOf("f")]]);
  const answered = (inputs: readonly CheckInput[], reports = REPORTS, passes = BOTH) => answeredResults(passes, inputs, reports).map(({ checkId }) => checkId);

  it("answers a check whose command, input and report are what they were, as a clean result naming the run that earned it", () => {
    const results = answeredResults(BOTH, [quiet, slow], REPORTS);
    expect(results).toEqual([passed("project:quiet", undefined, { reusedFrom: RUN }), passed("project:slow", PRODUCED, { reusedFrom: RUN })]);
    const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
    const checks = (green.checks as CompletionCheckResult[]).map((check) => results.find(({ checkId }) => checkId === check.checkId) ?? check);
    expect(evaluateAsRecorded(SUITE, { ...green, checks })).toMatchObject({ kind: "accepted", receipt: { checks: expect.arrayContaining([...results]) } });
  });
  it("keeps the run a reused answer names in the accepted receipt, whose parsed checks are all frozen", () => {
    const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
    const checks = (green.checks as CompletionCheckResult[]).map((check) => check.checkId === "project:slow" ? { ...check, reusedFrom: RUN } : check);
    const evaluated = evaluateAsRecorded(SUITE, { ...green, checks });
    if (evaluated.kind !== "accepted") throw new Error("the suite was rejected");
    const receipt = value(parseAcceptedWaveCompletionReceipt(JSON.parse(JSON.stringify(evaluated.receipt))));
    expect(receipt).toEqual(evaluated.receipt);
    expect(receipt.checks.map((check) => [check.checkId, "reusedFrom" in check && check.reusedFrom, Object.isFrozen(check), Object.isFrozen(check.outcome)])).toEqual([
      ["loom:full-tier-lint", false, true, true],
      ["project:plain", false, true, true],
      ["project:quiet", false, true, true],
      ["project:slow", RUN, true, true],
    ]);
  });
  it.each<[string, () => readonly string[]]>([
    ["other input", () => answered([{ ...slow, inputDigest: digestOf("0") }])],
    ["another command", () => answered([inputOf("project:slow", slow.inputDigest, suiteOf({ args: ["run", "test"] }))])],
    ["another report on disk", () => answered([slow], new Map([[REPORT, digestOf("0")]]))],
    ["no report on disk", () => answered([slow], new Map())],
    ["no recorded pass", () => answered([slow], REPORTS, BOTH.slice(0, 1))],
    ["a check the suite does not ask about", () => answered([], REPORTS)],
  ])("does not answer %s", (_label, results) => {
    expect(results()).toEqual([]);
  });

  it.each([
    ["is as it was written", REPORTS, []],
    ["was replaced", new Map([[REPORT, digestOf("0")]]), ["project:slow"]],
    ["was removed", new Map(), ["project:slow"]],
  ])("once the other checks ran, an answer whose report %s", (_label, reports, overtaken) => {
    expect(overtakenChecks(answeredResults(BOTH, [quiet, slow], REPORTS), reports)).toEqual(overtaken);
  });

  it.each([
    ["a failed run", { exitCode: 1 }],
    ["a run without its report", { report: { kind: "missing", path: REPORT } }],
  ])("a result reused from %s does not parse", (_label, outcome) => {
    const clean = passed("project:slow", PRODUCED, { reusedFrom: RUN });
    const parsed = parseCompletionCheckResult({ ...clean, outcome: { ...clean.outcome, ...outcome } });
    expect(parsed.ok ? "" : parsed.error.errors.join("; ")).toBe("result.reusedFrom is recorded only on a clean pass");
  });

  const EXECUTED = passed("project:slow", PRODUCED);
  const REUSED = passed("project:slow", PRODUCED, { reusedFrom: RUN });
  const BAD_ID = "result.checkId must be a non-empty canonical check id";
  const BAD_OUTCOME = "result.outcome.kind must be spawn-failed or observed";
  const BAD_RUN = 'result.reusedFrom: orchestration-run-id must be a non-empty canonical authority id; received ""';
  const NOT_CLEAN = "result.reusedFrom is recorded only on a clean pass";
  const BAD_SCOPE = "result.scope must be task or wave";
  it.each<[string, object, readonly string[]]>([
    ["an executed result with a malformed check id", { ...EXECUTED, checkId: "" }, [BAD_ID]],
    ["a reused result with a malformed check id", { ...REUSED, checkId: "" }, [BAD_ID]],
    ["an executed result with a malformed outcome", { ...EXECUTED, outcome: { kind: "other" } }, [BAD_OUTCOME]],
    ["a reused result with a malformed outcome", { ...REUSED, outcome: { kind: "other" } }, [BAD_OUTCOME]],
    ["an executed result with a wrong scope", { ...EXECUTED, scope: "run" }, [BAD_SCOPE]],
    ["a reused result with a wrong scope", { ...REUSED, scope: "run" }, [BAD_SCOPE]],
    ["a malformed run id", { ...REUSED, reusedFrom: "" }, [BAD_RUN]],
    ["every fault around a malformed outcome", { checkId: "", scope: "run", outcome: { kind: "other" }, reusedFrom: "" },
      [BAD_ID, BAD_OUTCOME, BAD_RUN, BAD_SCOPE]],
    ["every fault around a failed run", { checkId: "", scope: "run", outcome: { ...EXECUTED.outcome, exitCode: 1 }, reusedFrom: "" },
      [BAD_ID, BAD_RUN, NOT_CLEAN, BAD_SCOPE]],
  ])("reports exactly the faults of %s, in order", (_label, raw, errors) => {
    const parsed = parseCompletionCheckResult(raw);
    expect(parsed.ok ? [] : parsed.error.errors).toEqual(errors);
  });
  it.each<[string, CompletionCheckResult, readonly string[]]>([
    ["an executed result without a reusedFrom key", EXECUTED, ["checkId", "scope", "outcome"]],
    ["a reused result with its run last", REUSED, ["checkId", "scope", "outcome", "reusedFrom"]],
  ])("parses %s", (_label, result, keys) => {
    expect(Object.keys(result)).toEqual(keys);
  });
  it("parses a result of either scope", () => {
    expect(value(parseCompletionCheckResult({ ...EXECUTED, scope: "task" })).scope).toBe("task");
  });

  it.each(["loom:full-tier-lint", "project:plain"])("is refused by the suite for %s, which declares nothing", (checkId) => {
    const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
    const checks = (green.checks as CompletionCheckResult[]).map((check) => check.checkId === checkId ? { ...check, reusedFrom: RUN } : check);
    expect(evaluateAsRecorded(SUITE, { ...green, checks })).toEqual({
      kind: "rejected", cause: "authority", authorityFailures: [{ kind: "unauthorized-reuse", checkId }],
    });
  });
});

describe("a result the suite did not authorize", () => {
  const OTHER = { ...PRODUCED, path: ".loom/completion-reports/other.xml" };
  const green = greenCompletionSuiteResult(SUITE, { digest: digestOf("f"), byteLength: 3 });
  const greenChecks = green.checks as CompletionCheckResult[];
  const withCheck = (result: CompletionCheckResult) => greenChecks.map((check) => check.checkId === result.checkId ? result : check);

  it.each<[string, readonly CompletionCheckResult[], object]>([
    ["a check of Task scope", withCheck(passed("project:plain", undefined, { scope: "task" })),
      { kind: "wrong-check-scope", checkId: "project:plain", actualScope: "task" }],
    ["a surplus check besides the full roster", [...greenChecks, passed("project:surplus")],
      { kind: "surplus-check-results", checkIds: ["project:surplus"] }],
    ["a report at another path", withCheck(passed("project:slow", OTHER)),
      { kind: "report-policy-mismatch", checkId: "project:slow", expected: SLOW.reportPolicy, actual: OTHER }],
  ])("is rejected for %s, and for nothing else", (_label, checks, failure) => {
    expect(evaluateAsRecorded(SUITE, { ...green, checks })).toEqual({ kind: "rejected", cause: "authority", authorityFailures: [failure] });
  });

  const authorityFailuresOf = (checks: readonly CompletionCheckResult[]) => {
    const evaluated = evaluateAsRecorded(SUITE, { ...green, checks });
    return evaluated.kind === "rejected" && evaluated.cause === "authority" ? evaluated.authorityFailures : [];
  };
  const wrongInAll = passed("project:plain", OTHER, { scope: "task", reusedFrom: EARLIER });
  const FAULTS = [
    { kind: "wrong-check-scope", checkId: "project:plain", actualScope: "task" },
    { kind: "unauthorized-reuse", checkId: "project:plain" },
    { kind: "report-policy-mismatch", checkId: "project:plain", expected: { kind: "not-required" }, actual: OTHER },
  ];
  it("names the scope, then the reuse, then the report of a check wrong in all three", () => {
    expect(authorityFailuresOf(withCheck(wrongInAll))).toEqual(FAULTS);
  });
  it("names the missing, the surplus and the repeated checks before what is wrong with each check", () => {
    const surplus = passed("project:surplus", undefined, { scope: "task" });
    const withoutLint = withCheck(wrongInAll).filter(({ checkId }) => checkId !== "loom:full-tier-lint");
    expect(authorityFailuresOf([...withoutLint, passed("project:quiet", undefined, { scope: "task" }), surplus])).toEqual([
      { kind: "missing-check-results", checkIds: ["loom:full-tier-lint"] },
      { kind: "surplus-check-results", checkIds: ["project:surplus"] },
      { kind: "duplicate-check-results", checkIds: ["project:quiet"] },
      ...FAULTS,
      { kind: "wrong-check-scope", checkId: "project:quiet", actualScope: "task" },
    ]);
  });
  it.each<[string, readonly CompletionCheckResult[], readonly object[]]>([
    ["holds no check", [], []],
    ["holds only surplus checks", [passed("project:other"), passed("project:other")],
      [{ kind: "surplus-check-results", checkIds: ["project:other"] }, { kind: "duplicate-check-results", checkIds: ["project:other"] }]],
  ])("misses every authorized check when it %s", (_label, checks, others) => {
    expect(authorityFailuresOf(checks)).toEqual([
      { kind: "missing-check-results", checkIds: ["loom:full-tier-lint", "project:plain", "project:quiet", "project:slow"] }, ...others,
    ]);
  });
});

describe("passesAfter: what a suite leaves recorded", () => {
  it("takes a green suite as accepted", () => {
    expect(GREEN_SUITE.kind).toBe("accepted");
  });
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
  const JUDGED: SuiteAcceptance = { kind: "judged" };
  const plainStopped = (acceptance: SuiteAcceptance, semanticFailures: readonly CompletionSemanticFailure[] = []): CompletionSuiteEvaluation => ({
    kind: "rejected", cause: "infrastructure", ownerUndecided: null, semanticFailures, acceptance,
    infrastructureFailures: [{ kind: "timed-out", checkId: plain, timeoutMs: quiet.check.timeoutMs }],
  });
  const acceptanceRejected = (...suspects: readonly CheckInput[]): CompletionSemanticFailure => ({
    kind: "acceptance-rejected", checkId: quiet.check.checkId, suspects: suspects.map(({ check }) => check.checkId),
    failures: [{ kind: "acceptance-unobservable", contract: "CT-1", reason: "no report" }],
  });
  it.each<[string, CompletionSuiteEvaluation, readonly string[]]>([
    ["another check failed", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [{ kind: "non-zero-exit", checkId: plain, exitCode: 1 }] }, ["project:quiet", "project:slow"]],
    ["the check itself failed", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [{ kind: "signal-termination", checkId: quiet.check.checkId, signal: "SIGKILL" }] }, ["project:slow"]],
    ["the check ran out of time", { kind: "rejected", cause: "infrastructure", ownerUndecided: null, semanticFailures: [], acceptance: JUDGED,
      infrastructureFailures: [{ kind: "timed-out", checkId: quiet.check.checkId, timeoutMs: quiet.check.timeoutMs }] }, ["project:slow"]],
    ["the check could not be observed", { kind: "rejected", cause: "infrastructure", ownerUndecided: null, semanticFailures: [], acceptance: JUDGED,
      infrastructureFailures: [{ kind: "incomplete-process-observation", checkId: slow.check.checkId }] }, ["project:quiet"]],
    ["acceptance was rejected and the check's report is suspect, whichever check it names", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [acceptanceRejected(slow)] }, ["project:quiet"]],
    ["acceptance was rejected and neither report is suspect", { kind: "rejected", cause: "semantic", ownerUndecided: null,
      semanticFailures: [acceptanceRejected()] }, ["project:quiet", "project:slow"]],
    ["acceptance was rejected beside a check that ran out of time", plainStopped(JUDGED, [acceptanceRejected(slow)]), ["project:quiet"]],
    ["acceptance was not judged and no report is suspect", plainStopped({ kind: "unjudged", suspects: [] }), ["project:quiet", "project:slow"]],
    ["acceptance was not judged and the check's report is suspect", plainStopped({ kind: "unjudged", suspects: [slow.check.checkId] }), ["project:quiet"]],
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
