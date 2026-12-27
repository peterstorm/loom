/**
 * The advisory disposition record on the wire (ADR-0090, ADR-0131): the one
 * constructor of a current record (`advisoryDisposition`), which the
 * disposition operation and the State File parser both build through, so
 * neither holds a value the other would refuse; the parser of the whole
 * `advisory_dispositions` list, version 1 records included; and the identity
 * by which a decision request, a record and its standing decision name one
 * advisory. Pure.
 */

import { MAX_ANCHOR_LINES, parseAnchorDigest } from "./advisory-anchor";
import {
  ADVISORY_DECISIONS,
  type AdvisoryDecision,
  type AdvisoryDisposition,
  type AdvisoryRef,
  type CurrentAdvisoryDisposition,
  type DeferralTarget,
  type DispositionAnchor,
  type FindingAdvisoryRef,
  type LegacyAdvisoryDisposition,
} from "./advisory-disposition-shape";
import { sha256Hex } from "./digest";
import { parseFindingId } from "./findings";
import type { FindingId } from "./findings-shape";
import type { DomainResult } from "./orchestration-contract";
import { hasExactKeys, isRecord } from "./plain-record";
import { parseTaskId, type TaskId } from "./task-id";

const isAdvisoryDecision = (raw: unknown): raw is AdvisoryDecision =>
  ADVISORY_DECISIONS.some((decision) => decision === raw);

/** The longest reason or target an operator record may hold. */
const MAX_DISPOSITION_TEXT_LENGTH = 500;
/** The longest spec-check claim or anchored file path a record may hold. */
const MAX_REFERENCE_TEXT_LENGTH = 4_096;

/** The wire spelling of a deferral past the run. */
export const AFTER_RUN_TARGET = "after-run";

const freeze = Object.freeze;
const fail = (error: string) => freeze({ ok: false as const, error });
const succeed = <T>(value: T) => freeze({ ok: true as const, value });

/** Operator text: a trimmed, non-blank string of at most `max` characters. */
export function dispositionText(raw: unknown, label: string, max = MAX_DISPOSITION_TEXT_LENGTH): DomainResult<string, string> {
  if (typeof raw !== "string") return fail(`${label} must be a string`);
  if (raw.trim().length === 0) return fail(`${label} must not be blank`);
  if (raw.trim() !== raw) return fail(`${label} must not start or end with whitespace`);
  if (raw.length > max) return fail(`${label} is at most ${max} characters`);
  return succeed(raw);
}

const isPositiveInteger = (raw: unknown): raw is number => typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1;

// --- Identity -------------------------------------------------------------

/** The name of a spec-check HIGH advisory: its claim's digest, so the same claim reported again is the same advisory. */
export const specCheckHighIdentity = (claim: string): string => `spec-check:high-${sha256Hex(claim).slice(0, 16)}`;

/** An advisory's identity, as the advisory decision request names it: `<task>:<finding-id>` or `spec-check:high-<hex>`. */
export function advisoryIdentity(ref: AdvisoryRef): string {
  return ref.kind === "finding" ? `${ref.taskId}:${ref.findingId}` : specCheckHighIdentity(ref.claim);
}

/** The identity of the advisory a record decides, whichever version wrote it. */
export function dispositionIdentity(disposition: AdvisoryDisposition): string {
  return disposition.schemaVersion === 1
    ? `${disposition.taskId}:${disposition.findingId}`
    : advisoryIdentity(disposition.advisory);
}

/** The reference to Finding `findingId` of Task `taskId`. */
export const findingRef = (taskId: TaskId, findingId: FindingId): FindingAdvisoryRef =>
  freeze({ kind: "finding" as const, taskId, findingId });

// --- Wire parsers of the typed references ---------------------------------

function parseAdvisoryRef(raw: unknown): DomainResult<AdvisoryRef, string> {
  if (!isRecord(raw)) return fail("advisory must be an object");
  if (raw.kind === "finding") {
    if (!hasExactKeys(raw, ["kind", "taskId", "findingId"])) return fail("a finding advisory has exactly kind, taskId, findingId");
    const taskId = parseTaskId(raw.taskId, "advisory.taskId");
    if (!taskId.ok) return fail(taskId.error.errors.join("; "));
    const findingId = parseFindingId(raw.findingId);
    return findingId === null
      ? fail("advisory.findingId must be a Finding id (no colon or whitespace)")
      : succeed(findingRef(taskId.value, findingId));
  }
  if (raw.kind === "spec-check-high") {
    if (!hasExactKeys(raw, ["kind", "claim"])) return fail("a spec-check HIGH advisory has exactly kind, claim");
    const claim = dispositionText(raw.claim, "advisory.claim", MAX_REFERENCE_TEXT_LENGTH);
    return claim.ok ? succeed(freeze({ kind: "spec-check-high" as const, claim: claim.value })) : claim;
  }
  return fail('advisory.kind must be "finding" or "spec-check-high"');
}

