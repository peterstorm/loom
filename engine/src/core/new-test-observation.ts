/**
 * New-Test Observation (ADR-0112, ADR-0118): how settlement decides the
 * `new-tests` Proof Obligation.
 *
 * New tests are decided from what a trusted run executed wherever a run can
 * tell, and from source text only where it cannot:
 *
 * - **A created file.** It has no testcase at the Task's baseline, so every
 *   testcase a trusted run executed from it is new
 *   (`runObservedNewTestFiles`). The rule reads no declaration, so it holds
 *   for any runner whose structured report names the file in a form
 *   `attributeReportedFile` maps to it (Surefire and Gradle by JVM class;
 *   Vitest, Bun and Mocha by path), whatever declared the tests.
 * - **A modified file.** The engine run that passed it also ran it at its
 *   bytes at the Task's `start_sha` (its baseline arm) and recorded both
 *   arms' testcase identities. The testcases it ran beyond the baseline arm,
 *   up to how far the file's ran count grew beyond baseline testcases
 *   enabled since (`compareArms`), are new
 *   (`decideModifiedTestFiles` in `modified-test-file-decision.ts`).
 * - **Source text.** Every other file, and a modified file no run compared
 *   (with a typed fallback), counts the declarations the diff adds
 *   (`new-test-source-text.ts`). The JVM's built-in test annotations widen to
 *   the repository's own meta-annotations of them only when they leave new
 *   tests unobserved (`decideNewTestEvidence`).
 *
 * A file a run decided is judged by the run alone: its added lines leave the
 * source-text count, so a declaration-looking line the runner never executed
 * counts for nothing. Either way the diff must add an assertion, so empty
 * stubs are refused.
 *
 * Pure, except that `decideNewTestEvidence` calls the annotation-source
 * supplier its shell passes, at most once.
 */

import { parseNewTestEvidence, type NewTestEvidence } from "../types";
import type { Evidence } from "../machine/types";
import type { GitSha } from "./git-sha";
import {
  decideModifiedTestFiles,
  describeModifiedFileFallback,
  type ModifiedFileDecision,
} from "./modified-test-file-decision";
import type { DomainResult } from "./orchestration-contract";
import type { RunRef } from "./red-then-green-types";
import { passingTestFilesRun } from "./test-files-pass";
import { ranTestcases } from "./test-files-run-verdict";
import type { TestEvidencePolicy } from "./test-evidence-policy";
import type { TestcaseIdentity } from "./testcase-comparison";
import type { NewTestWaiverReason, VerificationRequirement } from "./verification-policy";
import {
  addedJvmAnnotationNames,
  countAssertions,
  countNewTests,
  countUnattributableDiffFiles,
  JVM_TEST_ANNOTATIONS,
  testDefiningJvmAnnotations,
  type CreatedFile,
  type JvmAnnotationSource,
  type ModifiedFile,
  type TestCount,
} from "./new-test-source-text";

// --- The run ---

/**
 * The attempt epoch's ledger as new-test observation reads it: its ordered
 * events, the repository root reported paths are made relative to, and the
 * TaskGraph's test-evidence policy (`admitsTestRun`), the one admission rule
 * I6 and test-files-pass read too.
 */
export type NewTestRunEvidence = Readonly<{
  events: readonly Evidence[];
  repositoryRoot: string;
  policy: TestEvidencePolicy;
}>;

declare const RAN_TESTCASE_COUNT: unique symbol;

/** How many of a created file's testcases a trusted green run ran: at least one. */
export type RanTestcaseCount = number & { readonly [RAN_TESTCASE_COUNT]: true };

/** A ran count, or null when it is not a whole number of at least one: no testcase ran, so no new test was observed. */
export const ranTestcaseCount = (ran: number): RanTestcaseCount | null =>
  Number.isSafeInteger(ran) && ran >= 1 ? (ran as RanTestcaseCount) : null;

/** A created file a trusted run observed new testcases in: how many ran and passed, and in which run. */
export type RunObservedTestFile = Readonly<{ file: CreatedFile; ran: RanTestcaseCount; run: RunRef }>;

/**
 * The created files whose testcases a trusted run observed, in `createdFiles`
 * order. A file is observed by the run test-files-pass finds passing for that
 * one file (`passingTestFilesRun`, ADR-0106): the first admitted run after the
 * epoch's last write to it that collected it, ran at least one of its
 * testcases, failed none, and exited 0. Every testcase of a created file is
 * new, so `ran` counts them all.
 */
