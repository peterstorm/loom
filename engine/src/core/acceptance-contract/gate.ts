/**
 * The Wave Gate's view of a contract: which testcase belongs to which
 * acceptance file, what each gate owes each contract (nothing before its
 * Wave, RED in it, GREEN-by-Requirement after), the acceptance facts a report
 * yields, and the RED/GREEN judgment over them.
 */

import { match, P } from "ts-pattern";
import type { ArtifactDigest, NonEmpty } from "../orchestration-contract";
import { attributeReportedFile } from "../report-file-attribution";
import {
  isFailedReportTestcase,
  type FailedReportTestcase,
  type JunitTestcasesResult,
  type ReportedFailure,
  type ReportTestcase,
  type ReportTestcaseOutcome,
  type TestcaseName,
} from "../structured-test-report";
import { decidesAnchor, isUnanchored, testcaseAnchors, unanchoredReason } from "./anchor-rule";
import { freeze, nonEmpty } from "./kernel";
import type { AcceptanceContract, AcceptanceTestcase, ContractAcceptanceFile, ContractTaskView } from "./model";
import { contractWave, dueWaves } from "./tasks";

/**
 * The declared acceptance file a JUnit testcase belongs to, or null: the
 * testcase's reported file identity (`ReportTestcase.file`: its `file`
 * attribute, else its `classname`) attributed through the one reported-file
 * rule (INV-5, `report-file-attribution.ts`). Every shell parses a report
 * through `parseJunitTestcasesUnder` with the root its runner ran in, so an
 * absolute identity inside that root (Mocha writes them) already arrives
 * relative; no root is passed here, and one outside it stays unattributed
 * (fail closed).
 */
export const testcaseAcceptanceFile = (files: readonly string[], reportedFile: string): string | null =>
  attributeReportedFile(files, reportedFile, null);

type GateExpectationBase = Readonly<{
  contract: string;
  files: NonEmpty<ContractAcceptanceFile>;
  /** Each covered anchor's completion Wave. */
  dueWave: Readonly<Record<string, number>>;
}>;

/**
 * What one Wave Gate owes one contract. RED always records the roster, so it
 * carries none. GREEN carries the frozen roster, or null when this gate
 * records it (the gate that froze it, or the first gate after a Contract
 * Revision).
 */
export type ContractGateExpectation =
  | Readonly<GateExpectationBase & { phase: "red" }>
  | Readonly<GateExpectationBase & { phase: "green"; roster: NonEmpty<AcceptanceTestcase> | null }>;

/** Whether this gate records the contract's roster rather than judging against a frozen one. */
export const recordsRoster = (expected: ContractGateExpectation): boolean =>
  expected.phase === "red" || expected.roster === null;

export type AcceptanceExpectation = Readonly<{
  wave: number;
  contracts: readonly ContractGateExpectation[];
  /** Contracts this gate owes something but cannot judge: fail closed. */
  unobservable: readonly Readonly<{ contract: string; reason: string }>[];
}>;

/** What one Wave Gate owes every contract: nothing before a contract's Wave,
 *  RED in it, and GREEN-by-anchor after it. */
export function acceptanceExpectation(
  contracts: readonly AcceptanceContract[],
  tasks: readonly ContractTaskView[],
  wave: number,
): AcceptanceExpectation {
  const owed: ContractGateExpectation[] = [];
  const unobservable: Readonly<{ contract: string; reason: string }>[] = [];
  for (const contract of contracts) {
    const writtenIn = contractWave(contract, tasks);
    if (writtenIn === undefined) {
      unobservable.push(freeze({ contract: contract.id, reason: `contract Task ${contract.contractTask} is not in the TaskGraph` }));
      continue;
    }
    if (wave < writtenIn) continue;
    const base = { contract: contract.id, files: contract.acceptance, dueWave: dueWaves(contract, tasks) };
    if (wave === writtenIn) {
      owed.push(freeze({ ...base, phase: "red" }));
      continue;
    }
    match(contract.freeze)
      .with({ state: "awaiting-red" }, () => {
        unobservable.push(freeze({
          contract: contract.id,
          reason: `Wave ${writtenIn} gated without observing ${contract.id}'s acceptance RED, so nothing is frozen to turn green`,
        }));
      })
      // The gate that recorded the roster keeps recording it, so its own
      // receipt still evaluates against the same expectation once stamped.
      .with({ state: "frozen" }, (frozen) => {
        owed.push(freeze({ ...base, phase: "green", roster: frozen.wave === wave ? null : frozen.roster }));
      })
      .with({ state: "revised" }, () => {
        owed.push(freeze({ ...base, phase: "green", roster: null }));
      })
      .exhaustive();
  }
  return freeze({ wave, contracts: Object.freeze(owed), unobservable: Object.freeze(unobservable) });
}

