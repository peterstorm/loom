/**
 * Testcase Comparison (ADR-0118): how a test file that existed at a Task's
 * baseline is decided by what the runner executed, not by its source text.
 *
 * `helper run-tests` passes a modified test file in its ordinary run (the
 * current arm), then runs that file once more at its bytes at the Task's
 * `start_sha`, in an isolated worktree that differs from the workspace in that
 * file only (the baseline arm). Each arm's report is projected to the
 * file's testcase identities (`armObservationOf` in `baseline-arm.ts`), the
 * receipt and the engine-run TestRun fact carry both (`TestcaseComparison`),
 * and settlement compares them (`compareArms`).
 *
 * The two arms come from one runner over one file in one invocation, so a
 * display-name scheme, a parameterized test's generated names and a dynamic
 * test's data are the same on both sides; the only difference is the file's
 * own bytes. Nothing here is read from source.
 *
 * Which files get a baseline arm, and how an arm's run and report are read,
 * is the helper's (`baseline-arm.ts`). This module is what the ledger records
 * and settlement reads: the Guarded Skill Machine's reducer imports it, so it
 * imports nothing of the machine, reads no report and hashes nothing.
 *
 * Pure.
 */

import { parseGitSha, type GitSha } from "./git-sha";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { normalizePlanPath } from "./plan-path-match";
import { hasExactKeys, isRecord } from "./plain-record";

// --- Identities ---

/** The most testcases one arm records for one file; beyond it the arm is `over-budget`. */
export const MAX_RECORDED_TESTCASES = 1000;

/** The longest identity recorded; the helper bounds a longer name to it. */
export const MAX_IDENTITY_LENGTH = 200;

declare const TESTCASE_IDENTITY: unique symbol;

/** One testcase as one runner reported it for one file, bounded to `MAX_IDENTITY_LENGTH`. Only `parseTestcaseIdentity` mints one. */
export type TestcaseIdentity = string & { readonly [TESTCASE_IDENTITY]: true };

/**
 * A recorded identity read back, or null when it is blank or longer than
 * `MAX_IDENTITY_LENGTH`: the one point that mints the brand. The receipt and
 * ledger parsers read through it; the helper bounds a reported name first
 * (`testcaseIdentity` in `baseline-arm.ts`).
 */
export function parseTestcaseIdentity(raw: unknown): TestcaseIdentity | null {
  return typeof raw === "string" && raw.trim() !== "" && raw.length <= MAX_IDENTITY_LENGTH ? (raw as TestcaseIdentity) : null;
}

export const OBSERVED_OUTCOMES = Object.freeze(["passed", "failed", "skipped"] as const);
export type ObservedOutcome = typeof OBSERVED_OUTCOMES[number];

/** One testcase an arm's runner reported for the file, with its outcome. */
export type ObservedTestcase = Readonly<{ identity: TestcaseIdentity; outcome: ObservedOutcome }>;

/**
 * Why an arm yields no identities for the file:
 * - `run-failed`: the arm did not finish with a report (the worktree could not
 *   be made, the runner timed out, was killed, or wrote no report);
 * - `identities-unreported`: its report names no testcase identities (not
 *   JUnit XML or Vitest JSON, or a Vitest assertion without a `fullName`);
 * - `not-attributed`: its report attributes no testcase to the file (a
 *   pytest test class's dotted classname, an ambiguous identity);
 * - `not-collected`: the file failed to load, or its class failed to set up;
 * - `over-budget`: more than `MAX_RECORDED_TESTCASES` testcases.
 */
export const ARM_UNOBSERVED_REASONS = Object.freeze([
  "run-failed",
  "identities-unreported",
  "not-attributed",
  "not-collected",
  "over-budget",
] as const);
export type ArmUnobservedReason = typeof ARM_UNOBSERVED_REASONS[number];

/** What one arm observed of one file's testcases. */
export type ArmObservation =
  | Readonly<{ kind: "observed"; testcases: readonly ObservedTestcase[] }>
  | Readonly<{ kind: "unobserved"; reason: ArmUnobservedReason }>;

export const unobservedArm = (reason: ArmUnobservedReason): ArmObservation => Object.freeze({ kind: "unobserved", reason });

/**
 * One modified test file's two arms in one engine run: the revision its
 * baseline bytes were read at, and what each arm observed. `file` is the
 * repository-relative path the run named.
 */
