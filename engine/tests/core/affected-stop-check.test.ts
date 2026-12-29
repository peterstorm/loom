/**
 * Unit and property tests for the affected stop check's pure core (AD-10):
 * - `judgeAffectedRun` names every failing affected testcase with its file
 *   and name, collection errors included, and passes a zero-test report with
 *   a note (AS-023). A failure the Wave Gate excuses as expected RED (the
 *   contract Wave, or a pending anchor after it) never blocks but is named; a
 *   property pins that the two agree testcase by testcase (CT-2 amendment A1);
 * - `stopCheckBlockDecision` is the whole block-counter transition rule for
 *   every check: 0 → 1 → 2 → 3, then the cap fails open; an unreadable count
 *   fails open; each check has its own cap (AS-029), the Task mutation check's
 *   being 2 (ADR-0071); each check's cap note states that check's own cap. A
 *   property asserts no agent is blocked more than a check's cap by that
 *   check (SC-005);
 * - `renderAffectedBlock` and `renderStopChecksBlock` build the one combined
 *   message, with a heading per contributing check (AS-028);
 * - `mapSomeChecks` maps exactly the checks a block names, in check order:
 *   the shape the stop shell renders the block's parts through.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACCEPTANCE_BLOCK_HEADING,
  AFFECTED_BLOCK_HEADING,
  AFFECTED_EXCUSED_HEADING,
  AFFECTED_NOTE_TEXT,
  AFFECTED_STOP_CHECK_MAX_BLOCKS,
  MUTATION_BLOCK_HEADING,
  OWNER_BLOCK_HEADING,
  LINT_BLOCK_HEADING,
  LINT_STOP_CHECK_MAX_BLOCKS,
  STOP_CHECK_NAMES,
  TASK_MUTATION_STOP_CHECK_MAX_BLOCKS,
  TASK_OWNER_STOP_CHECK_MAX_BLOCKS,
  type BlockingAffectedFinding,
  type StopCheckBlockCount,
  type StopCheckName,
} from "../../src/core/affected-stop-check-types";
import {
  blockAdmission,
  judgeAffectedRun as judgeAsking,
  mapSomeChecks,
  NO_RED_ASKED,
  renderAffectedBlock,
  renderExcusedAcceptanceTestcase,
  renderStopChecksBlock,
  someChecks,
  stopCheckBlockDecision,
  type AffectedFileAttribution,
  type Blocking,
  type BlockingChecks,
  type StopCheckBlockCaps,
  type EveryCheck,
  type StopCheckSlots,
} from "../../src/core/affected-stop-check";
import {
  emptyAcceptanceExpectation,
  graphAcceptanceExpectation,
  judgeAcceptance,
  observeAcceptanceFacts,
  type AcceptanceContract,
  type AcceptanceExpectation,
} from "../../src/core/acceptance-contract";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import { readTestReport, reportTestcases, type JunitTestcasesResult } from "../../src/core/structured-test-report";
import { parseReviewPath } from "../../src/core/review-path";
import { value } from "../fixtures/parse-result";
import { digest } from "../fixtures/acceptance-fixtures";
import { contract, frozenPaths, surface, task } from "../fixtures/contract-status-fixtures";

type Case = Readonly<{ file: string; name: string; outcome: "passed" | "failed" | "skipped"; failure?: string }>;

/** What every failing case of `junit` reports. */
const EXCEPTION = "AssertionError: expected 1 to be 2";

const junit = (cases: readonly Case[]): JunitTestcasesResult => reportTestcases(readTestReport(new TextEncoder().encode(
  `<?xml version="1.0"?><testsuites tests="${cases.length}"><testsuite name="suite" tests="${cases.length}">` +
  cases.map(({ file, name, outcome, failure }) =>
    `<testcase classname="${file}" name="${name}">` +
    (outcome === "failed" ? failure ?? `<failure type="AssertionError" message="expected 1 to be 2"/>` : "") +
    (outcome === "skipped" ? "<skipped/>" : "") +
    "</testcase>").join("") +
  "</testsuite></testsuites>")));

/** A gate that owes no contract anything: every failure blocks. */
const NO_CONTRACTS = emptyAcceptanceExpectation(1);

// CT-1 is written by T1 in Wave 1; T2 completes AS-001 in Wave 2 and T3
// completes AS-002 in Wave 3.
const SURFACE = surface("payload");
const AS_001 = "payload > AS-001: one valid call wins";
const AS_002 = "payload > AS-002: a refused call never supplies bytes";
const TASKS = [
  task("T1", 1, [SURFACE.types, SURFACE.acceptance]),
  task("T2", 2, ["src/payload.ts"], ["AS-001"]),
  task("T3", 3, ["src/payload-refusal.ts"], ["AS-002"]),
];
const CONTRACT = { id: "CT-1", surface: SURFACE, anchors: ["AS-001", "AS-002"] } as const;
const AWAITING_RED = contract({ ...CONTRACT, freeze: { state: "awaiting-red" } });
const FROZEN = contract({
  ...CONTRACT,
  freeze: {
    state: "frozen",
    wave: 1,
    paths: frozenPaths(SURFACE, "a"),
    roster: [
      { file: SURFACE.acceptance, name: AS_001, anchors: ["AS-001"] },
      { file: SURFACE.acceptance, name: AS_002, anchors: ["AS-002"] },
    ],
  },
});
const graphExpectation = (frozen: AcceptanceContract, wave: number): AcceptanceExpectation =>
  graphAcceptanceExpectation({ acceptance_contracts: [frozen], tasks: TASKS }, wave);
const acceptanceCase = (name: string, outcome: Case["outcome"]): Case => ({ file: SURFACE.acceptance, name, outcome });
const REPORT = digest("e");

const CAP = AFFECTED_STOP_CHECK_MAX_BLOCKS;
const MUTATION_CAP = TASK_MUTATION_STOP_CHECK_MAX_BLOCKS;
const OWNER_CAP = TASK_OWNER_STOP_CHECK_MAX_BLOCKS;
const LINT_CAP = LINT_STOP_CHECK_MAX_BLOCKS;
/** The runner checks and the lint at the production cap of 3, and the mutation
 *  and owner checks at their own caps of 2. The acceptance constant lives in the
 *  acceptance shell, which this pure core's tests do not import. */
const CAPS: StopCheckBlockCaps = { acceptance: CAP, affected: CAP, mutation: MUTATION_CAP, owner: OWNER_CAP, lint: LINT_CAP };
const count = (blocks: number): StopCheckBlockCount => ({ kind: "count", blocks });
const unreadable = (reason: string): StopCheckBlockCount => ({ kind: "unreadable", reason });

/** The judge as every test but loom#250's calls it: no RED is asked why it failed. */
const judgeAffectedRun = (report: JunitTestcasesResult, expectation: AcceptanceExpectation) => judgeAsking(report, expectation, NO_RED_ASKED);