/** The expectation a protected TaskGraph derives for one Wave's gate: the one
 *  derivation every shell site compares a receipt against. */
export function graphAcceptanceExpectation(
  graph: Readonly<{ acceptance_contracts?: readonly AcceptanceContract[]; tasks: readonly ContractTaskView[] }>,
  wave: number,
): AcceptanceExpectation {
  return acceptanceExpectation(graph.acceptance_contracts ?? [], graph.tasks, wave);
}

/** The expectation of a gate that owes no contract anything. */
export function emptyAcceptanceExpectation(wave: number): AcceptanceExpectation {
  return acceptanceExpectation([], [], wave);
}

/** Whether a gate owes any contract anything at all. */
export function owesAcceptance(expectation: AcceptanceExpectation): boolean {
  return expectation.contracts.length > 0 || expectation.unobservable.length > 0;
}

/**
 * One testcase attributed to an expected acceptance file: a named test, or a
 * collection error, which is never a behavioral outcome. A collection error
 * (`isCollectionErrorTestcase`) is Vitest's synthetic case for a file that
 * never loaded, named after the file, or Surefire's class-level error, whose
 * `name` is `""`; only a collection error may carry the empty name. A State
 * File written before ADR-0111 may hold a collection error that did not fail
 * (a zero-test entry it read as one), so its `outcome` stays open.
 */
export type ObservedAcceptanceTestcase =
  | Readonly<{ file: string; name: TestcaseName; outcome: ReportTestcaseOutcome; failureType: string | null; collectionError: false }>
  | Readonly<{ file: string; name: string; outcome: ReportTestcaseOutcome; failureType: string | null; collectionError: true }>;

/** The acceptance-relevant projection of one check's report, bound to its
 *  digest: the testcases of expected acceptance files, and how many failing
 *  testcases fall outside them. */
export type AcceptanceReportFacts =
  | Readonly<{
      kind: "projected";
      checkId: string;
      reportDigest: ArtifactDigest;
      testcases: readonly ObservedAcceptanceTestcase[];
      otherFailures: number;
    }>
  | Readonly<{ kind: "unprojectable"; checkId: string; reportDigest: ArtifactDigest; reason: string }>;

/** Facts for a report the shell could not read back as the bytes the check produced. */
export function unprojectableFacts(checkId: string, reportDigest: ArtifactDigest, reason: string): AcceptanceReportFacts {
  return freeze({ kind: "unprojectable", checkId, reportDigest, reason });
}

/** The declared acceptance paths of every contract a gate owes something. */
const owedAcceptancePaths = (expectation: AcceptanceExpectation): readonly string[] =>
  expectation.contracts.flatMap(({ files }) => files.map(({ path }) => path));

/**
 * One report testcase as the gate observes it, or null when it belongs to no
 * owed acceptance file, or is a file-level entry that reports no failure (a
 * class Surefire ran with zero tests): that is neither a test nor a collection
 * error, so the gate has nothing to judge in it. This is the one place a
 * testcase is attributed and its collection error detected. The Wave Gate's
 * facts and I7's `classifyReportTestcase` are both built here.
 */
function observeTestcase(files: readonly string[], testcase: ReportTestcase): ObservedAcceptanceTestcase | null {
  const file = testcaseAcceptanceFile(files, testcase.file);
  if (file === null) return null;
  return match(testcase)
    .returnType<ObservedAcceptanceTestcase | null>()
    .with({ kind: "zero-test" }, () => null)
    .with({ kind: "test", outcome: "failed" }, ({ name, failure }) =>
      freeze({ file, name, outcome: "failed", failureType: failure.type, collectionError: false }))
    .with({ kind: "test", outcome: P.union("passed", "skipped") }, ({ name, outcome }) =>
      freeze({ file, name, outcome, failureType: null, collectionError: false }))
    .with({ kind: P.union("collection-error", "class-level-error") }, ({ name, failure }) =>
      freeze({ file, name, outcome: "failed", failureType: failure.type, collectionError: true }))
    .exhaustive();
}

