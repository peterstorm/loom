/**
 * Where a run stands with its coverage critic (ADR-0218): the brief that says
 * which hunts a critic judges, the record `critic.json` keeps of its last answer,
 * and the ONE derivation of what that answer is worth against the ledger as it is
 * now.
 *
 * The ledger alone cannot say that coverage was judged: with no critic it looks
 * the same as after a critic that found nothing left. So the answer is recorded
 * with the hunts it judged, and only a current `no-work-remains` supports a
 * complete run (`security-run-report`).
 *
 * What the record proves is that an answer was merged that states the brief of
 * the hunts it is recorded with, not that a critic was spawned to give it
 * (ADR-0218).
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import { z } from "zod/v4";
import { canonicalDigest } from "./digest";
import { type DomainResult, type NonEmpty, concatNonEmpty, failure, isNonEmpty, mapNonEmpty, nonEmptyOf, success } from "./orchestration-contract/identity";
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
import {
  causedDeferrals,
  isHuntedUnit,
  type CoverageCriticResult,
  type CoverageGap,
  type CoverageLedger,
  type CriticWork,
} from "./security-coverage";

// --- The brief ---

/**
 * The id of the brief for a run's hunts as they are now. It is derived from the
 * run and from every hunted unit whole, so it changes when a hunt settles, is
 * sent back or gets other evidence, and at nothing else: an assignment or a
 * deferral adds nothing to judge.
 *
 * It is short because a critic copies it by hand. It guards against an answer
 * about other hunts, not against a forger: whoever can print a brief can state it.
 */
export const criticBriefId = (runId: string, ledger: CoverageLedger): string =>
  `critic-${canonicalDigest([runId, ledger.filter(isHuntedUnit)]).slice(0, 12)}`;