describe("judgeAffectedRun", () => {
  it("is unobservable when the report could not be parsed, naming why", () => {
    const verdict = judgeAffectedRun(reportTestcases(readTestReport(new TextEncoder().encode("not a report"))), NO_CONTRACTS);

    expect(verdict.kind).toBe("unobservable");
    if (verdict.kind === "unobservable") expect(verdict.reason).toMatch(/report could not be read: .+/);
  });

  it("names the XML defect of a report that is not well-formed, never a counts problem (the affected and mutation stop checks)", () => {
    const malformed = new TextEncoder().encode('<testsuite tests="1">\n<testcase classname="c" name="a￿"/>\n</testsuite>');
    expect(judgeAffectedRun(reportTestcases(readTestReport(malformed)), NO_CONTRACTS)).toEqual({
      kind: "unobservable",
      reason: "the affected runner's report could not be read: structured test report is not well-formed XML: " +
        "U+FFFF at line 2, column 32 is not an XML 1.0 character",
    });
  });

  it("AS-023: passes a report with zero testcases as zero-tests", () => {
    expect(judgeAffectedRun(junit([]), NO_CONTRACTS)).toEqual({ kind: "passed", observed: "zero-tests" });
  });

  it("passes when every testcase passed or was skipped", () => {
    expect(judgeAffectedRun(junit([
      { file: "src/a.test.ts", name: "a > works", outcome: "passed" },
      { file: "src/b.test.ts", name: "b > todo", outcome: "skipped" },
    ]), NO_CONTRACTS)).toEqual({ kind: "passed", observed: "some-tests" });
  });

  it("names every failing testcase with its reported file and name, in report order, and a file that failed to collect", () => {
    expect(judgeAffectedRun(junit([
      { file: "src/ledger.test.ts", name: "ledger > balances", outcome: "failed" },
      { file: "src/ledger.test.ts", name: "ledger > opens", outcome: "passed" },
      { file: "src/audit.test.ts", name: "src/audit.test.ts", outcome: "failed" },
      { file: "src/x.test.ts", name: "x > todo", outcome: "skipped" },
    ]), NO_CONTRACTS)).toEqual({
      kind: "failing",
      testcases: [
        { kind: "failing", file: "src/ledger.test.ts", name: "ledger > balances", exception: EXCEPTION, outcome: "failed" },
        { kind: "failing", file: "src/audit.test.ts", name: "src/audit.test.ts", exception: EXCEPTION, outcome: "collection-error" },
      ],
      excused: [],
    });
  });
});

describe("judgeAffectedRun: JUnit file-level entries (ADR-0111)", () => {
  const fixture = (name: string): JunitTestcasesResult =>
    reportTestcases(readTestReport(new Uint8Array(readFileSync(join(__dirname, "..", "fixtures", "junit", name)))));

  it("loom#264: a report of only a fixture class's zero-test entry ran zero tests: it never blocks", () => {
    expect(judgeAffectedRun(fixture("surefire-zero-test-fixture.xml"), NO_CONTRACTS)).toEqual({ kind: "passed", observed: "zero-tests" });
  });

  it("loom#264: a zero-test entry beside real tests neither blocks nor counts as a test", () => {
    const fixtureEntry = '<testsuite name="F" tests="0"><testcase name="com.acme.F" classname="com.acme.F"/></testsuite>';
    const report = `<testsuites>${fixtureEntry}<testsuite name="T" tests="1"><testcase name="works" classname="com.acme.T"/></testsuite></testsuites>`;
    expect(judgeAffectedRun(reportTestcases(readTestReport(new TextEncoder().encode(report))), NO_CONTRACTS)).toEqual({ kind: "passed", observed: "some-tests" });
  });

  it("loom#280: a class-level error blocks naming its class and exception, never as an empty test name", () => {
    expect(judgeAffectedRun(fixture("surefire-class-level-error.xml"), NO_CONTRACTS)).toEqual({
      kind: "failing",
      testcases: [{
        file: "dk.secondbrand.alertbridge.infra.oracle.HibertableProcessMonitorReaderIT",
        exception: "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image gvenzl/oracle-free:23-slim-faststart",
        kind: "failing",
        outcome: "class-level-error",
      }],
      excused: [],
    });
  });
});