function parseDeferralTarget(raw: unknown): DomainResult<DeferralTarget, string> {
  if (!isRecord(raw)) return fail("target must be an object");
  if (raw.kind === AFTER_RUN_TARGET) {
    return hasExactKeys(raw, ["kind"]) ? succeed(freeze({ kind: AFTER_RUN_TARGET })) : fail("an after-run target has exactly kind");
  }
  if (raw.kind !== "task" || !hasExactKeys(raw, ["kind", "taskId"])) {
    return fail('target must be {"kind":"task","taskId":"T<n>"} or {"kind":"after-run"}');
  }
  const taskId = parseTaskId(raw.taskId, "target.taskId");
  return taskId.ok ? succeed(freeze({ kind: "task" as const, taskId: taskId.value })) : fail(taskId.error.errors.join("; "));
}

function parseDispositionAnchor(raw: unknown): DomainResult<DispositionAnchor, string> {
  if (!isRecord(raw)) return fail("anchor must be an object");
  const digest = parseAnchorDigest(raw.digest);
  if (digest === null) return fail("anchor.digest must be a lower-case sha256 digest");
  if (raw.kind === "task") {
    return hasExactKeys(raw, ["kind", "digest"]) ? succeed(freeze({ kind: "task" as const, digest })) : fail("a task anchor has exactly kind, digest");
  }
  const file = dispositionText(raw.file, "anchor.file", MAX_REFERENCE_TEXT_LENGTH);
  if (!file.ok) return file;
  if (raw.kind === "file") {
    return hasExactKeys(raw, ["kind", "file", "digest"])
      ? succeed(freeze({ kind: "file" as const, file: file.value, digest }))
      : fail("a file anchor has exactly kind, file, digest");
  }
  if (raw.kind !== "lines" || !hasExactKeys(raw, ["kind", "file", "lineCount", "digest"])) {
    return fail('anchor.kind must be "lines", "file" or "task"');
  }
  return isPositiveInteger(raw.lineCount) && raw.lineCount <= MAX_ANCHOR_LINES
    ? succeed(freeze({ kind: "lines" as const, file: file.value, lineCount: raw.lineCount, digest }))
    : fail(`anchor.lineCount must be an integer from 1 to ${MAX_ANCHOR_LINES}`);
}

// --- The constructors -------------------------------------------------------

export type AdvisoryDispositionInput = Readonly<{
  wave: unknown;
  advisory: unknown;
  decision: unknown;
  reason: unknown;
  target: unknown;
  anchor: unknown;
  /** The operator's quoted word for a `fixed` decision (ADR-0190); absent when none was given. */
  instruction?: unknown;
}>;

type DecidedArm = Exclude<CurrentAdvisoryDisposition, { decision: "fixed" }>;

/** A deferral or dismissal, in the State File's field order. */
function decidedRecord(
  wave: number,
  ref: AdvisoryRef,
  reason: string,
  target: DeferralTarget | null,
  anchor: DispositionAnchor | null,
): DomainResult<DecidedArm, string> {
  const head = { schemaVersion: 2 as const, wave };
  if (ref.kind === "spec-check-high") {
    if (anchor !== null) return fail("a spec-check HIGH advisory is never reissued, so it carries no anchor");
    return succeed(target === null
      ? freeze({ ...head, advisory: ref, decision: "dismissed" as const, reason, target: null, anchor: null })
      : freeze({ ...head, advisory: ref, decision: "deferred" as const, reason, target, anchor: null }));
  }
  if (anchor === null) return fail("a deferred or dismissed Finding needs the anchor of the region it was decided over");
  return succeed(target === null
    ? freeze({ ...head, advisory: ref, decision: "dismissed" as const, reason, target: null, anchor })
    : freeze({ ...head, advisory: ref, decision: "deferred" as const, reason, target, anchor }));
}

/**
 * The one constructor of a current record (ADR-0131): a positive Wave, an
 * advisory reference, one of the three decisions with a reason, a target
 * exactly for a deferral, an anchor exactly when a Finding is deferred or
 * dismissed, and an instruction only for a fix. Each variant is built in the State File's field order.
 */