export type TestcaseComparison = Readonly<{
  file: string;
  baselineRevision: GitSha;
  baseline: ArmObservation;
  current: ArmObservation;
}>;

/**
 * The comparisons one engine run made, one per file it compared. Never
 * empty: a run that compared nothing carries no `testcases` at all, on its
 * receipt and on its TestRun fact alike, so absent is the one way to say
 * "no comparison".
 */
export type TestcaseComparisons = NonEmpty<TestcaseComparison>;

/**
 * What an engine-run TestRun fact records of its comparisons, when it records
 * any: the comparisons, or `unreadable` when the ledger line carried a
 * `testcases` field its parse refused (malformed, truncated, or on an origin
 * that cannot carry one). Unreadable is damaged evidence, not absent evidence:
 * it never credits a test, and a file it leaves undecided names it as its own
 * fallback.
 */
export type RecordedComparisons =
  | Readonly<{ kind: "compared"; comparisons: TestcaseComparisons }>
  | Readonly<{ kind: "unreadable" }>;

export const UNREADABLE_COMPARISONS: RecordedComparisons = Object.freeze({ kind: "unreadable" });

/** A run's comparisons as its TestRun fact records them. */
export const recordedComparisons = (comparisons: TestcaseComparisons): RecordedComparisons =>
  Object.freeze({ kind: "compared", comparisons });

// --- The rule ---

declare const ARM_COMPARISON: unique symbol;

/**
 * What the current arm added beyond the baseline arm, in testcases that ran
 * (passed or failed):
 * - `newRan`: the identities the current arm ran beyond how often the baseline
 *   arm declared them (any outcome), in current-arm order;
 * - `baselineRan`, `currentRan`: how many testcases each arm ran;
 * - `growth`: how far the ran count grew, less each baseline testcase the
 *   current arm now runs (one enabled after the baseline is no new test);
 * - `credited`: the smaller of `newRan`'s length and `growth`, never negative.
 *
 * Only `compareArms` mints one, so `credited` is derived in one place and
 * never exceeds `newRan`'s length or `growth`.
 */
export type ArmComparison = Readonly<{
  newRan: readonly TestcaseIdentity[];
  baselineRan: number;
  currentRan: number;
  growth: number;
  credited: number;
}> & { readonly [ARM_COMPARISON]: true };

type Tally = Readonly<{ declared: number; ran: number }>;

const ran = ({ outcome }: ObservedTestcase): boolean => outcome !== "skipped";

function tallies(arm: readonly ObservedTestcase[]): ReadonlyMap<TestcaseIdentity, Tally> {
  const byIdentity = new Map<TestcaseIdentity, Tally>();
  for (const testcase of arm) {
    const { declared, ran: ranSoFar } = byIdentity.get(testcase.identity) ?? { declared: 0, ran: 0 };
    byIdentity.set(testcase.identity, { declared: declared + 1, ran: ranSoFar + (ran(testcase) ? 1 : 0) });
  }
  return byIdentity;
}

/**
 * Compare a modified test file's arms (ADR-0118). A testcase is new when the
 * current arm ran an identity the baseline arm did not declare, and only as
 * many are credited as the file's count of testcases that ran grew, a test
 * enabled after the baseline not counted. So a renamed or replaced test (one
 * leaves, one arrives), a parameter row whose insertion shifts every display
 * index, and a test enabled after the baseline credit nothing beyond that
 * growth; a test the runner skipped never ran, so it neither counts nor pays
 * for a replaced one.
 */
export function compareArms(baseline: readonly ObservedTestcase[], current: readonly ObservedTestcase[]): ArmComparison {
  const before = tallies(baseline);
  const after = tallies(current);
  const unmatched = new Map([...before].map(([identity, { declared }]) => [identity, declared] as const));
  const newRan: TestcaseIdentity[] = [];
  for (const testcase of current) {
    if (!ran(testcase)) continue;
    const left = unmatched.get(testcase.identity) ?? 0;
    if (left > 0) unmatched.set(testcase.identity, left - 1);
    else newRan.push(testcase.identity);
  }
  const baselineRan = baseline.filter(ran).length;
  const currentRan = current.filter(ran).length;
  // A baseline testcase that runs now and did not then: matched, so never new, and never growth.
  const enabled = [...before].reduce((sum, [identity, { declared, ran: ranBefore }]) =>
    sum + Math.max(0, Math.min(after.get(identity)?.ran ?? 0, declared) - ranBefore), 0);
  const growth = currentRan - baselineRan - enabled;
  return Object.freeze({
    newRan: Object.freeze(newRan),
    baselineRan,
    currentRan,
    growth,
    credited: Math.max(0, Math.min(newRan.length, growth)),
  }) as ArmComparison;
}