describe("judgeAffectedRun: expected-RED acceptance failures (the Wave Gate's rule)", () => {
  const red = (wave: number) => graphExpectation(AWAITING_RED, wave);
  const green = (wave: number) => graphExpectation(FROZEN, wave);

  it("excuses every acceptance testcase failing in the contract Wave, and names them", () => {
    expect(judgeAffectedRun(junit([
      acceptanceCase(AS_001, "failed"),
      acceptanceCase(AS_002, "failed"),
      { file: "src/ledger.test.ts", name: "ledger > balances", outcome: "passed" },
    ]), red(1))).toEqual({
      kind: "excused",
      excused: [{ file: SURFACE.acceptance, name: AS_001, causeUnstated: false }, { file: SURFACE.acceptance, name: AS_002, causeUnstated: false }],
    });
  });

  it("after the contract Wave, excuses a pending testcase and blocks a due one", () => {
    // Wave 2 completes AS-001 (due); AS-002 completes in Wave 3 (pending).
    const verdict = judgeAffectedRun(junit([acceptanceCase(AS_001, "failed"), acceptanceCase(AS_002, "failed")]), green(2));

    expect(verdict).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: SURFACE.acceptance, name: AS_001, exception: EXCEPTION, outcome: "failed" }],
      excused: [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: false }],
    });
    expect(judgeAffectedRun(junit([acceptanceCase(AS_002, "failed")]), green(2)).kind).toBe("excused");
    expect(judgeAffectedRun(junit([acceptanceCase(AS_002, "failed")]), green(3)).kind).toBe("failing");
  });

  it("names blocking and excused acceptance failures by the same declared path, not the runner-relative classname", () => {
    const cwdRelative = (name: string): Case => ({ file: "payload.acceptance.test.ts", name, outcome: "failed" });
    expect(judgeAffectedRun(junit([cwdRelative(AS_001), cwdRelative(AS_002)]), green(2))).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: SURFACE.acceptance, name: AS_001, exception: EXCEPTION, outcome: "failed" }],
      excused: [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: false }],
    });
  });

  it("blocks an acceptance file that failed to collect, even in the contract Wave", () => {
    expect(judgeAffectedRun(junit([acceptanceCase(SURFACE.acceptance, "failed")]), red(1))).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: SURFACE.acceptance, name: SURFACE.acceptance, exception: EXCEPTION, outcome: "collection-error" }],
      excused: [],
    });
  });

  it("blocks a failure outside the acceptance files, naming the excused ones beside it", () => {
    expect(judgeAffectedRun(junit([
      acceptanceCase(AS_001, "failed"),
      { file: "src/ledger.test.ts", name: "ledger > balances", outcome: "failed" },
    ]), red(1))).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: "src/ledger.test.ts", name: "ledger > balances", exception: EXCEPTION, outcome: "failed" }],
      excused: [{ file: SURFACE.acceptance, name: AS_001, causeUnstated: false }],
    });
  });

  it("fails closed for a contract whose RED was never observed: nothing is frozen to excuse", () => {
    expect(judgeAffectedRun(junit([acceptanceCase(AS_002, "failed")]), red(2))).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: SURFACE.acceptance, name: AS_002, exception: EXCEPTION, outcome: "failed" }],
      excused: [],
    });
  });

  it("excuses nothing before the contract Wave", () => {
    const before = graphExpectation(contract({ ...CONTRACT, contractTask: "T2", freeze: { state: "awaiting-red" } }), 1);
    expect(judgeAffectedRun(junit([acceptanceCase(AS_002, "failed")]), before).kind).toBe("failing");
  });

  it("loom#320: at the contract Task's stop, blocks every testcase that anchors none of its file's anchors, passing or failing, and excuses only the anchored ones", () => {
    const wrongForm = "payload > FR-052, AS-001 : the id is not followed by its colon";
    const otherId = "payload > SC-010: a success criterion is no anchor";
    const undeclared = "payload > AS-007: a Requirement this file does not declare";
    expect(judgeAffectedRun(junit([
      acceptanceCase(AS_001, "failed"),
      acceptanceCase(wrongForm, "failed"),
      acceptanceCase(otherId, "passed"),
      acceptanceCase(undeclared, "skipped"),
    ]), red(1))).toEqual({
      kind: "failing",
      testcases: ([[wrongForm, "failed"], [otherId, "passed"], [undeclared, "skipped"]] as const).map(([name, outcome]) =>
        ({ kind: "unanchored", file: SURFACE.acceptance, name, outcome, anchors: ["AS-001", "AS-002"] })),
      excused: [{ file: SURFACE.acceptance, name: AS_001, causeUnstated: false }],
    });
  });

  describe("loom#250: over the engine's own stubs, a RED of the contract Wave shows why it failed", () => {
    const stubbed = new Set(["CT-1"]);
    const failedWith = (failure: string): Case => ({ ...acceptanceCase(AS_002, "failed"), failure });
    const nullHelper = junit([acceptanceCase(AS_001, "failed"), failedWith('<failure type="TypeError" message="x is undefined"/>')]);

    it("blocks one that shows neither an assertion nor a stub's marker, naming what it threw", () => {
      expect(judgeAsking(nullHelper, red(1), stubbed)).toEqual({
        kind: "failing",
        testcases: [{ kind: "unexplained-red", file: SURFACE.acceptance, name: AS_002, outcome: "failed", exception: "TypeError: x is undefined" }],
        excused: [{ file: SURFACE.acceptance, name: AS_001, causeUnstated: false }],
      });
    });

    it.each([
      ["a stub's marker", '<failure type="Error" message="unimplemented: pay"/>'],
      ["Mocha's assertion, which only the text names", "<failure>1 == 2\nAssertionError [ERR_ASSERTION]: 1 == 2</failure>"],
    ])("excuses %s", (_what, failure) => {
      expect(judgeAsking(junit([failedWith(failure)]), red(1), stubbed)).toEqual({
        kind: "excused", excused: [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: false }],
      });
    });

    it("names Mocha's error by its text's first line, since it writes no type and no message", () => {
      expect(judgeAsking(junit([failedWith("<failure>x is undefined\nTypeError: x is undefined</failure>")]), red(1), stubbed))
        .toMatchObject({ kind: "failing", testcases: [{ kind: "unexplained-red", exception: "x is undefined" }] });
    });

    it("excuses one whose report does not say why, marked as not checked only where it was asked", () => {
      const silent = junit([failedWith("<failure/>")]);
      const excused = (contracts: ReadonlySet<string>) => judgeAsking(silent, red(1), contracts);
      expect(excused(stubbed)).toEqual({ kind: "excused", excused: [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: true }] });
      expect(excused(NO_RED_ASKED)).toEqual({ kind: "excused", excused: [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: false }] });
      expect(renderExcusedAcceptanceTestcase({ file: "a.test.ts", name: "one", causeUnstated: true })).toBe("'one' (a.test.ts) — not checked: the report does not say why it failed");
    });

    it("asks nothing of another contract's stubs, of a caller that names none, or after the contract Wave", () => {
      expect(judgeAsking(nullHelper, red(1), new Set(["CT-2"])).kind).toBe("excused");
      expect(judgeAsking(nullHelper, red(1), NO_RED_ASKED).kind).toBe("excused");
      expect(judgeAsking(junit([failedWith('<failure type="TypeError" message="x is undefined"/>')]), green(2), stubbed).kind).toBe("excused");
    });
  });

  it("loom#250: in the contract Wave, blocks every anchored acceptance testcase that passes or is skipped, and only there", () => {
    const helper = "payload > AS-001: the detector finds its own positive control";
    const report = junit([
      acceptanceCase(AS_001, "failed"),
      acceptanceCase(helper, "passed"),
      acceptanceCase(AS_002, "skipped"),
      { file: "src/ledger.test.ts", name: "ledger > balances", outcome: "passed" },
    ]);
    expect(judgeAffectedRun(report, red(1))).toEqual({
      kind: "failing",
      testcases: [
        { kind: "not-red", file: SURFACE.acceptance, name: helper, outcome: "passed" },
        { kind: "not-red", file: SURFACE.acceptance, name: AS_002, outcome: "skipped" },
      ],
      excused: [{ file: SURFACE.acceptance, name: AS_001, causeUnstated: false }],
    });
    // After the contract Wave a pending testcase may pass early.
    expect(judgeAffectedRun(junit([acceptanceCase(AS_002, "passed")]), green(2))).toEqual({ kind: "passed", observed: "some-tests" });
  });

  it("loom#320: the first gate after a Contract Revision records the roster again, so the stop blocks an unanchored testcase there; a frozen roster does not", () => {
    const REVISED = contract({ ...CONTRACT, freeze: { state: "revised", paths: frozenPaths(SURFACE, "b") } });
    const renamed = "payload > renamed after the revision";
    expect(judgeAffectedRun(junit([acceptanceCase(AS_001, "passed"), acceptanceCase(renamed, "passed")]), graphExpectation(REVISED, 2))).toEqual({
      kind: "failing",
      testcases: [{ kind: "unanchored", file: SURFACE.acceptance, name: renamed, outcome: "passed", anchors: ["AS-001", "AS-002"] }],
      excused: [],
    });
    expect(judgeAffectedRun(junit([acceptanceCase(AS_001, "passed"), acceptanceCase(renamed, "passed")]), green(2)))
      .toEqual({ kind: "passed", observed: "some-tests" });
  });

  it("loom#320: across two contracts, the stop refuses exactly the gate's unanchored testcases, each by its own file's anchors, and never an unrelated file's", () => {
    const first = surface("first");
    const second = surface("second");
    const contracts = [
      contract({ id: "CT-1", surface: first, anchors: ["AS-003"], freeze: { state: "awaiting-red" } }),
      contract({ id: "CT-2", contractTask: "T4", surface: second, anchors: ["AS-010"], freeze: { state: "awaiting-red" } }),
    ];
    const tasks = [
      task("T1", 1, [first.types, first.acceptance]),
      task("T4", 1, [second.types, second.acceptance]),
      task("T2", 2, ["src/first.ts"], ["AS-003"]),
      task("T5", 2, ["src/second.ts"], ["AS-010"]),
    ];
    const expectation = graphAcceptanceExpectation({ acceptance_contracts: contracts, tasks }, 1);
    const cases: readonly Case[] = [
      { file: first.acceptance, name: "first > AS-003: decided", outcome: "failed" },
      { file: first.acceptance, name: "first > AS-010: the other contract's id", outcome: "passed" },
      { file: second.acceptance, name: "second > AS-010: decided", outcome: "failed" },
      { file: second.acceptance, name: "second > AS-003: the other contract's id", outcome: "failed" },
      { file: "src/ledger.test.ts", name: "ledger > names no anchor", outcome: "failed" },
    ];
    const verdict = judgeAffectedRun(junit(cases), expectation);
    const findings: readonly BlockingAffectedFinding[] = verdict.kind === "failing" ? verdict.testcases : [];
    const stopUnanchored = findings
      .filter((finding): finding is Extract<BlockingAffectedFinding, { kind: "unanchored" }> => finding.kind === "unanchored")
      .map(({ file, name, anchors }) => ({ file, name, anchors }));
    const gateUnanchored = judgeAcceptance(expectation, [observeAcceptanceFacts(expectation, "verify", REPORT, junit(cases))]).failures
      .flatMap((failure) => failure.kind === "acceptance-testcase-unanchored" ? [{ file: failure.file, name: failure.name, anchors: failure.anchors }] : []);

    expect(stopUnanchored).toEqual(gateUnanchored);
    expect(gateUnanchored).toEqual([
      { file: first.acceptance, name: "first > AS-010: the other contract's id", anchors: ["AS-003"] },
      { file: second.acceptance, name: "second > AS-003: the other contract's id", anchors: ["AS-010"] },
    ]);
    expect(verdict).toMatchObject({
      kind: "failing",
      excused: [{ file: first.acceptance, name: "first > AS-003: decided", causeUnstated: false }, { file: second.acceptance, name: "second > AS-010: decided", causeUnstated: false }],
    });
    expect(verdict.kind === "failing" && verdict.testcases).toContainEqual(
      { kind: "failing", file: "src/ledger.test.ts", name: "ledger > names no anchor", exception: EXCEPTION, outcome: "failed" });
  });

  it("loom#320: a testcase naming several anchors, one of them its file's, is anchored", () => {
    expect(judgeAffectedRun(junit([acceptanceCase("payload > FR-009: AS-002: both", "failed")]), red(1)).kind).toBe("excused");
  });

  it("loom#320: once the roster is frozen the anchor check is the roster's, not the stop's", () => {
    // A frozen roster's own gate reports a vanished or renamed testcase; the frozen files cannot change.
    expect(judgeAffectedRun(junit([acceptanceCase("payload > renamed", "failed")]), green(2))).toEqual({
      kind: "failing",
      testcases: [{ kind: "failing", file: SURFACE.acceptance, name: "payload > renamed", exception: EXCEPTION, outcome: "failed" }],
      excused: [],
    });
  });

  it("property: a failure is excused exactly when the Wave Gate would excuse a check failing it alone, a testcase the gate refuses as unanchored blocks once as that, one it refuses as not RED blocks as that unless it is unanchored, and nothing is dropped", () => {
    const anyCase = fc.record({
      file: fc.constantFrom(SURFACE.acceptance, "src/ledger.test.ts"),
      name: fc.constantFrom(AS_001, AS_002, "payload > unanchored", SURFACE.acceptance, "src/ledger.test.ts"),
      outcome: fc.constantFrom("passed", "failed", "skipped") as fc.Arbitrary<Case["outcome"]>,
    });
    fc.assert(fc.property(
      fc.constantFrom(AWAITING_RED, FROZEN),
      fc.integer({ min: 1, max: 4 }),
      fc.array(anyCase, { minLength: 1, maxLength: 6 }),
      (frozen, wave, cases) => {
        const expectation = graphExpectation(frozen, wave);
        const verdict = judgeAffectedRun(junit(cases), expectation);
        const gateJudges = (testcase: Case) =>
          judgeAcceptance(expectation, [observeAcceptanceFacts(expectation, "verify", REPORT, junit([testcase]))]);
        const gateExcuses = (testcase: Case): boolean => gateJudges(testcase).excusedCheckIds.length > 0;
        const gateRefusesUnanchored = (testcase: Case): boolean =>
          gateJudges(testcase).failures.some(({ kind }) => kind === "acceptance-testcase-unanchored");
        const anchoredFailed = cases.filter((testcase) => testcase.outcome === "failed" && !gateRefusesUnanchored(testcase));
        const excused = verdict.kind === "excused" || verdict.kind === "failing" ? verdict.excused : [];
        const blocking: readonly BlockingAffectedFinding[] = verdict.kind === "failing" ? verdict.testcases : [];
        const unanchored = blocking.filter((finding): finding is Extract<BlockingAffectedFinding, { kind: "unanchored" }> => finding.kind === "unanchored");
        expect(unanchored.map(({ name, outcome }) => ({ name, outcome })))
          .toEqual(cases.filter(gateRefusesUnanchored).map(({ name, outcome }) => ({ name, outcome })));
        const notRed = blocking.filter(({ kind }) => kind === "not-red");
        const gateRefusesNotRed = (testcase: Case): boolean =>
          gateJudges(testcase).failures.some(({ kind }) => kind === "acceptance-not-red") && !gateRefusesUnanchored(testcase);
        expect(notRed.map(({ outcome }) => outcome)).toEqual(cases.filter(gateRefusesNotRed).map(({ outcome }) => outcome));
        expect(blocking.length - unanchored.length - notRed.length + excused.length).toBe(anchoredFailed.length);
        expect(excused.map(({ name }) => name)).toEqual(anchoredFailed.filter(gateExcuses).map(({ name }) => name));
      },
    ));
  });
});