export function runObservedNewTestFiles(
  events: readonly Evidence[],
  createdFiles: readonly CreatedFile[],
  repositoryRoot: string,
  policy: TestEvidencePolicy,
): readonly RunObservedTestFile[] {
  return Object.freeze(createdFiles.flatMap((file) => {
    const passing = passingTestFilesRun(events, [file], repositoryRoot, policy);
    if (passing === null) return [];
    // A passing run ran at least one testcase of every file it judged, so
    // `ran` is null only if that invariant broke; the file then observes
    // nothing, which can fail an attempt but never credit a test.
    const ran = ranTestcaseCount(ranTestcases(passing.results.get(file) ?? []));
    return ran === null ? [] : [Object.freeze({ file, ran, run: passing.ref })];
  }));
}

// --- The repository's annotation declarations ---

/** A Java source the annotation lookup left unread, and why. */
export type UnreadJvmAnnotationSource = Readonly<{
  path: string;
  reason: "not-a-regular-file" | "over-read-budget" | "unreadable";
}>;

/**
 * What reading the repository's annotation declarations returned: the sources
 * read and those left unread, or why they could not be listed.
 */
export type JvmAnnotationSourcesRead =
  | Readonly<{ ok: true; sources: readonly JvmAnnotationSource[]; unread: readonly UnreadJvmAnnotationSource[] }>
  | Readonly<{ ok: false; error: string }>;

const UNREAD_REASON: Readonly<Record<UnreadJvmAnnotationSource["reason"], string>> = Object.freeze({
  "not-a-regular-file": "not a regular file",
  "over-read-budget": "over the read budget",
  unreadable: "unreadable",
});

// --- The verdict ---

export type NewTestRequirement = boolean | undefined | VerificationRequirement<NewTestWaiverReason>;

/** The waiver verdict when the Task's Verification Policy waives new tests, else null. */
export function waivedNewTestEvidence(requirement: NewTestRequirement): NewTestEvidence | null {
  let reason: NewTestWaiverReason | null = null;
  if (requirement === false) reason = "legacy-new-tests-required-false";
  else if (typeof requirement === "object" && requirement.kind === "waived") {
    reason = requirement.reason;
  }
  return reason === null
    ? null
    : parseNewTestEvidence(false, `verification_policy.new_tests waived: ${reason}`);
}

/** What one pass knows besides the diff. */
type NewTestObservations = Readonly<{
  runObserved: readonly RunObservedTestFile[];
  modified: readonly ModifiedFileDecision[];
  jvmTestAnnotations: ReadonlySet<string>;
  /** Annotation declarations left unread, named when new tests stay unobserved. */
  unreadDeclarations: readonly UnreadJvmAnnotationSource[];
}>;

/** No run observed anything, and only the built-in JVM annotations are known. */
const SOURCE_TEXT_ONLY: NewTestObservations = Object.freeze({
  runObserved: Object.freeze([]),
  modified: Object.freeze([]),
  jvmTestAnnotations: JVM_TEST_ANNOTATIONS,
  unreadDeclarations: Object.freeze([]),
});

type RunComparedModifiedFile = Extract<ModifiedFileDecision, { kind: "run-compared" }>;
type SourceTextModifiedFile = Extract<ModifiedFileDecision, { kind: "source-text" }>;

const decisionsOf = <K extends ModifiedFileDecision["kind"]>(observations: NewTestObservations, kind: K) =>
  observations.modified.filter((decision): decision is Extract<ModifiedFileDecision, { kind: K }> => decision.kind === kind);

/** The modified files a run compared, split by whether it credited a new testcase. */
const runCompared = (observations: NewTestObservations, credited: boolean): readonly RunComparedModifiedFile[] =>
  decisionsOf(observations, "run-compared").filter(({ comparison }) => (comparison.credited > 0) === credited);

/** The files a run decided, created or modified: source text reads none of their added lines. */
const decidedByRun = (observations: NewTestObservations): ReadonlySet<string> => new Set([
  ...observations.runObserved.map(({ file }) => file),
  ...decisionsOf(observations, "run-compared").map(({ file }) => file),
]);

const sourceTextDetails = (tests: TestCount): string => [
  tests.java > 0 ? `java: ${tests.java} test-defining annotations` : "",
  tests.ts > 0 ? `ts: ${tests.ts} it/test` : "",
  tests.python > 0 ? `python: ${tests.python} test functions` : "",
  tests.rust > 0 ? `rust: ${tests.rust} test attributes` : "",
  tests.lua > 0 ? `lua: ${tests.lua} it/test` : "",
  tests.csharp > 0 ? `csharp: ${tests.csharp} test attributes` : "",
  tests.powershell > 0 ? `powershell: ${tests.powershell} It` : "",
].filter(Boolean).join("; ");

