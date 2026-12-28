/**
 * Where a run stands with its coverage critic (ADR-0218): the record
 * `critic.json` keeps of the critic's last answer, and the ONE derivation of what
 * that answer is worth against the ledger as it is now.
 *
 * The ledger alone cannot say that coverage was judged: with no critic, or one
 * whose answer named no work and did not stop, it looks the same as after a
 * critic that found nothing left. So the answer is recorded with the hunts it
 * judged, and only a current `no-work-remains` supports a complete run
 * (`security-run-report`).
 *
 * What the record proves is that an answer was merged, not that a critic was
 * spawned to give it (ADR-0218).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import { type DomainResult, failure } from "./orchestration-contract/identity";
import {
  SECURITY_AUDIT_LIMITS,
  SECURITY_INCOMPLETE_REASONS,
  canonicalCoverageId,
  expecting,
  isWireRecord,
  parseWire,
  positiveIntegerSchema,
  visibleTextSchema,
  type SecurityIncompleteReason,
  type WireViolation,
} from "./security-audit-contract";
import { isSettledUnit, type CoverageCriticResult, type CoverageGap, type CoverageLedger } from "./security-coverage";

// --- The record ---

const recordVersion = z.literal(1, expecting("expected 1"));
const coverageIdSchema = z.string(expecting("expected a coverage ID"));

/** Every hunt the critic had before it. A unit settles once per wave, so its id
 *  and wave name one hunt. */
const judgedSchema = z
  .array(z.strictObject({ coverageId: coverageIdSchema, wave: positiveIntegerSchema }).readonly())
  .max(SECURITY_AUDIT_LIMITS.units)
  .readonly();

const ANSWERS = ["no-work-remains", "work-remains", "waived"] as const;

const criticRecordSchema = z
  .discriminatedUnion(
    "answer",
    [
      z.strictObject({ schemaVersion: recordVersion, answer: z.literal("no-work-remains"), judged: judgedSchema }),
      z.strictObject({
        schemaVersion: recordVersion,
        answer: z.literal("work-remains"),
        /** The units the critic proposed or sent back, whether or not the ledger already held them. */
        namedUnits: z.array(coverageIdSchema).min(1).readonly(),
        judged: judgedSchema,
      }),
      z.strictObject({
        schemaVersion: recordVersion,
        answer: z.literal("waived"),
        cause: z.enum(SECURITY_INCOMPLETE_REASONS, expecting(`expected one of ${SECURITY_INCOMPLETE_REASONS.join(", ")}`)),
        reason: visibleTextSchema,
      }),
    ],
    { error: (issue) => (isWireRecord(issue.input) ? `expected one of ${ANSWERS.join(", ")}` : "expected an object") },
  )
  .readonly();

/** The run's last word on its critic: an answer that was merged, or the waiver
 *  that stands in for one. */
export type CriticRecord = z.output<typeof criticRecordSchema>;

export type CriticRecordError = Readonly<{ kind: "invalid-critic-record"; violations: readonly WireViolation[] }>;

export function parseCriticRecord(raw: unknown): DomainResult<CriticRecord, CriticRecordError> {
  const parsed = parseWire(criticRecordSchema, raw, "");
  return parsed.ok ? parsed : failure({ kind: "invalid-critic-record", violations: parsed.error });
}

/** The waiver of a run no critic will judge, refused when it does not say why. */
export const waiveCritic = (waiver: Readonly<{ cause: SecurityIncompleteReason; reason: string }>): DomainResult<CriticRecord, CriticRecordError> =>
  parseCriticRecord({ schemaVersion: 1, answer: "waived", ...waiver });

/**
 * The record of one answer, taken from the ledger the critic judged: BEFORE the
 * merge, because the merge archives the hunts it sends back. A proposal for a
 * cell the ledger already holds stays named: the critic said work remains, and a
 * repeated merge must record what the first one did.
 */