describe("stopCheckBlockDecision", () => {
  /** Each check's failure, as the shell passes it: the decision carries it into the block unchanged. */
  const A = "acceptance failure";
  const F = "affected failure";
  const M = "mutation failure";
  const O = "owner failure";
  const L = "lint failure";
  type Failures = StopCheckSlots<EveryCheck<string>>;
  type Issued = Readonly<Record<StopCheckName, StopCheckBlockCount>>;
  type Blocked = Readonly<Record<StopCheckName, Readonly<{ failure: string; blocks: number }> | null>>;
  /** The failures of one stop: every check passing unless named. */
  const failuresOf = (failing: Partial<Failures> = {}): Failures => ({ acceptance: null, affected: null, mutation: null, owner: null, lint: null, ...failing });
  /** The counters of one stop: no block issued unless named. */
  const issuedAt = (issued: Partial<Issued> = {}): Issued => ({ acceptance: count(0), affected: count(0), mutation: count(0), owner: count(0), lint: count(0), ...issued });
  /** What a block names: no check unless named. */
  const blockingOf = (blocking: Partial<Blocked>): Blocked => ({ acceptance: null, affected: null, mutation: null, owner: null, lint: null, ...blocking });
  const MUTATION_CAP_NOTE = `the Task mutation check reached its ${MUTATION_CAP}-block cap`;
  const OWNER_CAP_NOTE = `the Task owner check reached its ${OWNER_CAP}-block cap`;

  it("proceeds with no notes when no check is failing, whatever the counts", () => {
    for (const issued of [count(0), count(CAP), unreadable("EACCES")]) {
      expect(stopCheckBlockDecision({ acceptance: issued, affected: issued, mutation: issued, owner: issued, lint: issued }, failuresOf(), CAPS)).toEqual({ outcome: "proceed", notes: [] });
    }
  });

  it("walks a failing affected check from 0 to 1 to 2 to 3 blocks, then fails open at the cap", () => {
    const failures = failuresOf({ affected: F });
    for (const blocks of [0, 1, 2]) {
      expect(stopCheckBlockDecision(issuedAt({ affected: count(blocks) }), failures, CAPS)).toEqual({
        outcome: "block",
        blocking: blockingOf({ affected: { failure: F, blocks: blocks + 1 } }),
        notes: [],
      });
    }
    expect(stopCheckBlockDecision(issuedAt({ affected: count(CAP) }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: [AFFECTED_NOTE_TEXT["cap-reached"]] });
  });

  it("ADR-0071: blocks a failing mutation check twice, then fails open at its own cap of 2", () => {
    const failures = failuresOf({ mutation: M });
    for (const blocks of [0, 1]) {
      expect(stopCheckBlockDecision(issuedAt({ mutation: count(blocks) }), failures, CAPS)).toEqual({
        outcome: "block",
        blocking: blockingOf({ mutation: { failure: M, blocks: blocks + 1 } }),
        notes: [],
      });
    }
    expect(stopCheckBlockDecision(issuedAt({ mutation: count(MUTATION_CAP) }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: [MUTATION_CAP_NOTE] });
    expect(stopCheckBlockDecision(issuedAt({ mutation: unreadable("EIO") }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: ["the Task mutation check's block counter is unreadable: EIO"] });
  });

  it("ADR-0092: blocks a failing owner check twice, then fails open at its own cap of 2", () => {
    const failures = failuresOf({ owner: O });
    for (const blocks of [0, 1]) {
      expect(stopCheckBlockDecision(issuedAt({ owner: count(blocks) }), failures, CAPS)).toEqual({
        outcome: "block",
        blocking: blockingOf({ owner: { failure: O, blocks: blocks + 1 } }),
        notes: [],
      });
    }
    expect(stopCheckBlockDecision(issuedAt({ owner: count(OWNER_CAP) }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: [OWNER_CAP_NOTE] });
    expect(stopCheckBlockDecision(issuedAt({ owner: unreadable("EIO") }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: ["the Task owner check's block counter is unreadable: EIO"] });
  });

  it("ADR-0092: the owner check at its cap leaves a still-failing mutation check blocking, and the reverse", () => {
    expect(stopCheckBlockDecision(issuedAt({ mutation: count(1), owner: count(OWNER_CAP) }), failuresOf({ mutation: M, owner: O }), CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ mutation: { failure: M, blocks: 2 } }),
      notes: [OWNER_CAP_NOTE],
    });
    expect(stopCheckBlockDecision(issuedAt({ mutation: count(MUTATION_CAP), owner: count(0), lint: count(0) }), failuresOf({ mutation: M, owner: O }), CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ owner: { failure: O, blocks: 1 } }),
      notes: [MUTATION_CAP_NOTE],
    });
  });

  it("fails open with a note naming the cause when a failing check's counter is unreadable", () => {
    const decision = stopCheckBlockDecision(issuedAt({ affected: unreadable("counter.json is not JSON") }), failuresOf({ affected: F }), CAPS);

    expect(decision).toEqual({ outcome: "proceed", notes: [`${AFFECTED_NOTE_TEXT["counter-unreadable"]}: counter.json is not JSON`] });
  });

  it("fails the acceptance check open on its own cap and unreadable counter, with its own notes", () => {
    const failures = failuresOf({ acceptance: A });

    expect(stopCheckBlockDecision(issuedAt({ acceptance: count(CAP) }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: [`the acceptance stop check reached its ${CAP}-block cap`] });
    expect(stopCheckBlockDecision(issuedAt({ acceptance: unreadable("EIO") }), failures, CAPS))
      .toEqual({ outcome: "proceed", notes: ["the acceptance stop check's block counter is unreadable: EIO"] });
  });

  it("AS-029: keeps an independent cap per check: one at its cap does not stop the others from blocking", () => {
    const failing = failuresOf({ acceptance: A, affected: F });

    expect(stopCheckBlockDecision(issuedAt({ acceptance: count(1), affected: count(CAP) }), failing, CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ acceptance: { failure: A, blocks: 2 } }),
      notes: [AFFECTED_NOTE_TEXT["cap-reached"]],
    });
    expect(stopCheckBlockDecision(issuedAt({ acceptance: count(CAP) }), failing, CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ affected: { failure: F, blocks: 1 } }),
      notes: [`the acceptance stop check reached its ${CAP}-block cap`],
    });
    // The mutation check at its cap leaves a still-failing affected check blocking, and the reverse.
    expect(stopCheckBlockDecision(issuedAt({ affected: count(2), mutation: count(MUTATION_CAP) }), failuresOf({ affected: F, mutation: M }), CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ affected: { failure: F, blocks: 3 } }),
      notes: [MUTATION_CAP_NOTE],
    });
    expect(stopCheckBlockDecision(issuedAt({ affected: count(CAP), mutation: count(1) }), failuresOf({ affected: F, mutation: M }), CAPS)).toEqual({
      outcome: "block",
      blocking: blockingOf({ mutation: { failure: M, blocks: 2 } }),
      notes: [AFFECTED_NOTE_TEXT["cap-reached"]],
    });
  });

  it("states each check's own cap in its note when the caps differ", () => {
    const failing = failuresOf({ acceptance: A, affected: F });
    const caps: StopCheckBlockCaps = { ...CAPS, acceptance: 5 };

    // The acceptance check keeps blocking past the affected cap, up to its own.
    expect(stopCheckBlockDecision(issuedAt({ acceptance: count(CAP), affected: count(CAP) }), failing, caps)).toEqual({
      outcome: "block",
      blocking: blockingOf({ acceptance: { failure: A, blocks: CAP + 1 } }),
      notes: [AFFECTED_NOTE_TEXT["cap-reached"]],
    });
    expect(stopCheckBlockDecision(issuedAt({ acceptance: count(5), affected: count(CAP) }), failing, caps))
      .toEqual({ outcome: "proceed", notes: ["the acceptance stop check reached its 5-block cap", AFFECTED_NOTE_TEXT["cap-reached"]] });
  });

  it("names each check that contributes failures, with its failure and count + 1", () => {
    expect(stopCheckBlockDecision(issuedAt({ affected: count(2), mutation: count(1) }), { acceptance: A, affected: F, mutation: M, owner: O, lint: L }, CAPS)).toEqual({
      outcome: "block",
      blocking: { acceptance: { failure: A, blocks: 1 }, affected: { failure: F, blocks: 3 }, mutation: { failure: M, blocks: 2 }, owner: { failure: O, blocks: 1 }, lint: { failure: L, blocks: 1 } },
      notes: [],
    });
  });

  /** The checks a block names, each with the count its counter now records. */
  const blockedChecks = (blocking: BlockingChecks<EveryCheck<string>>): ReadonlyArray<readonly [StopCheckName, number]> =>
    STOP_CHECK_NAMES.flatMap((name) => {
      const entry = blocking[name];
      return entry === null ? [] : [[name, entry.blocks] as const];
    });

  it("SC-005: no agent is ever blocked more than a check's cap by that check, and every stop sequence ends", () => {
    const failure = (marker: string) => fc.constantFrom<string | null>(marker, null);
    const stop = fc.record({
      acceptance: failure(A),
      affected: failure(F),
      mutation: failure(M),
      owner: failure(O),
      lint: failure(L),
      unreadable: fc.constantFrom<StopCheckName | null>(null, null, null, ...STOP_CHECK_NAMES),
    });

    fc.assert(fc.property(fc.array(stop, { minLength: 1, maxLength: 20 }), (stops) => {
      const counters: Record<StopCheckName, number> = { acceptance: 0, affected: 0, mutation: 0, owner: 0, lint: 0 };
      const contributed: Record<StopCheckName, number> = { acceptance: 0, affected: 0, mutation: 0, owner: 0, lint: 0 };
      let blocks = 0;
      for (const { unreadable: lost, ...failures } of stops) {
        const issued = (name: StopCheckName): StopCheckBlockCount => lost === name ? unreadable("lost") : count(counters[name]);
        const decision = stopCheckBlockDecision<EveryCheck<string>>({ acceptance: issued("acceptance"), affected: issued("affected"), mutation: issued("mutation"), owner: issued("owner"), lint: issued("lint") }, failures, CAPS);
        if (decision.outcome === "proceed") break; // the agent's stop proceeds: it ends.
        blocks += 1;
        const blocked = blockedChecks(decision.blocking);
        expect(blocked.length).toBeGreaterThan(0);
        for (const [name, recorded] of blocked) {
          expect(failures[name]).not.toBeNull();
          expect(recorded).toBe(counters[name] + 1);
          counters[name] = recorded;
          contributed[name] += 1;
        }
        for (const name of STOP_CHECK_NAMES) expect(contributed[name]).toBeLessThanOrEqual(CAPS[name]);
      }
      // A lost counter only ever fails open, so blocks stay bounded by every cap together.
      expect(blocks).toBeLessThanOrEqual(STOP_CHECK_NAMES.reduce((total, name) => total + CAPS[name], 0));
    }));
  });

  it("SC-005: an agent failing every check forever is blocked exactly the largest cap, then proceeds", () => {
    const counters: Record<StopCheckName, number> = { acceptance: 0, affected: 0, mutation: 0, owner: 0, lint: 0 };
    let blocks = 0;
    for (;;) {
      const issued = { acceptance: count(counters.acceptance), affected: count(counters.affected), mutation: count(counters.mutation), owner: count(counters.owner), lint: count(counters.lint) };
      const decision = stopCheckBlockDecision<EveryCheck<string>>(issued, { acceptance: A, affected: F, mutation: M, owner: O, lint: L }, CAPS);
      if (decision.outcome === "proceed") {
        expect(decision.notes).toEqual([`the acceptance stop check reached its ${CAP}-block cap`, AFFECTED_NOTE_TEXT["cap-reached"], MUTATION_CAP_NOTE, OWNER_CAP_NOTE, `the lint stop check reached its ${LINT_CAP}-block cap`]);
        break;
      }
      blocks += 1;
      for (const [name, recorded] of blockedChecks(decision.blocking)) counters[name] = recorded;
    }
    expect(blocks).toBe(CAP);
    expect(counters.mutation).toBe(MUTATION_CAP);
    expect(counters.owner).toBe(OWNER_CAP);
    expect(counters.lint).toBe(LINT_CAP);
  });
});