export function observeAcceptanceFacts(
  expectation: AcceptanceExpectation,
  checkId: string,
  reportDigest: ArtifactDigest,
  projection: JunitTestcasesResult,
): AcceptanceReportFacts {
  if (!projection.ok) return unprojectableFacts(checkId, reportDigest, projection.error.message);
  const files = owedAcceptancePaths(expectation);
  const testcases: ObservedAcceptanceTestcase[] = [];
  let otherFailures = 0;
  for (const testcase of projection.value) {
    const observed = observeTestcase(files, testcase);
    if (observed !== null) testcases.push(observed);
    else if (testcase.outcome === "failed") otherFailures += 1;
  }
  return freeze({ kind: "projected", checkId, reportDigest, testcases: Object.freeze(testcases), otherFailures });
}

export type TestcaseRef = Readonly<{ file: string; name: string }>;

export type AcceptanceFailure =
  | Readonly<{ kind: "acceptance-unobservable"; contract: string; reason: string }>
  | Readonly<{ kind: "acceptance-not-observed"; contract: string; reasons: readonly string[] }>
  | Readonly<{ kind: "acceptance-file-not-collected"; contract: string; file: string }>
  | (Readonly<{ kind: "acceptance-testcase-unanchored" }> & UnanchoredAcceptanceTestcase)
  | Readonly<{ kind: "acceptance-anchor-untested"; contract: string; file: string; anchor: string }>
  | Readonly<{ kind: "acceptance-not-red"; contract: string; testcases: NonEmpty<TestcaseRef> }>
  | Readonly<{ kind: "acceptance-not-green"; contract: string; testcases: NonEmpty<TestcaseRef> }>
  | Readonly<{ kind: "acceptance-testcase-missing"; contract: string; testcases: NonEmpty<TestcaseRef> }>;

export type AcceptanceJudgment = Readonly<{
  failures: readonly AcceptanceFailure[];
  /** Checks whose report's failures are all RED or pending acceptance testcases. */
  excusedCheckIds: readonly string[];
}>;

export const sameTestcase = (left: TestcaseRef, right: TestcaseRef): boolean =>
  left.file === right.file && left.name === right.name;

/** The anchors a testcase decides among those its own file declares, of a contract's acceptance `files`. */
export const decidedAnchors = (files: readonly ContractAcceptanceFile[], testcase: TestcaseRef): readonly string[] =>
  testcaseAnchors(testcase.name, files.find(({ path }) => path === testcase.file)?.anchors ?? []);

/** The real (collected) testcases of one contract's files that name an
 *  anchor, deduplicated, in report order. */
export function observedRoster(expected: ContractGateExpectation, observed: readonly ObservedAcceptanceTestcase[]): readonly AcceptanceTestcase[] {
  const roster: AcceptanceTestcase[] = [];
  for (const testcase of observed) {
    if (testcase.collectionError || roster.some((entry) => sameTestcase(entry, testcase))) continue;
    const anchors = nonEmpty(decidedAnchors(expected.files, testcase));
    if (anchors !== null) roster.push(freeze({ file: testcase.file, name: testcase.name, anchors }));
  }
  return roster;
}

/** Whether some check's report shows this collected testcase passing: what a gate that needs it GREEN asks. */
export const isObservedPassing = (observed: readonly ObservedAcceptanceTestcase[], entry: TestcaseRef): boolean =>
  observed.some((testcase) => sameTestcase(testcase, entry) && !testcase.collectionError && testcase.outcome === "passed");

/** The collected (real) testcases of one acceptance file. */
export const collectedIn = (file: ContractAcceptanceFile, observed: readonly ObservedAcceptanceTestcase[]): readonly ObservedAcceptanceTestcase[] =>
  observed.filter((testcase) => testcase.file === file.path && !testcase.collectionError);

/**
 * One collected testcase of an acceptance file that decides none of the
 * anchors its file declares (`anchor-rule.ts`). `anchors` are that file's
 * declared anchors: the list its name must draw from.
 */
export type UnanchoredAcceptanceTestcase = Readonly<{ contract: string; file: string; name: string; anchors: NonEmpty<string> }>;

