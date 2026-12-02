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

import { isExactGitSha } from "./git-sha";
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
  baselineRevision: string;
  baseline: ArmObservation;
  current: ArmObservation;
}>;

/**
 * A TestRun fact's `testcases` field, as a spread: present only when the run
 * compared a file, so every other TestRun line keeps its shape.
 */
export const testcasesField = (
  comparisons: readonly TestcaseComparison[],
): Readonly<{ testcases?: readonly TestcaseComparison[] }> => (comparisons.length === 0 ? {} : { testcases: comparisons });

// --- The rule ---

/**
 * What the current arm added beyond the baseline arm: `newRan` lists the
 * identities the current arm ran (passed or failed) beyond how often the
 * baseline arm declared them (any outcome), in current-arm order; `growth` is
 * how many more testcases the current arm declared; `credited` is the smaller
 * of the two, never negative.
 */
export type ArmComparison = Readonly<{ newRan: readonly TestcaseIdentity[]; growth: number; credited: number }>;

/**
 * Compare a modified test file's arms (ADR-0118). A testcase is new when the
 * current arm ran an identity the baseline arm did not declare, and only as
 * many are credited as the file's testcase count grew. So a renamed or
 * replaced test (one leaves, one arrives), a parameter row whose insertion
 * shifts every display index, and a test enabled after the baseline credit
 * nothing beyond the count's growth; a test the runner skipped never ran.
 */
export function compareArms(baseline: readonly ObservedTestcase[], current: readonly ObservedTestcase[]): ArmComparison {
  const declared = new Map<TestcaseIdentity, number>();
  for (const { identity } of baseline) declared.set(identity, (declared.get(identity) ?? 0) + 1);
  const newRan: TestcaseIdentity[] = [];
  for (const { identity, outcome } of current) {
    if (outcome === "skipped") continue;
    const left = declared.get(identity) ?? 0;
    if (left > 0) declared.set(identity, left - 1);
    else newRan.push(identity);
  }
  const growth = current.length - baseline.length;
  return Object.freeze({ newRan: Object.freeze(newRan), growth, credited: Math.max(0, Math.min(newRan.length, growth)) });
}

// --- The wire form ---

const COMPARISON_KEYS = ["file", "baselineRevision", "baseline", "current"] as const;
const OBSERVED_KEYS = ["kind", "testcases"] as const;
const UNOBSERVED_KEYS = ["kind", "reason"] as const;
const TESTCASE_KEYS = ["identity", "outcome"] as const;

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
  const { file, baselineRevision } = raw;
  if (typeof file !== "string" || file === "" || !isExactGitSha(baselineRevision)) return null;
  const baseline = parseArm(raw.baseline);
  const current = parseArm(raw.current);
  return baseline === null || current === null ? null : Object.freeze({ file, baselineRevision, baseline, current });
}

/**
 * The comparisons a receipt or a ledger TestRun line carries, re-minted from
 * exactly their fields, or null when any is malformed or two name one file:
 * a comparison is all or nothing, so a damaged one never credits a test.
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