describe("blockAdmission", () => {
  it("admits a check under its cap, naming the count it would record", () => {
    expect(blockAdmission("affected", count(0), CAP)).toEqual({ kind: "may-block", blocks: 1 });
    expect(blockAdmission("acceptance", count(CAP - 1), CAP)).toEqual({ kind: "may-block", blocks: CAP });
  });

  it("fails a check open at its cap or with an unreadable counter, with that check's own note", () => {
    expect(blockAdmission("affected", count(CAP), CAP)).toEqual({ kind: "fails-open", note: AFFECTED_NOTE_TEXT["cap-reached"] });
    expect(blockAdmission("acceptance", count(5), 5)).toEqual({ kind: "fails-open", note: "the acceptance stop check reached its 5-block cap" });
    expect(blockAdmission("acceptance", unreadable("EIO"), CAP))
      .toEqual({ kind: "fails-open", note: "the acceptance stop check's block counter is unreadable: EIO" });
  });

  it("pins every check's two fail-open notes verbatim, the affected check's equal to CT-2's note text", () => {
    const notes = STOP_CHECK_NAMES.map((name) => [
      blockAdmission(name, count(CAPS[name]), CAPS[name]),
      blockAdmission(name, unreadable("EIO"), CAPS[name]),
    ]);
    expect(notes).toEqual([
      [{ kind: "fails-open", note: `the acceptance stop check reached its ${CAPS.acceptance}-block cap` },
        { kind: "fails-open", note: "the acceptance stop check's block counter is unreadable: EIO" }],
      [{ kind: "fails-open", note: AFFECTED_NOTE_TEXT["cap-reached"] },
        { kind: "fails-open", note: `${AFFECTED_NOTE_TEXT["counter-unreadable"]}: EIO` }],
      [{ kind: "fails-open", note: "the Task mutation check reached its 2-block cap" },
        { kind: "fails-open", note: "the Task mutation check's block counter is unreadable: EIO" }],
      [{ kind: "fails-open", note: "the Task owner check reached its 2-block cap" },
        { kind: "fails-open", note: "the Task owner check's block counter is unreadable: EIO" }],
      [{ kind: "fails-open", note: "the lint stop check reached its 3-block cap" },
        { kind: "fails-open", note: "the lint stop check's block counter is unreadable: EIO" }],
    ]);
    expect(AFFECTED_NOTE_TEXT["cap-reached"]).toBe("the affected stop check reached its 3-block cap");
    expect(AFFECTED_NOTE_TEXT["counter-unreadable"]).toBe("the affected stop check's block counter is unreadable");
  });

  it("is the gate the decision applies: a check failing alone blocks exactly when it is admitted, at the count it names", () => {
    const issuedArb = fc.oneof(fc.integer({ min: 0, max: CAP + 2 }).map(count), fc.constant(unreadable("lost")));
    fc.assert(fc.property(fc.constantFrom(...STOP_CHECK_NAMES), issuedArb, (name, issued) => {
      const admission = blockAdmission(name, issued, CAPS[name]);
      const failures = { acceptance: null, affected: null, mutation: null, owner: null, lint: null, [name]: "failing" };
      const decision = stopCheckBlockDecision({ acceptance: count(0), affected: count(0), mutation: count(0), owner: count(0), lint: count(0), [name]: issued }, failures, CAPS);
      if (admission.kind === "may-block") {
        expect(decision.outcome).toBe("block");
        if (decision.outcome === "block") expect(decision.blocking[name]?.blocks).toBe(admission.blocks);
      } else {
        expect(decision).toEqual({ outcome: "proceed", notes: [admission.note] });
      }
    }));
  });
});