const presentParts = (...parts: readonly (string | null)[]): string =>
  parts.filter((part): part is string => part !== null).join("; ");

/** The identities named in a verdict; the rest are counted. */
const NAMED_IDENTITIES = 3;

const namedIdentities = (identities: readonly TestcaseIdentity[]): string =>
  identities.length <= NAMED_IDENTITIES
    ? identities.join(", ")
    : `${identities.slice(0, NAMED_IDENTITIES).join(", ")} and ${identities.length - NAMED_IDENTITIES} more`;

function runObservedDetails(created: readonly RunObservedTestFile[], modified: readonly RunComparedModifiedFile[]): string | null {
  if (created.length === 0 && modified.length === 0) return null;
  const total = created.reduce((sum, { ran }) => sum + ran, 0) + modified.reduce((sum, { comparison }) => sum + comparison.credited, 0);
  const files = [
    ...created.map(({ file, ran }) => `${file}: ${ran}`),
    ...modified.map(({ file, comparison }) => `${file}: ${comparison.credited} beyond its baseline run (${namedIdentities(comparison.newRan)})`),
  ];
  return `${total} new testcases ran and passed in a trusted run (${files.join("; ")})`;
}

const runRefutedNote = (refuted: readonly RunComparedModifiedFile[]): string | null =>
  refuted.length === 0
    ? null
    : "the trusted run compared each with its baseline run and found no new testcase it ran: " +
      refuted.map(({ file, comparison }) => `${file} (${comparison.baselineRan} testcases ran at the baseline, ${comparison.currentRan} now)`).join(", ");

/**
 * The modified files a passing run judged but could not compare. A file no
 * trusted run passed is not named: every modified source file is one.
 */
const fallbackNote = (fallbacks: readonly SourceTextModifiedFile[]): string | null => {
  const named = fallbacks.filter(({ fallback }) => fallback.kind !== "no-trusted-passing-run");
  return named.length === 0
    ? null
    : "source text decided, as no run compared them with their baseline: " +
      named.map(({ file, fallback }) => `${file} (${describeModifiedFileFallback(fallback)})`).join(", ");
};

/** Why nothing was observed: unprojectable paths first, else no declaration source text read. */
function noneObserved(unattributable: number, runCompared: boolean): string {
  if (unattributable > 0) {
    return `new-test evidence could not be projected for ${unattributable} modified file(s) with unattributable Git patch paths; ` +
      "test declarations in them are neither confirmed nor denied";
  }
  return runCompared
    ? "no test declarations found in modified files outside those a trusted run compared"
    : "no test declarations found in modified files";
}

const unreadDeclarationsNote = (unread: readonly UnreadJvmAnnotationSource[]): string | null =>
  unread.length === 0
    ? null
    : "annotation declarations left unread, so a test annotation they declare is not counted: " +
      unread.map(({ path, reason }) => `${path} (${UNREAD_REASON[reason]})`).join(", ");

/**
 * One pass's verdict. New tests are observed when a trusted run credited new
 * testcases to a file the Task created or modified, or the diff adds a test
 * declaration outside the files a run decided (`countNewTests` over
 * `observations.jvmTestAnnotations`); either way the diff must add an
 * assertion.
 *
 * The zero arms distinguish "no test declarations" from "test evidence could
 * not be projected": files with unattributable Git patch paths (malformed or
 * undecodable, including C-quoted non-UTF-8 names) contribute nothing to any
 * count, so their absence is named instead of being published as a false
 * claim about what the modified files contain. They also name each file a
 * run refuted, and each a run passed but could not compare.
 */