// --- The wire form ---

const COMPARISON_KEYS = ["file", "baselineRevision", "baseline", "current"] as const;
const OBSERVED_KEYS = ["kind", "testcases"] as const;
const UNOBSERVED_KEYS = ["kind", "reason"] as const;
const TESTCASE_KEYS = ["identity", "outcome"] as const;
const RECORDED_KEYS = ["kind", "comparisons"] as const;

const isOneOf = <T extends string>(values: readonly T[], raw: unknown): raw is T =>
  typeof raw === "string" && (values as readonly string[]).includes(raw);

function parseObservedTestcase(raw: unknown): ObservedTestcase | null {
  if (!isRecord(raw) || !hasExactKeys(raw, TESTCASE_KEYS)) return null;
  const { identity, outcome } = raw;
  const minted = parseTestcaseIdentity(identity);
  return minted !== null && isOneOf(OBSERVED_OUTCOMES, outcome)
    ? Object.freeze({ identity: minted, outcome })
    : null;
}

function parseArm(raw: unknown): ArmObservation | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === "unobserved") {
    return hasExactKeys(raw, UNOBSERVED_KEYS) && isOneOf(ARM_UNOBSERVED_REASONS, raw.reason) ? unobservedArm(raw.reason) : null;
  }
  if (raw.kind !== "observed" || !hasExactKeys(raw, OBSERVED_KEYS) || !Array.isArray(raw.testcases)) return null;
  const entries: readonly unknown[] = raw.testcases;
  if (entries.length > MAX_RECORDED_TESTCASES) return null;
  const testcases = entries.map(parseObservedTestcase);
  return testcases.every((testcase): testcase is ObservedTestcase => testcase !== null)
    ? Object.freeze({ kind: "observed", testcases: Object.freeze(testcases) })
    : null;
}

function parseComparison(raw: unknown): TestcaseComparison | null {
  if (!isRecord(raw) || !hasExactKeys(raw, COMPARISON_KEYS)) return null;
  const { file } = raw;
  const baselineRevision = parseGitSha(raw.baselineRevision);
  if (typeof file !== "string" || file === "" || baselineRevision === null) return null;
  const baseline = parseArm(raw.baseline);
  const current = parseArm(raw.current);
  return baseline === null || current === null ? null : Object.freeze({ file, baselineRevision, baseline, current });
}

/**
 * The comparisons a receipt carries, re-minted from exactly their fields: the
 * list (empty when the run compared nothing, which the receipt's schema 2
 * writes as `[]`), or null when any is malformed or two name one file. A
 * comparison is all or nothing, so a damaged one never credits a test.
 */
export function parseTestcaseComparisons(raw: unknown): readonly TestcaseComparison[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: readonly unknown[] = raw;
  const comparisons = entries.map(parseComparison);
  if (!comparisons.every((comparison): comparison is TestcaseComparison => comparison !== null)) return null;
  return new Set(comparisons.map(({ file }) => normalizePlanPath(file))).size === comparisons.length
    ? Object.freeze(comparisons)
    : null;
}

/**
 * A ledger TestRun line's `testcases` field, present: its comparisons,
 * re-minted through the receipt's own parser, or `unreadable` when it is not
 * exactly a `compared` record holding at least one well-formed comparison.
 */
export function parseRecordedComparisons(raw: unknown): RecordedComparisons {
  if (!isRecord(raw) || !hasExactKeys(raw, RECORDED_KEYS) || raw.kind !== "compared") return UNREADABLE_COMPARISONS;
  const parsed = parseTestcaseComparisons(raw.comparisons);
  const comparisons = parsed === null ? null : nonEmpty(parsed);
  return comparisons === null ? UNREADABLE_COMPARISONS : recordedComparisons(comparisons);
}