describe("renderAffectedBlock", () => {
  const failing: NonEmpty<BlockingAffectedFinding> = [
    { kind: "failing", file: "tests/ledger.test.ts", name: "ledger > balances", exception: EXCEPTION, outcome: "failed" },
    { kind: "failing", file: "src/audit.test.ts", name: "src/audit.test.ts", exception: EXCEPTION, outcome: "collection-error" },
  ];
  const UNATTRIBUTED: AffectedFileAttribution = { declared: [], repositoryRoot: null, outside: [] };

  it("marks each failing file the Task may not change and says what to do about it, by who lists it (ADR-0178)", () => {
    const shown = (...outside: AffectedFileAttribution["outside"]) => renderAffectedBlock(failing, [], { ...UNATTRIBUTED, outside }, "", 1);
    const SEND = "must admit your change, send a `scope-need` report naming the file, and stop.";
    const SIBLINGS = "a `scope-need` report naming it goes to that Task";

    const FIND_IT = "Find its path in the repository before you name it";
    const placed = { kind: "placed", path: value(parseReviewPath("web/src/audit.test.ts")), names: ["./src/audit.test.ts", "src/audit.test.ts"] } as const;

    const unowned = shown({ ...placed, unfinishedOwners: [] });
    expect(unowned).toContain("- 'ledger > balances' (tests/ledger.test.ts) — failed: AssertionError: expected 1 to be 2\n");
    // The repository path, which a `scope-need` report must name, not the report's own name.
    expect(unowned).toContain("(web/src/audit.test.ts) — failed to collect: AssertionError: expected 1 to be 2 [outside your file list]\n");
    expect(unowned).toContain(SEND);
    expect(unowned).not.toContain(SIBLINGS);
    expect(unowned).not.toContain(FIND_IT);

    const owned = shown({ ...placed, unfinishedOwners: ["T2", "T4"] });
    expect(owned).toContain("expected 1 to be 2 [outside your file list; unfinished T2, T4 may change it]\n");
    expect(owned).toContain(SIBLINGS);
    expect(owned).not.toContain(SEND);

    const unplaced = shown({ kind: "unplaced", names: ["src/audit.test.ts"], unfinishedOwners: ["T2", "T4"] });
    expect(unplaced).toContain("(src/audit.test.ts) — failed to collect: AssertionError: expected 1 to be 2 " +
      "[outside your file list; could not be placed in the repository; unfinished T2, T4 may change it]\n");
    expect(unplaced).toContain(SIBLINGS);
    expect(unplaced).toContain(FIND_IT);

    expect(shown()).not.toContain("outside your file list");
    expect(shown()).not.toContain(SEND);
    expect(shown()).not.toContain(SIBLINGS);
    expect(shown()).not.toContain(FIND_IT);
  });

  it("shows a file no path is known for under the report's own name, though a declared file ends in it (ADR-0178)", () => {
    const message = renderAffectedBlock(failing, [], {
      declared: ["web/src/audit.test.ts"],
      repositoryRoot: "/work/repo",
      outside: [{ kind: "unplaced", names: ["src/audit.test.ts"], unfinishedOwners: [] }],
    }, "", 1);

    expect(message).toContain("- 'src/audit.test.ts' (src/audit.test.ts) — failed to collect");
    expect(message).not.toContain("web/src/audit.test.ts");
  });

  it("marks only the failing test of a file, not an acceptance refusal beside it (ADR-0178)", () => {
    const file = SURFACE.acceptance;
    const message = renderAffectedBlock([
      { kind: "not-red", file, name: AS_002, outcome: "passed" },
      { kind: "failing", file, name: file, exception: EXCEPTION, outcome: "collection-error" },
    ], [], { ...UNATTRIBUTED, outside: [{ kind: "placed", path: value(parseReviewPath(file)), names: [file], unfinishedOwners: [] }] }, "", 1);

    expect(message).toContain(`- '${AS_002}' (${file}) — passed, but must fail in this Wave\n`);
    expect(message).toContain(`- '${file}' (${file}) — failed to collect: ${EXCEPTION} [outside your file list]\n`);
  });

  it("names each failing test with its file, attributing a runner-cwd path to the changed repository file", () => {
    const message = renderAffectedBlock(failing, [], { declared: ["engine/tests/ledger.test.ts", "engine/src/ledger.ts"], repositoryRoot: "/work/repo", outside: [] }, "", 2);

    expect(message).toContain("- 'ledger > balances' (engine/tests/ledger.test.ts) — failed: AssertionError: expected 1 to be 2\n");
    // A file no declared path matches keeps the identity the report gave.
    expect(message).toContain("- 'src/audit.test.ts' (src/audit.test.ts) — failed to collect: AssertionError: expected 1 to be 2\n");
    expect(message).toContain("at most 2 more time(s)");
    expect(message).not.toContain("Runner output");
  });

  it("loom#280: names a class-level error by its class and exception, with no empty quotes", () => {
    const message = renderAffectedBlock(
      [{ kind: "failing", file: "com.acme.ReaderIT", exception: "org.testcontainers.containers.ContainerLaunchException: no docker", outcome: "class-level-error" }],
      [],
      UNATTRIBUTED,
      "",
      1,
    );

    // The one sentence every reader names a class-level error by (`describeClassLevelError`).
    expect(message).toContain("- com.acme.ReaderIT failed outside any one test (a class-level error): org.testcontainers.containers.ContainerLaunchException: no docker");
    expect(message).not.toContain("''");
  });

  it("attributes an absolute reported path inside the repository", () => {
    const message = renderAffectedBlock(
      [{ kind: "failing", file: "/work/repo/src/a.test.ts", name: "a > works", exception: EXCEPTION, outcome: "failed" }],
      [],
      { declared: ["src/a.test.ts"], repositoryRoot: "/work/repo", outside: [] },
      "",
      0,
    );

    expect(message).toContain("- 'a > works' (src/a.test.ts) — failed");
  });

  it("lists expected-RED acceptance failures as not blocking, after the failures that block", () => {
    const message = renderAffectedBlock(failing, [{ file: SURFACE.acceptance, name: AS_002, causeUnstated: false }], UNATTRIBUTED, "", 1);

    expect(message.indexOf(AFFECTED_EXCUSED_HEADING)).toBeGreaterThan(message.indexOf("ledger > balances"));
    expect(message).toContain(`${AFFECTED_EXCUSED_HEADING}\n- '${AS_002}' (${SURFACE.acceptance})`);
    expect(renderAffectedBlock(failing, [], UNATTRIBUTED, "", 1)).not.toContain(AFFECTED_EXCUSED_HEADING);
  });

  it("loom#320: names an unanchored acceptance testcase with its file, its file's declared anchors and the form its name must take", () => {
    const message = renderAffectedBlock(
      [{ kind: "unanchored", file: SURFACE.acceptance, name: "payload > FR-052, SC-010: one call wins", outcome: "passed", anchors: ["AS-001", "AS-002"] }],
      [],
      UNATTRIBUTED,
      "",
      1,
    );

    expect(message).toContain(
      `- 'payload > FR-052, SC-010: one call wins' (${SURFACE.acceptance}) — names none of its file's declared anchors (AS-001, AS-002): ` +
      "the name must hold one of them immediately followed by a colon, '<ANCHOR>: …' (e.g. 'AS-001: …')");
    expect(message).toContain("Your Wave Gate refuses an acceptance testcase that names none of its file's declared anchors, whether it passes or fails");
    expect(message).toContain("If your Task does not write that acceptance file, leave it alone, say so and stop.");
    expect(renderAffectedBlock(failing, [], UNATTRIBUTED, "", 1)).not.toContain("Your Wave Gate refuses");
  });

  it("loom#250: names an acceptance testcase that is not RED by what it did, and says where a check that already works belongs", () => {
    const message = renderAffectedBlock([
      { kind: "not-red", file: SURFACE.acceptance, name: AS_001, outcome: "passed" },
      { kind: "not-red", file: SURFACE.acceptance, name: AS_002, outcome: "skipped" },
    ], [], UNATTRIBUTED, "", 1);

    expect(message).toContain(`- '${AS_001}' (${SURFACE.acceptance}) — passed, but must fail in this Wave`);
    expect(message).toContain(`- '${AS_002}' (${SURFACE.acceptance}) — was skipped, but must fail in this Wave`);
    expect(message).toContain("to a test file that is no acceptance file of the contract");
    expect(message).toContain("If your Task does not write that acceptance file, leave it alone");
    expect(renderAffectedBlock(failing, [], UNATTRIBUTED, "", 1)).not.toContain("refuses to freeze an acceptance file");
  });

  it("loom#250: says what an unexplained RED threw, and that the test is what to put right", () => {
    const message = renderAffectedBlock([
      { kind: "unexplained-red", file: SURFACE.acceptance, name: AS_002, outcome: "failed", exception: "TypeError: x is undefined" },
    ], [], UNATTRIBUTED, "", 1);

    expect(message).toContain(`- '${AS_002}' (${SURFACE.acceptance}) — failed, but not by an assertion or a stub's marker: TypeError: x is undefined`);
    expect(message).toContain("Put the test right");
    expect(renderAffectedBlock(failing, [], UNATTRIBUTED, "", 1)).not.toContain("Put the test right");
  });

  it("appends the runner output tail when there is one", () => {
    const message = renderAffectedBlock(failing, [], UNATTRIBUTED, "FAIL tests/ledger.test.ts\n", 1);

    expect(message).toContain("Runner output (tail):\nFAIL tests/ledger.test.ts");
    expect(message.endsWith("\n")).toBe(false);
  });
});