/** The brief a critic is spawned with. */
export function renderCriticBrief(run: Readonly<{ runId: string; directory: string }>, ledger: CoverageLedger): string {
  const hunted = ledger.filter(isHuntedUnit);
  const inFlight = ledger.filter((unit) => unit.status === "in_progress").map((unit) => unit.coverage_id);
  return [
    `critic brief ${criticBriefId(run.runId, ledger)}`,
    "State that id as `brief` in your answer, copied exactly.",
    `Judge the coverage of security-audit run ${run.runId}, in ${run.directory}.`,
    "",
    `Hunts to judge: ${hunted.length}`,
    ...hunted.map((unit) => `- ${unit.coverage_id} (${unit.status}, wave ${unit.wave})`),
    ...(inFlight.length === 0 ? [] : ["", `Still in flight: ${inFlight.join(", ")}. An answer merged after one of these settles is refused.`]),
  ].join("\n");
}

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
        /** The units the critic proposed or sent back, whether or not the ledger already
         *  held them. No upper bound: it joins two bounded lists, and what is written must be readable. */
        namedUnits: z.tuple([coverageIdSchema], coverageIdSchema, expecting("expected a list of coverage IDs")).readonly(),
        judged: judgedSchema,
      }),
      z.strictObject({
        schemaVersion: recordVersion,
        answer: z.literal("waived"),
        cause: z.enum(SECURITY_INCOMPLETE_REASONS, expecting(`expected one of ${SECURITY_INCOMPLETE_REASONS.join(", ")}`)),
        reason: visibleTextSchema,
        /** The units the answer this waiver replaced had named; none when it replaced no such answer. */
        namedUnits: z.array(coverageIdSchema).readonly(),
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

const namedUnitsOf = (record: CriticRecord | null): readonly string[] =>
  record === null || record.answer === "no-work-remains" ? [] : record.namedUnits;

/** The waiver of a run no critic will judge, refused when it does not say why.
 *  It keeps the units named by the record it replaces, so that a waiver never
 *  hides that a critic had asked for work. */
export const waiveCritic = (
  replaced: CriticRecord | null,
  waiver: Readonly<{ cause: SecurityIncompleteReason; reason: string }>,
): DomainResult<Extract<CriticRecord, Readonly<{ answer: "waived" }>>, CriticRecordError> => {
  const reason = parseWire(visibleTextSchema, waiver.reason, "reason");
  return reason.ok
    ? success({ schemaVersion: 1, answer: "waived", cause: waiver.cause, reason: reason.value, namedUnits: namedUnitsOf(replaced) })
    : failure({ kind: "invalid-critic-record", violations: reason.error });
};

export type CriticBriefMismatch = Readonly<{ kind: "critic-brief-mismatch"; message: string }>;

/** The units an answer's work names, each once. */
const unitsNamed = (work: CriticWork): NonEmpty<string> => {
  const [first, ...rest] = work.names === "reassignments"
    ? work.reassignIds
    : concatNonEmpty([], mapNonEmpty(work.missingUnits, ({ refs }) => canonicalCoverageId(refs)), work.reassignIds);
  return nonEmptyOf(first, ...new Set(rest.filter((id) => id !== first)));
};

/**
 * The record of one answer, or the refusal of an answer about other hunts. There
 * is no other way to a record of an answer, so `judged` always names exactly the
 * hunts of the brief the answer states: a hunt that settled after the critic was
 * briefed cannot be recorded as judged.
 *
 * `ledger` is the one the merge starts from, because the merge archives the hunts
 * it sends back. A proposal for a cell the ledger already holds stays named: the
 * critic said work remains, and a repeated merge must record what the first did.
 */
export function criticRecordOf(runId: string, ledger: CoverageLedger, critic: CoverageCriticResult): DomainResult<CriticRecord, CriticBriefMismatch> {
  if (critic.brief !== criticBriefId(runId, ledger)) {
    return failure({
      kind: "critic-brief-mismatch",
      message: `the answer states the brief ${critic.brief}, which is not the brief of the hunts this run holds now: ` +
        "a hunt settled or was sent back after that brief was printed, or the id was miscopied. Nothing was recorded. " +
        "Spawn a fresh critic with the brief `critic-brief` prints now, or record with `waive-critic` why none will judge these hunts",
    });
  }
  const judged = ledger.filter(isHuntedUnit).map(({ coverage_id: coverageId, wave }) => ({ coverageId, wave }));
  return success(critic.answer === "no-work-remains"
    ? { schemaVersion: 1, answer: critic.answer, judged }
    : { schemaVersion: 1, answer: critic.answer, namedUnits: unitsNamed(critic), judged });
}

// --- The standing ---

/** A standing that keeps an open run from publishing. */
export type HoldingStanding =
  /** No answer was merged: a new run, or one older than the record. */
  | Readonly<{ kind: "never-merged" }>
  /** A hunt settled that the last answer did not judge: the units, in ledger order. */
  | Readonly<{ kind: "outdated"; unjudged: NonEmpty<string> }>
  /** The last answer named work, and `open` is what of it is no disclosed gap. */
  | Readonly<{ kind: "work-open"; namedUnits: NonEmpty<string>; open: NonEmpty<string> }>;

/** A standing a run may be published under. Each that leaves it incomplete
 *  carries the run's cause. */
export type ClearedStanding =
  | Readonly<{ kind: "no-work-remains" }>
  /** The last answer named work, and all of it is a disclosed gap. The cause is
   *  the first deferred unit's, in ledger order (ADR-0131). */
  | Readonly<{ kind: "work-deferred"; namedUnits: NonEmpty<string>; cause: SecurityIncompleteReason }>
  /** `namedUnits` is what the answer the waiver replaced had named. */
  | Readonly<{ kind: "waived"; cause: SecurityIncompleteReason; reason: string; namedUnits: readonly string[] }>;

export type CriticStanding = HoldingStanding | ClearedStanding;

/** The standing of `record` (null when the run holds none) against `ledger`.
 *  Only a settled hunt makes an answer outdated: a deferral adds no evidence for
 *  a critic to judge. A named unit is open until it is deferred with a cause, also
 *  when the ledger does not hold it. */
export function criticStandingOf(record: CriticRecord | null, ledger: CoverageLedger): CriticStanding {
  if (record === null) return { kind: "never-merged" };
  if (record.answer === "waived") return { kind: "waived", cause: record.cause, reason: record.reason, namedUnits: record.namedUnits };
  const judged = new Map(record.judged.map(({ coverageId, wave }) => [coverageId, wave]));
  const unjudged = ledger.filter((unit) => isHuntedUnit(unit) && judged.get(unit.coverage_id) !== unit.wave).map((unit) => unit.coverage_id);
  if (isNonEmpty(unjudged)) return { kind: "outdated", unjudged };
  if (record.answer === "no-work-remains") return { kind: "no-work-remains" };
  const { namedUnits } = record;
  const deferrals = causedDeferrals(ledger);
  if (!isNonEmpty(deferrals)) return { kind: "work-open", namedUnits, open: namedUnits };
  const [{ cause }] = deferrals;
  const disclosed = new Set(deferrals.map(({ coverageId }) => coverageId));
  const open = namedUnits.filter((id) => !disclosed.has(id));
  return isNonEmpty(open) ? { kind: "work-open", namedUnits, open } : { kind: "work-deferred", namedUnits, cause };
}

const NEW_ANSWER = "merge a critic's answer with `merge-critic`, or record why none will judge this coverage with " +
  "`waive-critic --cause <token> --reason <text>`, which publishes the run as incomplete; " +
  `the tokens are ${SECURITY_INCOMPLETE_REASONS.join(", ")}`;

/** What a holding standing keeps the run from publishing with. */
const gapOf = (standing: HoldingStanding): CoverageGap =>
  match(standing)
    .returnType<CoverageGap>()
    .with({ kind: "never-merged" }, () => ({ fact: "no coverage critic's answer was merged", remedy: NEW_ANSWER }))
    .with({ kind: "outdated" }, ({ unjudged }) =>
      ({ fact: `the coverage critic's last answer predates the hunt of ${unjudged.join(", ")}`, remedy: NEW_ANSWER }))
    .with({ kind: "work-open" }, ({ open }) => ({
      fact: `the coverage critic's last answer says work remains: ${open.join(", ")}`,
      remedy: `hunt or \`defer\` each planned one; after a hunt, or for one the ledger holds as anything but planned, ${NEW_ANSWER}`,
    }))
    .exhaustive();

/** Whether the critic holds the run back, and with what: the split every
 *  consumer reads, so none tests a standing's kind or a list's length itself. */
export type CriticHold =
  | Readonly<{ kind: "held"; gap: CoverageGap }>
  | Readonly<{ kind: "cleared"; standing: ClearedStanding }>;

export const criticHoldOf = (critic: CriticStanding): CriticHold =>
  match(critic)
    .returnType<CriticHold>()
    .with({ kind: "never-merged" }, { kind: "outdated" }, { kind: "work-open" }, (standing) => ({ kind: "held", gap: gapOf(standing) }))
    .with({ kind: "no-work-remains" }, { kind: "work-deferred" }, { kind: "waived" }, (standing) => ({ kind: "cleared", standing }))
    .exhaustive();

/** What a waiver says of the answer it replaced, for the lines that name the
 *  waiver; empty when that answer had asked for nothing. */
export const replacedAnswerNote = (namedUnits: readonly string[]): string =>
  namedUnits.length === 0 ? "" : `, replacing an answer that named remaining work (${namedUnits.join(", ")})`;

/** The standing as the report and `status` print it. */
export const describeCriticStanding = (standing: CriticStanding): string =>
  match(standing)
    .with({ kind: "never-merged" }, () => "no answer was merged")
    .with({ kind: "outdated" }, ({ unjudged }) => `the last answer predates the hunt of ${unjudged.join(", ")}`)
    .with({ kind: "work-open" }, ({ open }) => `reported remaining work: ${open.join(", ")}`)
    .with({ kind: "work-deferred" }, ({ namedUnits }) => `reported remaining work, all of it deferred: ${namedUnits.join(", ")}`)
    .with({ kind: "no-work-remains" }, () => "reported no remaining work")
    .with({ kind: "waived" }, ({ cause, reason, namedUnits }) => `waived (\`${cause}\`)${replacedAnswerNote(namedUnits)} — ${reason}`)
    .exhaustive();