export function criticRecordOf(judgedLedger: CoverageLedger, critic: CoverageCriticResult): CriticRecord {
  const judged = judgedLedger.filter(isSettledUnit).map(({ coverage_id: coverageId, wave }) => ({ coverageId, wave }));
  return critic.answer === "no-work-remains"
    ? { schemaVersion: 1, answer: critic.answer, judged }
    : {
        schemaVersion: 1,
        answer: critic.answer,
        namedUnits: [...new Set([...critic.missingUnits.map(({ refs }) => canonicalCoverageId(refs)), ...critic.reassignIds])],
        judged,
      };
}

// --- The standing ---

export type CriticStanding =
  /** No answer was merged: a new run, or one older than the record. */
  | Readonly<{ kind: "never-merged" }>
  /** A hunt settled that the last answer did not judge: the units, in ledger order. */
  | Readonly<{ kind: "outdated"; unjudged: readonly string[] }>
  /** The last answer named work. `open` is what of it is not a disclosed gap. */
  | Readonly<{ kind: "work-remains"; namedUnits: readonly string[]; open: readonly string[] }>
  | Readonly<{ kind: "no-work-remains" }>
  | Readonly<{ kind: "waived"; cause: SecurityIncompleteReason; reason: string }>;

/** The standing of `record` (null when the run holds none) against `ledger`.
 *  Only a settled hunt makes an answer outdated: a deferral adds no evidence for
 *  a critic to judge. A named unit the ledger does not hold is open. */
export function criticStandingOf(record: CriticRecord | null, ledger: CoverageLedger): CriticStanding {
  if (record === null) return { kind: "never-merged" };
  if (record.answer === "waived") return { kind: "waived", cause: record.cause, reason: record.reason };
  const judged = new Map(record.judged.map(({ coverageId, wave }) => [coverageId, wave]));
  const unjudged = ledger.filter((unit) => isSettledUnit(unit) && judged.get(unit.coverage_id) !== unit.wave).map((unit) => unit.coverage_id);
  if (unjudged.length > 0) return { kind: "outdated", unjudged };
  if (record.answer === "no-work-remains") return { kind: "no-work-remains" };
  const deferred = new Set(ledger.filter((unit) => unit.status === "deferred").map((unit) => unit.coverage_id));
  return { kind: "work-remains", namedUnits: record.namedUnits, open: record.namedUnits.filter((id) => !deferred.has(id)) };
}

const NEW_ANSWER = "merge a critic's answer with `merge-critic`, or record why none will judge this coverage with " +
  "`waive-critic --cause <token> --reason <text>`, which publishes the run as incomplete; " +
  `the tokens are ${SECURITY_INCOMPLETE_REASONS.join(", ")}`;

/** What the critic's standing keeps a run from publishing with: at most one gap. */
export const criticGaps = (standing: CriticStanding): readonly CoverageGap[] =>
  match(standing)
    .returnType<readonly CoverageGap[]>()
    .with({ kind: "never-merged" }, () => [{ fact: "no coverage critic's answer was merged", remedy: NEW_ANSWER }])
    .with({ kind: "outdated" }, ({ unjudged }) =>
      [{ fact: `the coverage critic's last answer predates the hunt of ${unjudged.join(", ")}`, remedy: NEW_ANSWER }])
    .with({ kind: "work-remains" }, ({ open }) => (open.length === 0 ? [] : [{
      fact: `the coverage critic's last answer says work remains: ${open.join(", ")}`,
      remedy: `hunt or \`defer\` each planned one; after a hunt, or for one that is neither, ${NEW_ANSWER}`,
    }]))
    .with({ kind: "no-work-remains" }, { kind: "waived" }, () => [])
    .exhaustive();

/** The standing as the report and `status` print it. */
export const describeCriticStanding = (standing: CriticStanding): string =>
  match(standing)
    .with({ kind: "never-merged" }, () => "no answer was merged")
    .with({ kind: "outdated" }, ({ unjudged }) => `the last answer predates the hunt of ${unjudged.join(", ")}`)
    .with({ kind: "work-remains" }, ({ namedUnits, open }) =>
      (open.length === 0 ? `reported remaining work, all of it deferred: ${namedUnits.join(", ")}` : `reported remaining work: ${open.join(", ")}`))
    .with({ kind: "no-work-remains" }, () => "reported no remaining work")
    .with({ kind: "waived" }, ({ cause, reason }) => `waived (\`${cause}\`) — ${reason}`)
    .exhaustive();