describe("renderStopChecksBlock", () => {
  /** The parts of one block, through the one constructor; a fixture that fills no slot is a broken test. */
  const blockParts = (slots: StopCheckSlots<EveryCheck<string>>) => {
    const parts = someChecks(slots);
    if (parts === null) throw new Error("fixture: a block names at least one check");
    return parts;
  };

  it("someChecks refuses slots that name no check", () => {
    expect(someChecks({ acceptance: null, affected: null, mutation: null, owner: null, lint: null })).toBeNull();
  });

  it("AS-028: lists the acceptance part, then the affected part, each under its own heading", () => {
    const message = renderStopChecksBlock(blockParts({
      acceptance: "owed AS-001 still failing", affected: "ledger > balances failing", mutation: "a guard survived", owner: "a sibling is missing", lint: "a nested ternary",
    }));

    const acceptance = message.indexOf(ACCEPTANCE_BLOCK_HEADING);
    const owed = message.indexOf("owed AS-001");
    const affected = message.indexOf(AFFECTED_BLOCK_HEADING);
    const ledger = message.indexOf("ledger > balances");
    const mutation = message.indexOf(MUTATION_BLOCK_HEADING);
    const guard = message.indexOf("a guard survived");
    const owner = message.indexOf(OWNER_BLOCK_HEADING);
    const sibling = message.indexOf("a sibling is missing");
    const lint = message.indexOf(LINT_BLOCK_HEADING);
    const ternary = message.indexOf("a nested ternary");
    expect(acceptance).toBe(0);
    expect([acceptance, owed, affected, ledger, mutation, guard, owner, sibling, lint, ternary].every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!))).toBe(true);
  });

  it("carries a heading only for a check that contributes failures", () => {
    const affectedOnly = renderStopChecksBlock(blockParts({ acceptance: null, affected: "ledger > balances failing", mutation: null, owner: null, lint: null }));
    expect(affectedOnly).toBe(`${AFFECTED_BLOCK_HEADING}\n\nledger > balances failing`);
    expect(affectedOnly).not.toContain(ACCEPTANCE_BLOCK_HEADING);

    const acceptanceOnly = renderStopChecksBlock(blockParts({ acceptance: "owed AS-001 still failing", affected: null, mutation: null, owner: null, lint: null }));
    expect(acceptanceOnly).toBe(`${ACCEPTANCE_BLOCK_HEADING}\n\nowed AS-001 still failing`);
    expect(acceptanceOnly).not.toContain(AFFECTED_BLOCK_HEADING);

    expect(renderStopChecksBlock(blockParts({ acceptance: null, affected: null, mutation: "a guard survived", owner: null, lint: null }))).toBe(`${MUTATION_BLOCK_HEADING}\n\na guard survived`);
    expect(renderStopChecksBlock(blockParts({ acceptance: null, affected: null, mutation: null, owner: "a sibling is missing", lint: null }))).toBe(`${OWNER_BLOCK_HEADING}\n\na sibling is missing`);
  });
});