function judgeNewTests(diff: string, observations: NewTestObservations): NewTestEvidence {
  const tests = countNewTests(diff, observations.jvmTestAnnotations, decidedByRun(observations));
  const unattributable = countUnattributableDiffFiles(diff);
  const fromRun = runObservedDetails(observations.runObserved, runCompared(observations, true));
  const observed = fromRun !== null || tests.total > 0;
  const assertions = observed ? countAssertions(diff) : 0;
  if (observed && assertions > 0) {
    if (fromRun === null) {
      return parseNewTestEvidence(true, `${tests.total} new test methods, ${assertions} assertions (${sourceTextDetails(tests)})`);
    }
    const fromSource = tests.total > 0 ? `${tests.total} new test methods (${sourceTextDetails(tests)})` : null;
    return parseNewTestEvidence(true, `${presentParts(fromRun, fromSource)}, ${assertions} assertions`);
  }
  if (observed) {
    const stubs = presentParts(fromRun, tests.total > 0 ? `${tests.total} test methods` : null);
    return parseNewTestEvidence(
      false,
      unattributable > 0
        ? `${stubs} but 0 assertions (empty stubs?); additionally, ${unattributable} modified file(s) had unattributable Git patch paths and their added lines are excluded from every count`
        : `${stubs} but 0 assertions (empty stubs?)`,
    );
  }
  const refuted = runCompared(observations, false);
  return parseNewTestEvidence(false, presentParts(
    noneObserved(unattributable, refuted.length > 0),
    runRefutedNote(refuted),
    fallbackNote(decisionsOf(observations, "source-text")),
    unreadDeclarationsNote(observations.unreadDeclarations),
  ));
}

/** The source-text verdict over already-collected diff bytes, with the built-in JVM annotations and no run. */
export function analyzeNewTests(diff: string, requirement: NewTestRequirement): NewTestEvidence {
  return waivedNewTestEvidence(requirement) ?? judgeNewTests(diff, SOURCE_TEXT_ONLY);
}

// --- The decision ---

/** Everything new-test observation decides from, besides the repository's annotation declarations. */
export type NewTestObservationInput = Readonly<{
  /** The Task's cumulative diff: every arm the shell collected, joined. */
  diff: string;
  requirement: NewTestRequirement;
  /** The files the diff creates against the Task's baseline. */
  createdFiles: readonly CreatedFile[];
  /** The files the diff changes in place, none of them created against the Task's baseline. */
  modifiedFiles: readonly ModifiedFile[];
  /** The Task's `start_sha`, the revision a baseline arm must have run; null when it records no exact one. */
  baselineRevision: GitSha | null;
  /** The attempt epoch's ledger, or null when none was read: no run then observes anything. */
  runs: NewTestRunEvidence | null;
}>;

/** The repository's annotation declarations were needed and could not be listed. */
export type AnnotationSourcesUnreadable = Readonly<{ kind: "annotation-sources-unreadable"; message: string }>;

type NewTestDecision = DomainResult<NewTestEvidence, AnnotationSourcesUnreadable>;

const decided = (value: NewTestEvidence): NewTestDecision => Object.freeze({ ok: true, value });

/** Whether an added Java test line outside the run-decided files applies an
 *  annotation the built-in set does not name: only then can the repository's
 *  meta-annotations change the count. */
const appliesUnknownJvmAnnotation = (diff: string, runDecided: ReadonlySet<string>): boolean =>
  [...addedJvmAnnotationNames(diff, runDecided)].some((name) => !JVM_TEST_ANNOTATIONS.has(name));

/**
 * The `new-tests` verdict, in two passes. The first reads the runs and the
 * built-in JVM test annotations. Only when it leaves new tests unobserved and
 * an added Java test line source text still reads applies another annotation
 * does the second pass call `readAnnotationSources` and widen the set with
 * the repository's meta-annotations; an ordinary settlement never calls it. A
 * waived requirement reads nothing. A failed read is an error, never a
 * verdict.
 */
export function decideNewTestEvidence(
  input: NewTestObservationInput,
  readAnnotationSources: () => JvmAnnotationSourcesRead,
): NewTestDecision {
  const waiver = waivedNewTestEvidence(input.requirement);
  if (waiver !== null) return decided(waiver);
  const runObserved = input.runs === null
    ? []
    : runObservedNewTestFiles(input.runs.events, input.createdFiles, input.runs.repositoryRoot, input.runs.policy);
  const modified = decideModifiedTestFiles(input.runs, input.modifiedFiles, input.baselineRevision);
  const fromRuns: NewTestObservations = { ...SOURCE_TEXT_ONLY, runObserved, modified };
  const builtIn = judgeNewTests(input.diff, fromRuns);
  if (builtIn.written || !appliesUnknownJvmAnnotation(input.diff, decidedByRun(fromRuns))) return decided(builtIn);
  const read = readAnnotationSources();
  if (!read.ok) {
    return Object.freeze({ ok: false, error: Object.freeze({ kind: "annotation-sources-unreadable", message: read.error }) });
  }
  return decided(judgeNewTests(input.diff, {
    ...fromRuns,
    jvmTestAnnotations: testDefiningJvmAnnotations(read.sources),
    unreadDeclarations: read.unread,
  }));
}