/** One collected testcase that did not fail in the Wave that must see its contract RED. */
export type NotRedAcceptanceTestcase = Readonly<{ contract: string; file: string; name: string; outcome: Exclude<ReportTestcaseOutcome, "failed"> }>;

/** `testcase` when its contract must be RED and it did not fail, else null: what the gate refuses as `acceptance-not-red`. */
function notRedTestcase(expected: ContractGateExpectation, { file, name, outcome, collectionError }: ObservedAcceptanceTestcase): NotRedAcceptanceTestcase | null {
  return expected.phase === "red" && !collectionError && outcome !== "failed" ? freeze({ contract: expected.contract, file, name, outcome }) : null;
}

const isDue = (expected: ContractGateExpectation, anchors: readonly string[], wave: number): boolean =>
  anchors.every((anchor) => (expected.dueWave[anchor] ?? Number.POSITIVE_INFINITY) <= wave);

function contractFailures(
  expectation: AcceptanceExpectation,
  expected: ContractGateExpectation,
  facts: readonly AcceptanceReportFacts[],
): readonly AcceptanceFailure[] {
  const { contract } = expected;
  const { wave } = expectation;
  const paths = expected.files.map(({ path }) => path);
  const observed = facts.flatMap((fact) =>
    fact.kind === "projected" ? fact.testcases.filter(({ file }) => paths.includes(file)) : []);
  if (observed.length === 0) {
    return [freeze({
      kind: "acceptance-not-observed",
      contract,
      reasons: Object.freeze(facts.flatMap((fact) => fact.kind === "unprojectable" ? [`${fact.checkId}: ${fact.reason}`] : [])),
    })];
  }
  const failures: AcceptanceFailure[] = [];
  // Collection and anchoring are proven when a roster is recorded; once
  // frozen, the roster is the authority and a vanished testcase is reported
  // against it below.
  for (const file of recordsRoster(expected) ? expected.files : []) {
    const real = collectedIn(file, observed);
    if (real.length === 0) failures.push(freeze({ kind: "acceptance-file-not-collected", contract, file: file.path }));
    for (const testcase of real) {
      const judged = classifyObservedTestcase(expectation, testcase);
      if (judged.kind === "unanchored") failures.push(freeze({ kind: "acceptance-testcase-unanchored", ...judged.unanchored }));
    }
    for (const anchor of file.anchors) {
      if (real.length > 0 && !real.some((testcase) => decidesAnchor(testcase.name, anchor))) {
        failures.push(freeze({ kind: "acceptance-anchor-untested", contract, file: file.path, anchor }));
      }
    }
  }
  const refs = (testcases: readonly TestcaseRef[]): NonEmpty<TestcaseRef> | null =>
    nonEmpty(testcases.map(({ file, name }) => freeze({ file, name })));
  if (expected.phase === "red") {
    const notRed = refs(observed.flatMap((testcase) => notRedTestcase(expected, testcase) ?? []));
    if (notRed !== null) failures.push(freeze({ kind: "acceptance-not-red", contract, testcases: notRed }));
    return failures;
  }
  const roster = expected.roster ?? observedRoster(expected, observed);
  const notGreen = refs(roster.filter((entry) => isDue(expected, entry.anchors, wave) && !isObservedPassing(observed, entry)));
  if (notGreen !== null) failures.push(freeze({ kind: "acceptance-not-green", contract, testcases: notGreen }));
  const missing = refs(roster.filter((entry) =>
    !isDue(expected, entry.anchors, wave) && !observed.some((testcase) => sameTestcase(testcase, entry))));
  if (missing !== null) failures.push(freeze({ kind: "acceptance-testcase-missing", contract, testcases: missing }));
  return failures;
}

/**
 * The one expected-red rule, shared by the Wave Gate's exit excuse and the I7
 * affected stop check: a testcase attributed to an acceptance file (`file` is
 * the declared path) that failed behaviorally, in its contract's RED Wave, or
 * after it while every anchor it decides is still pending. A collection error,
 * an unanchored or due testcase, and a file of no owed contract (including an
 * unobservable one) are never expected RED: they fail closed.
 */
export function isExpectedRedAcceptanceFailure(
  expectation: AcceptanceExpectation,
  testcase: Pick<ObservedAcceptanceTestcase, "file" | "name" | "outcome" | "collectionError">,
): boolean {
  if (testcase.outcome !== "failed" || testcase.collectionError) return false;
  const expected = expectation.contracts.find(({ files }) => files.some(({ path }) => path === testcase.file));
  if (expected === undefined) return false;
  if (expected.phase === "red") return true;
  const anchors = decidedAnchors(expected.files, testcase);
  return anchors.length > 0 && !isDue(expected, anchors, expectation.wave);
}