describe("mapSomeChecks", () => {
  const ZERO = { acceptance: count(0), affected: count(0), mutation: count(0), owner: count(0), lint: count(0) };
  type Markers = StopCheckSlots<EveryCheck<string>>;

  it("maps each check a block names, with its name, and leaves the others empty", () => {
    const failing: Markers = { acceptance: null, affected: "F", mutation: "M", owner: null, lint: null };
    const decision = stopCheckBlockDecision(ZERO, failing, CAPS);
    if (decision.outcome !== "block") throw new Error("two failing checks under their caps block");
    expect(mapSomeChecks<EveryCheck<Blocking<string>>, string>(decision.blocking, (name, { failure, blocks }) => `${name}:${failure}:${blocks}`))
      .toEqual({ acceptance: null, affected: "affected:F:1", mutation: "mutation:M:1", owner: null, lint: null });
  });

  it("property: the parts fill exactly the slots the block fills, each from its own check, in check order", () => {
    const failure = (marker: string) => fc.constantFrom<string | null>(marker, null);
    const failures: fc.Arbitrary<Markers> = fc.record({ acceptance: failure("A"), affected: failure("F"), mutation: failure("M"), owner: failure("O"), lint: failure("L") })
      .filter((slots) => STOP_CHECK_NAMES.some((name) => slots[name] !== null));
    fc.assert(fc.property(failures, (failing) => {
      const decision = stopCheckBlockDecision(ZERO, failing, CAPS);
      if (decision.outcome !== "block") throw new Error("a failing check under its cap blocks");
      const named: StopCheckName[] = [];
      const parts = mapSomeChecks<EveryCheck<Blocking<string>>, string>(decision.blocking, (name, { failure: marker }) => {
        named.push(name);
        return `${name}:${marker}`;
      });
      for (const name of STOP_CHECK_NAMES) expect(parts[name]).toBe(failing[name] === null ? null : `${name}:${failing[name]}`);
      expect(named).toEqual(STOP_CHECK_NAMES.filter((name) => failing[name] !== null));
    }));
  });
});