export function advisoryDisposition(input: AdvisoryDispositionInput): DomainResult<CurrentAdvisoryDisposition, string> {
  const { wave, decision } = input;
  if (!isPositiveInteger(wave)) return fail("wave must be a positive integer");
  const advisory = parseAdvisoryRef(input.advisory);
  if (!advisory.ok) return advisory;
  if (!isAdvisoryDecision(decision)) return fail(`decision must be one of ${ADVISORY_DECISIONS.join(", ")}`);
  const reason = dispositionText(input.reason, "reason");
  if (!reason.ok) return reason;
  if (decision !== "deferred" && input.target !== null) return fail("target is only for a deferred advisory");
  if (decision === "fixed") {
    if (input.anchor !== null) return fail("a fixed advisory carries no anchor");
    const record = { schemaVersion: 2 as const, wave, advisory: advisory.value, decision, reason: reason.value, target: null, anchor: null };
    if (input.instruction === undefined) return succeed(freeze(record));
    const instruction = dispositionText(input.instruction, "instruction");
    return instruction.ok ? succeed(freeze({ ...record, instruction: instruction.value })) : instruction;
  }
  if (input.instruction !== undefined) return fail("instruction is only for a fixed advisory");
  if (decision === "deferred" && input.target === null) {
    return fail(`a deferral names its target: a pending Task of a later Wave, or ${AFTER_RUN_TARGET}`);
  }
  const target: DomainResult<DeferralTarget | null, string> = input.target === null ? succeed(null) : parseDeferralTarget(input.target);
  if (!target.ok) return target;
  const anchor: DomainResult<DispositionAnchor | null, string> = input.anchor === null ? succeed(null) : parseDispositionAnchor(input.anchor);
  if (!anchor.ok) return anchor;
  return decidedRecord(wave, advisory.value, reason.value, target.value, anchor.value);
}

/** A version 1 record (ADR-0090), read back from a State File: the parser is its only caller. */
function legacyAdvisoryDisposition(entry: Readonly<Record<string, unknown>>): DomainResult<LegacyAdvisoryDisposition, string> {
  const { wave, decision } = entry;
  if (!isPositiveInteger(wave)) return fail("wave must be a positive integer");
  const taskId = parseTaskId(entry.taskId, "taskId");
  if (!taskId.ok) return fail(taskId.error.errors.join("; "));
  const findingId = parseFindingId(entry.findingId);
  if (findingId === null) return fail("findingId must be a Finding id (no colon or whitespace)");
  if (!isAdvisoryDecision(decision)) return fail(`decision must be one of ${ADVISORY_DECISIONS.join(", ")}`);
  const reason = dispositionText(entry.reason, "reason");
  if (!reason.ok) return reason;
  const head = { schemaVersion: 1 as const, wave, taskId: taskId.value, findingId };
  if (decision !== "deferred" && entry.target !== null) return fail("target is only for a deferred advisory");
  if (decision === "fixed") {
    return entry.anchor === null
      ? succeed(freeze({ ...head, decision, reason: reason.value, target: null, anchor: null }))
      : fail("a fixed advisory carries no anchor");
  }
  const anchor = parseAnchorDigest(entry.anchor);
  if (anchor === null) return fail(`a ${decision} advisory needs the sha256 anchor of the bytes it was decided over`);
  if (decision === "dismissed" || entry.target === null) {
    return succeed(freeze({ ...head, decision, reason: reason.value, target: null, anchor }));
  }
  const target = dispositionText(entry.target, "target");
  return target.ok ? succeed(freeze({ ...head, decision, reason: reason.value, target: target.value, anchor })) : target;
}

const LEGACY_FIELDS = ["schemaVersion", "wave", "taskId", "findingId", "decision", "reason", "target", "anchor"] as const;
const CURRENT_FIELDS = ["schemaVersion", "wave", "advisory", "decision", "reason", "target", "anchor"] as const;

/** `advisory_dispositions` as the State File holds it: each version 1 record as written, each version 2 record through the one constructor. */
export function parseAdvisoryDispositions(raw: unknown): DomainResult<readonly AdvisoryDisposition[] | undefined, string> {
  if (raw === undefined) return succeed(undefined);
  if (!Array.isArray(raw)) return fail("advisory_dispositions must be an array when present");
  const entries: readonly unknown[] = raw;
  const parsed: AdvisoryDisposition[] = [];
  for (const [index, entry] of entries.entries()) {
    const label = `advisory_dispositions[${index}]`;
    if (!isRecord(entry)) return fail(`${label} must be an object`);
    let built: DomainResult<AdvisoryDisposition, string>;
    if (entry.schemaVersion === 1) {
      if (!hasExactKeys(entry, LEGACY_FIELDS)) return fail(`${label} must have exactly ${LEGACY_FIELDS.join(", ")}`);
      built = legacyAdvisoryDisposition(entry);
    } else if (entry.schemaVersion === 2) {
      const { instruction, ...fields } = entry;
      if (!hasExactKeys(fields, CURRENT_FIELDS)) {
        return fail(`${label} must have exactly ${CURRENT_FIELDS.join(", ")}, and instruction only when the operator gave one`);
      }
      built = advisoryDisposition({
        wave: entry.wave, advisory: entry.advisory, decision: entry.decision,
        reason: entry.reason, target: entry.target, anchor: entry.anchor, instruction,
      });
    } else {
      return fail(`${label} has an unsupported schemaVersion`);
    }
    if (!built.ok) return fail(`${label}: ${built.error}`);
    parsed.push(built.value);
  }
  return succeed(freeze(parsed));
}