export { isFailedReportTestcase, type FailedReportTestcase };

/** What the gate's rules make of one observed acceptance testcase. */
type ObservedTestcaseClass =
  | Readonly<{ kind: "unanchored"; unanchored: UnanchoredAcceptanceTestcase }>
  | Readonly<{ kind: "not-red"; notRed: NotRedAcceptanceTestcase }>
  | (Readonly<{ kind: "expected-red" }> & ExpectedRedBy)
  | Readonly<{ kind: "blocking" | "clear" }>;

/** The contract that expects a failure, and whether this is the Wave that must see it RED. */
type ExpectedRedBy = Pick<ContractGateExpectation, "contract" | "phase">;

const BLOCKING: ObservedTestcaseClass = freeze({ kind: "blocking" });
const CLEAR: ObservedTestcaseClass = freeze({ kind: "clear" });

/**
 * The gate's one per-testcase rule. A collected testcase of an acceptance
 * file whose roster this gate records (`recordsRoster`) and that anchors
 * nothing (`isUnanchored`) is `unanchored`, whatever its outcome: it outranks
 * expected RED, and a collection error is never unanchored. Otherwise a
 * failure is `expected-red` or `blocking` by the one expected-RED rule, and
 * anything that did not fail is `not-red` in its contract's RED Wave and
 * `clear` everywhere else.
 */
function classifyObservedTestcase(expectation: AcceptanceExpectation, testcase: ObservedAcceptanceTestcase): ObservedTestcaseClass {
  const expected = expectation.contracts.find(({ files }) => files.some(({ path }) => path === testcase.file));
  const file = expected?.files.find(({ path }) => path === testcase.file);
  if (expected !== undefined && file !== undefined && recordsRoster(expected) && !testcase.collectionError &&
    isUnanchored(testcase.name, file.anchors)) {
    return freeze({
      kind: "unanchored",
      unanchored: freeze({ contract: expected.contract, file: file.path, name: testcase.name, anchors: file.anchors }),
    });
  }
  const notRed = expected === undefined ? null : notRedTestcase(expected, testcase);
  if (notRed !== null) return freeze({ kind: "not-red", notRed });
  if (testcase.outcome !== "failed") return CLEAR;
  return expected !== undefined && isExpectedRedAcceptanceFailure(expectation, testcase)
    ? freeze({ kind: "expected-red", contract: expected.contract, phase: expected.phase })
    : BLOCKING;
}

/**
 * What one report testcase is to the Wave Gate. `file` is the one rendered
 * identity: the declared acceptance path when the testcase is attributed to
 * one, otherwise the reported file identity.
 * - `unanchored`: refused by the anchor rule whatever its observed `outcome`.
 * - `not-red`: refused because it did not fail in its contract's RED Wave.
 * - `expected-red`: a failure the gate excuses, whatever `failure` says of
 *   its cause: the gate never asks, and the stop check may.
 * - `blocking`: any other failure, carried as the report wrote it.
 * - `clear`: nothing to refuse or excuse (it passed or was skipped where it
 *   may, or is a zero-test entry).
 */
export type ReportTestcaseClass =
  | (Readonly<{ kind: "unanchored"; outcome: ReportTestcaseOutcome }> & UnanchoredAcceptanceTestcase)
  | (Readonly<{ kind: "not-red" }> & NotRedAcceptanceTestcase)
  | (Readonly<{ kind: "expected-red"; file: string; name: string; failure: ReportedFailure }> & ExpectedRedBy)
  | Readonly<{ kind: "blocking"; file: string; failed: FailedReportTestcase }>
  | Readonly<{ kind: "clear" }>;

const CLEAR_TESTCASE: ReportTestcaseClass = freeze({ kind: "clear" });

/**
 * Classify one report testcase the way the Wave Gate does: through the gate's
 * own observation step (`observeTestcase`, the step its facts are made by) and
 * then its one per-testcase rule (`classifyObservedTestcase`, which
 * `judgeAcceptance` applies too). I7 judges every testcase here, so it cannot
 * drift from the gate's unanchored and not-RED refusals or its `excused`.
 */
export function classifyReportTestcase(expectation: AcceptanceExpectation, testcase: ReportTestcase): ReportTestcaseClass {
  const observed = observeTestcase(owedAcceptancePaths(expectation), testcase);
  const judged = observed === null ? null : classifyObservedTestcase(expectation, observed);
  if (judged?.kind === "unanchored") return freeze({ kind: "unanchored", outcome: testcase.outcome, ...judged.unanchored });
  if (judged?.kind === "not-red") return freeze({ kind: "not-red", ...judged.notRed });
  if (!isFailedReportTestcase(testcase)) return CLEAR_TESTCASE;
  // A failure is observed as one (`classifyObservedTestcase` is never `clear`
  // for it), and one no owed acceptance file holds always blocks.
  const file = observed?.file ?? testcase.file;
  return judged?.kind === "expected-red"
    ? freeze({ kind: "expected-red", contract: judged.contract, phase: judged.phase, file, name: testcase.name, failure: testcase.failure })
    : freeze({ kind: "blocking", file, failed: testcase });
}

/**
 * A check's non-zero exit is excused only when its report shows failures and
 * every one is a collected RED or pending acceptance testcase that the anchor
 * rule does not refuse. The judgment is
 * report-derived: an exit cause that never appears as a failing testcase (a
 * coverage threshold, a chained step, a crash after the report was written)
 * is invisible here, which is why a contract's test runner must be its own
 * project check or the last step of one (`references/executable-models.md`).
 */
function excused(expectation: AcceptanceExpectation, fact: AcceptanceReportFacts): boolean {
  if (fact.kind !== "projected" || fact.otherFailures > 0) return false;
  const failing = fact.testcases.filter(({ outcome }) => outcome === "failed");
  return failing.length > 0 && failing.every((testcase) => classifyObservedTestcase(expectation, testcase).kind === "expected-red");
}

export function judgeAcceptance(
  expectation: AcceptanceExpectation,
  facts: readonly AcceptanceReportFacts[],
): AcceptanceJudgment {
  const failures: AcceptanceFailure[] = [
    ...expectation.unobservable.map(({ contract, reason }) => freeze({ kind: "acceptance-unobservable" as const, contract, reason })),
    ...expectation.contracts.flatMap((expected) => contractFailures(expectation, expected, facts)),
  ];
  return freeze({
    failures: Object.freeze(failures),
    excusedCheckIds: Object.freeze(facts.filter((fact) => excused(expectation, fact)).map(({ checkId }) => checkId)),
  });
}

/**
 * The acceptance a gate judged: the expectation derived from the protected
 * graph and the facts observed from each check's report, bound to its digest.
 * Absent means the gate owed no contract anything — the shape every result
 * written before contracts existed already has — and is the only encoding of
 * that: only `acceptanceObservation` mints one, and it returns none for an
 * expectation that owes nothing.
 */
declare const owingObservation: unique symbol;
export type AcceptanceObservation = Readonly<{
  expectation: AcceptanceExpectation;
  facts: readonly AcceptanceReportFacts[];
}> & Readonly<{ [owingObservation]: true }>;

/** The observation a gate records, or undefined when its expectation owes no
 *  contract anything. Facts are one per check; the producer reads one report
 *  per check and the parser refuses a check named twice. */
export function acceptanceObservation(
  expectation: AcceptanceExpectation,
  facts: readonly AcceptanceReportFacts[],
): AcceptanceObservation | undefined {
  return owesAcceptance(expectation)
    ? freeze({ expectation, facts: Object.freeze([...facts]) }) as AcceptanceObservation
    : undefined;
}

/** The checks whose non-zero exit an observation excuses, and the failures it records. */
export type RecordedAcceptanceVerdict = Readonly<{
  excused: ReadonlySet<string>;
  failures: readonly AcceptanceFailure[];
}>;

/**
 * The testcases that went wrong, when the reports show each of them doing so;
 * else null. A due testcase that no report shows failing was skipped or never
 * ran, and another check may be the one that should have run it.
 */
const shownTestcases = (failure: AcceptanceFailure, observed: readonly ObservedAcceptanceTestcase[]): readonly TestcaseRef[] | null =>
  match(failure)
    .returnType<readonly TestcaseRef[] | null>()
    .with({ kind: "acceptance-not-red" }, ({ testcases }) => testcases)
    .with({ kind: "acceptance-testcase-unanchored" }, (testcase) => [testcase])
    .with({ kind: "acceptance-not-green" }, ({ testcases }) =>
      testcases.every((entry) => observed.some((testcase) => sameTestcase(testcase, entry) && testcase.outcome === "failed")) ? testcases : null)
    .with({ kind: P.union(
      "acceptance-unobservable", "acceptance-not-observed", "acceptance-file-not-collected",
      "acceptance-anchor-untested", "acceptance-testcase-missing",
    ) }, () => null)
    .exhaustive();

/**
 * The checks whose report an acceptance failure of the observation can come
 * from (ADR-0194, ADR-0200). A failure the reports show comes from those that
 * hold its testcases, and a report that cannot be read may hold any failure.
 * Otherwise nothing tells which report should have shown the testcase, so it
 * can be any of them. While a stopped check still owes its report
 * (`isReportOwed`), the testcase is expected there, and only the reports that
 * hold a testcase of the same contract are suspect (and any that cannot be
 * read).
 */
export function suspectReports({ expectation, facts }: AcceptanceObservation, isReportOwed: boolean): ReadonlySet<string> {
  const { failures } = judgeAcceptance(expectation, facts);
  const observed = facts.flatMap((fact) => fact.kind === "projected" ? fact.testcases : []);
  const canHold = (fact: AcceptanceReportFacts, failure: AcceptanceFailure): boolean => {
    if (fact.kind === "unprojectable") return true;
    const shown = shownTestcases(failure, observed);
    if (shown !== null) return fact.testcases.some((testcase) => shown.some((entry) => sameTestcase(testcase, entry)));
    if (!isReportOwed) return true;
    const files = expectation.contracts.find(({ contract }) => contract === failure.contract)?.files ?? [];
    return fact.testcases.some(({ file }) => files.some(({ path }) => path === file));
  };
  return new Set(facts.filter((fact) => failures.some((failure) => canHold(fact, failure))).map(({ checkId }) => checkId));
}

/** What a recorded acceptance observation decides — the one judgment the
 *  completion-suite evaluator and receipt parser share. An absent observation,
 *  a gate owing no contract anything, excuses nothing and records nothing. */
export function recordedAcceptanceVerdict(acceptance: AcceptanceObservation | undefined): RecordedAcceptanceVerdict {
  if (acceptance === undefined) return freeze({ excused: new Set<string>(), failures: Object.freeze([]) });
  const { excusedCheckIds, failures } = judgeAcceptance(acceptance.expectation, acceptance.facts);
  return freeze({ excused: new Set(excusedCheckIds), failures });
}

/** One-line operator rendering of an acceptance failure. */
export function renderAcceptanceFailure(failure: AcceptanceFailure): string {
  const names = (testcases: readonly TestcaseRef[]): string =>
    testcases.map(({ file, name }) => `'${name}' (${file})`).join(", ");
  return match(failure)
    .with({ kind: "acceptance-unobservable" }, ({ contract, reason }) => `${contract}: ${reason}`)
    .with({ kind: "acceptance-not-observed" }, ({ contract, reasons }) =>
      `${contract}: no report ran an acceptance testcase${reasons.length === 0 ? "" : ` (${reasons.join("; ")})`}`)
    .with({ kind: "acceptance-file-not-collected" }, ({ contract, file }) =>
      `${contract}: ${file} yielded no collected testcase — a file that never loads is not a behavioral RED`)
    .with({ kind: "acceptance-testcase-unanchored" }, ({ contract, file, name, anchors }) =>
      `${contract}: testcase '${name}' in ${file} ${unanchoredReason(anchors)}`)
    .with({ kind: "acceptance-anchor-untested" }, ({ contract, file, anchor }) =>
      `${contract}: ${anchor} is declared for ${file} but no testcase there names it`)
    .with({ kind: "acceptance-not-red" }, ({ contract, testcases }) =>
      `${contract}: acceptance testcases pass before any claimant implemented them: ${names(testcases)}`)
    .with({ kind: "acceptance-not-green" }, ({ contract, testcases }) =>
      `${contract}: due acceptance testcases are not passing: ${names(testcases)}`)
    .with({ kind: "acceptance-testcase-missing" }, ({ contract, testcases }) =>
      `${contract}: frozen acceptance testcases no longer run: ${names(testcases)}`)
    .exhaustive();
}
