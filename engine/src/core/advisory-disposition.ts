/**
 * Advisory dispositions (loom#213 Cause 4, ADR-0090, ADR-0131): what the
 * operator decided about each advisory a Wave Gate raised, recorded on the
 * TaskGraph so it outlives the gate run that raised it.
 *
 * - `fixed`: the operator is fixing it. It closes nothing: reviewers keep
 *   re-assessing the advisory until its owner resolves it.
 * - `deferred` to a pending Task of a later Wave or past the run, and
 *   `dismissed`, each with a reason: a Finding is not reissued to reviewers
 *   while the region it was decided over holds (`issuedPriorFindings`).
 *
 * The list is append-only; the latest record for an advisory is its standing
 * decision. One constructor (`advisoryDisposition`) builds a current record
 * for the operation and for the State File parser, so neither holds a value
 * the other would refuse. `waveAdvisories` is the one derivation of the
 * advisories a Wave Gate decides (its Tasks' own, the deferrals routed to its
 * Tasks, and its spec-check HIGH lines), and `openAdvisories` the one rule of
 * which still lack a closing decision: the decision request, the approval
 * gate and the operation all read both. Pure.
 */

import {
  ADVISORY_DECISIONS,
  type AdvisoryDecision,
  type AdvisoryDisposition,
  type AdvisoryRef,
  type AnchorDigest,
  type CurrentAdvisoryDisposition,
  type DeferralTarget,
  type DispositionAnchor,
  type FindingAdvisoryRef,
  type LegacyAdvisoryDisposition,
  type SpecCheckHighRef,
} from "./advisory-disposition-shape";
import { match } from "ts-pattern";
import { sha256Bytes, sha256Hex } from "./digest";
import { parseFindingId } from "./findings";
import type { FindingId } from "./findings-shape";
import type { DomainResult } from "./orchestration-contract";
import { hasExactKeys, isRecord } from "./plain-record";
import type { ReviewedArtifact } from "./reviewed-workspace";
import { parseTaskId, type TaskId } from "./task-id";
import type { Finding, Task, TaskGraph } from "../types";

export type {
  AdvisoryDecision,
  AdvisoryDisposition,
  AdvisoryRef,
  AnchorDigest,
  CurrentAdvisoryDisposition,
  DeferralTarget,
  DispositionAnchor,
  FindingAdvisoryRef,
  LegacyAdvisoryDisposition,
  SpecCheckHighRef,
} from "./advisory-disposition-shape";

const isAdvisoryDecision = (raw: unknown): raw is AdvisoryDecision =>
  ADVISORY_DECISIONS.some((decision) => decision === raw);

/** The longest reason or target an operator record may hold. */
const MAX_DISPOSITION_TEXT_LENGTH = 500;
/** The longest spec-check claim or anchored file path a record may hold. */
const MAX_REFERENCE_TEXT_LENGTH = 4_096;

/** The wire spelling of a deferral past the run. */
export const AFTER_RUN_TARGET = "after-run";

/** How many lines either side of a Finding's line its `lines` anchor covers. */
const ANCHOR_CONTEXT_LINES = 2;

const freeze = Object.freeze;
const fail = (error: string) => freeze({ ok: false as const, error });
const succeed = <T>(value: T) => freeze({ ok: true as const, value });

/** Operator text: a trimmed, non-blank string of at most `max` characters. */
function dispositionText(raw: unknown, label: string, max = MAX_DISPOSITION_TEXT_LENGTH): DomainResult<string, string> {
  if (typeof raw !== "string") return fail(`${label} must be a string`);
  if (raw.trim().length === 0) return fail(`${label} must not be blank`);
  if (raw.trim() !== raw) return fail(`${label} must not start or end with whitespace`);
  if (raw.length > max) return fail(`${label} is at most ${max} characters`);
  return succeed(raw);
}

/** The digest parser: a lower-case sha256 hex digest, or null. With the anchor functions, the only mint of `AnchorDigest`. */
const parseAnchorDigest = (raw: unknown): AnchorDigest | null =>
  typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw as AnchorDigest : null;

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

const findingRef = (taskId: TaskId, findingId: FindingId): FindingAdvisoryRef =>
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
  return isPositiveInteger(raw.lineCount) && raw.lineCount <= 2 * ANCHOR_CONTEXT_LINES + 1
    ? succeed(freeze({ kind: "lines" as const, file: file.value, lineCount: raw.lineCount, digest }))
    : fail(`anchor.lineCount must be an integer from 1 to ${2 * ANCHOR_CONTEXT_LINES + 1}`);
}

// --- The constructors -------------------------------------------------------

export type AdvisoryDispositionInput = Readonly<{
  wave: unknown;
  advisory: unknown;
  decision: unknown;
  reason: unknown;
  target: unknown;
  anchor: unknown;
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
 * exactly for a deferral, and an anchor exactly when a Finding is deferred or
 * dismissed. Each variant is built in the State File's field order.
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
    return input.anchor === null
      ? succeed(freeze({ schemaVersion: 2 as const, wave, advisory: advisory.value, decision, reason: reason.value, target: null, anchor: null }))
      : fail("a fixed advisory carries no anchor");
  }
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
      if (!hasExactKeys(entry, CURRENT_FIELDS)) return fail(`${label} must have exactly ${CURRENT_FIELDS.join(", ")}`);
      built = advisoryDisposition({
        wave: entry.wave, advisory: entry.advisory, decision: entry.decision,
        reason: entry.reason, target: entry.target, anchor: entry.anchor,
      });
    } else {
      return fail(`${label} has an unsupported schemaVersion`);
    }
    if (!built.ok) return fail(`${label}: ${built.error}`);
    parsed.push(built.value);
  }
  return succeed(freeze(parsed));
}

// --- Standing decisions ----------------------------------------------------

/** The standing (latest) disposition of each advisory, by identity. */
export function standingDispositions(
  dispositions: readonly AdvisoryDisposition[] | undefined,
): ReadonlyMap<string, AdvisoryDisposition> {
  const standing = new Map<string, AdvisoryDisposition>();
  for (const disposition of dispositions ?? []) standing.set(dispositionIdentity(disposition), disposition);
  return standing;
}

const normalizedClaim = (claim: string): string => claim.trim().replace(/\s+/gu, " ");

/**
 * The decision that governs `finding`, an advisory of `task` (ADR-0131): its
 * own standing record, else the standing deferral or dismissal of another
 * advisory of the same Task with the same file and claim, which a re-raised
 * Finding takes. Undefined when neither exists.
 */
export function effectiveDisposition(
  task: Pick<Task, "id" | "findings">,
  finding: Finding,
  standing: ReadonlyMap<string, AdvisoryDisposition>,
): AdvisoryDisposition | undefined {
  const own = standing.get(`${task.id}:${finding.id}`);
  if (own !== undefined) return own;
  const claim = normalizedClaim(finding.claim);
  for (const other of task.findings ?? []) {
    if (other.id === finding.id || other.severity !== "advisory" || other.file !== finding.file) continue;
    if (normalizedClaim(other.claim) !== claim) continue;
    const decided = standing.get(`${task.id}:${other.id}`);
    if (decided !== undefined && decided.decision !== "fixed") return decided;
  }
  return undefined;
}

/**
 * The Tasks whose advisories Wave `wave`'s gate counts: every Task of that
 * Wave, in graph order. The decision request, the approval gate and the
 * disposition operation all read this one set (ADR-0090). It needs no gate
 * registration, so the operation reads it alike while the gate is paused and
 * after it is abandoned. While a gate is live the set cannot move: add-task
 * and withdraw-task are refused under a live gate, and the decision's
 * membership check refuses a registration whose Tasks differ from it.
 */
export function advisoryDecisionTasks(graph: Pick<TaskGraph, "tasks">, wave: number): readonly Task[] {
  return freeze(graph.tasks.filter((task) => task.wave === wave));
}

// --- The one advisory derivation -----------------------------------------

/** The advisory a deferral routed to a Task: a Finding of its source Task, or a spec-check HIGH claim. */
export type DeferredSubject =
  | Readonly<{ kind: "finding"; taskId: TaskId; finding: Finding }>
  | Readonly<{ kind: "spec-check-high"; claim: string }>;

/** The deferral record that routes an advisory to a Task. */
export type RoutingDeferral = Extract<CurrentAdvisoryDisposition, { decision: "deferred" }>;

/** A deferral that routed an advisory to a Task: the record, and the Task that takes it. */
export type InboundDeferral = Readonly<{
  identity: string;
  ref: AdvisoryRef;
  targetTaskId: TaskId;
  subject: DeferredSubject;
  deferral: RoutingDeferral;
}>;

/** An advisory a Task raised itself: one of its advisory Findings, or a legacy claim of a Task that predates stored Findings. */
export type OwnAdvisory = Readonly<{
  identity: string;
  ref: FindingAdvisoryRef;
  /** The file the advisory names, or null when it names none. */
  file: string | null;
  subject: Readonly<{ kind: "finding"; finding: Finding }> | Readonly<{ kind: "legacy-claim"; claim: string }>;
}>;

/** An advisory an earlier Wave deferred to one of this Wave's Tasks. */
export type InboundAdvisory = Readonly<{
  identity: string;
  ref: AdvisoryRef;
  file: string | null;
  subject: Readonly<{ kind: "inbound"; inbound: InboundDeferral }>;
}>;

/** A HIGH line of the Wave's captured spec-check: its claim is its reference. */
export type SpecCheckHighAdvisory = Readonly<{
  identity: string;
  ref: SpecCheckHighRef;
  file: null;
  subject: Readonly<{ kind: "spec-check-high" }>;
}>;

/**
 * One advisory a Wave Gate's decision request issues (ADR-0090, ADR-0131): an
 * advisory Finding of one of its Tasks, a Task's legacy advisory claim (a Task
 * that predates stored Findings, named `legacy-advisory-<n>`), an advisory an
 * earlier Wave deferred to one of its Tasks, or a HIGH line of its captured
 * spec-check. Each arm pairs its subject with the reference it can have.
 */
export type WaveAdvisory = OwnAdvisory | InboundAdvisory | SpecCheckHighAdvisory;

/**
 * The advisories `tasks` raised themselves, in Task order: stored advisory
 * Findings, else non-blank legacy claims. A stored Finding's id is a parsed
 * `FindingId` and `legacy-advisory-<n>` always parses; a Task id is canonical
 * once the State File parser admits the graph (`tasks[i].id` must match
 * T<n>), so the guards below drop nothing a loaded graph holds.
 */
export function taskAdvisories(
  tasks: readonly Pick<Task, "id" | "findings" | "advisory_findings">[],
): readonly OwnAdvisory[] {
  return freeze(tasks.flatMap((task): readonly OwnAdvisory[] => {
    const taskId = parseTaskId(task.id);
    if (!taskId.ok) return [];
    if (task.findings !== undefined) {
      return task.findings.filter((finding) => finding.severity === "advisory").map((finding) => {
        const ref = findingRef(taskId.value, finding.id);
        return freeze({ identity: advisoryIdentity(ref), ref, file: finding.file, subject: freeze({ kind: "finding" as const, finding }) });
      });
    }
    return (task.advisory_findings ?? []).filter((claim) => claim.trim() !== "").flatMap((claim, index) => {
      const id = parseFindingId(`legacy-advisory-${index + 1}`);
      if (id === null) return [];
      const ref = findingRef(taskId.value, id);
      return [freeze({ identity: advisoryIdentity(ref), ref, file: null, subject: freeze({ kind: "legacy-claim" as const, claim }) })];
    });
  }));
}

/** The HIGH lines of Wave `wave`'s captured spec-check, once each, in report order. */
function specCheckHighAdvisories(graph: Pick<TaskGraph, "spec_check">, wave: number): readonly SpecCheckHighAdvisory[] {
  const specCheck = graph.spec_check;
  if (specCheck === undefined || specCheck.wave !== wave || specCheck.verdict === "EVIDENCE_CAPTURE_FAILED") return freeze([]);
  return freeze([...new Set(specCheck.high_findings)].map((claim) => {
    const ref = freeze({ kind: "spec-check-high" as const, claim });
    return freeze({ identity: advisoryIdentity(ref), ref, file: null, subject: freeze({ kind: "spec-check-high" as const }) });
  }));
}

function deferredSubject(graph: Pick<TaskGraph, "tasks">, ref: AdvisoryRef): DeferredSubject | null {
  if (ref.kind === "spec-check-high") return freeze({ kind: "spec-check-high" as const, claim: ref.claim });
  const source = graph.tasks.find(({ id }) => id === ref.taskId);
  const finding = source?.findings?.find(({ id, severity }) => id === ref.findingId && severity === "advisory");
  return finding === undefined ? null : freeze({ kind: "finding" as const, taskId: ref.taskId, finding });
}

/**
 * The deferrals routed to the Tasks of Wave `wave` (ADR-0131): each advisory
 * whose latest record from an earlier Wave defers it to one of those Tasks, in
 * Task order, then record order. Records of an earlier Wave cannot change once
 * this Wave is active, so the set is fixed while its gate is live, and a
 * re-decision recorded in this Wave keeps the advisory in it. An advisory
 * whose source Finding is no longer active is not routed.
 */
export function inboundDeferrals(
  graph: Pick<TaskGraph, "tasks" | "advisory_dispositions">,
  wave: number,
): readonly InboundDeferral[] {
  const earlier = standingDispositions((graph.advisory_dispositions ?? []).filter((record) => record.wave < wave));
  const waveTaskIds: readonly string[] = advisoryDecisionTasks(graph, wave).map(({ id }) => id);
  const routed: InboundDeferral[] = [];
  for (const record of earlier.values()) {
    if (record.schemaVersion !== 2 || record.decision !== "deferred" || record.target.kind !== "task") continue;
    if (!waveTaskIds.includes(record.target.taskId)) continue;
    const subject = deferredSubject(graph, record.advisory);
    if (subject === null) continue;
    routed.push(freeze({
      identity: advisoryIdentity(record.advisory),
      ref: record.advisory,
      targetTaskId: record.target.taskId,
      subject,
      deferral: record,
    }));
  }
  return freeze(routed.sort((left, right) =>
    waveTaskIds.indexOf(left.targetTaskId) - waveTaskIds.indexOf(right.targetTaskId)));
}

/**
 * Every advisory Wave `wave`'s gate decides, in one order: its Tasks' own
 * (Task order), the deferrals routed to its Tasks, then its spec-check HIGH
 * lines. The decision request, the approval gate, the disposition operation
 * and the Wave's advisory count all read this one derivation.
 */
export function waveAdvisories(
  graph: Pick<TaskGraph, "tasks" | "advisory_dispositions" | "spec_check">,
  wave: number,
): readonly WaveAdvisory[] {
  const own = taskAdvisories(advisoryDecisionTasks(graph, wave));
  const seen = new Set(own.map(({ identity }) => identity));
  const inbound = inboundDeferrals(graph, wave)
    .filter(({ identity }) => !seen.has(identity))
    .map((routed): InboundAdvisory => freeze({
      identity: routed.identity,
      ref: routed.ref,
      file: routed.subject.kind === "finding" ? routed.subject.finding.file : null,
      subject: freeze({ kind: "inbound" as const, inbound: routed }),
    }));
  for (const { identity } of inbound) seen.add(identity);
  const spec = specCheckHighAdvisories(graph, wave).filter(({ identity }) => !seen.has(identity));
  return freeze([...own, ...inbound, ...spec]);
}

// --- Closure ---------------------------------------------------------------

/**
 * Why an advisory still holds a Wave Gate's approval (ADR-0131):
 *
 * - `undecided`: no standing decision governs it;
 * - `fixed-unresolved`: it is recorded `fixed` and still active, so no
 *   reviewer (or later spec-check) has judged it resolved;
 * - `legacy-deferral`: a version 1 deferral whose target is free text;
 * - `awaiting-redecision`: a deferral routed it to this Wave, which has not
 *   decided it again.
 */
export type OpenAdvisoryReason = "undecided" | "fixed-unresolved" | "legacy-deferral" | "awaiting-redecision";
export type OpenAdvisory = Readonly<{ advisory: WaveAdvisory; reason: OpenAdvisoryReason }>;

/** The standing decision that governs one of a Wave's advisories (`effectiveDisposition` for a Task's own Finding). */
export function governingDisposition(
  graph: Pick<TaskGraph, "tasks">,
  advisory: WaveAdvisory,
  standing: ReadonlyMap<string, AdvisoryDisposition>,
): AdvisoryDisposition | undefined {
  return match(advisory)
    .with({ subject: { kind: "finding" } }, ({ identity, ref, subject }) => {
      const task = graph.tasks.find(({ id }) => id === ref.taskId);
      return task === undefined ? standing.get(identity) : effectiveDisposition(task, subject.finding, standing);
    })
    .otherwise(({ identity }) => standing.get(identity));
}

/** Why `advisory` still holds Wave `wave`'s approval, or null when a standing decision closes it. */
export function openReason(
  graph: Pick<TaskGraph, "tasks">,
  wave: number,
  advisory: WaveAdvisory,
  standing: ReadonlyMap<string, AdvisoryDisposition>,
): OpenAdvisoryReason | null {
  const decided = governingDisposition(graph, advisory, standing);
  if (advisory.subject.kind === "inbound") {
    return decided !== undefined && decided.wave === wave && decided.decision !== "fixed" ? null : "awaiting-redecision";
  }
  if (decided === undefined) return "undecided";
  if (decided.decision === "fixed") return "fixed-unresolved";
  return decided.schemaVersion === 1 && decided.decision === "deferred" ? "legacy-deferral" : null;
}

/** The advisories of Wave `wave` (`waveAdvisories`) that no standing decision closes, in its order. */
export function openAdvisories(
  graph: Pick<TaskGraph, "tasks" | "advisory_dispositions" | "spec_check">,
  wave: number,
): readonly OpenAdvisory[] {
  const standing = standingDispositions(graph.advisory_dispositions);
  return freeze(waveAdvisories(graph, wave).flatMap((advisory) => {
    const reason = openReason(graph, wave, advisory, standing);
    return reason === null ? [] : [freeze({ advisory, reason })];
  }));
}

// --- Anchors ---------------------------------------------------------------

const digestOf = (artifact: ReviewedArtifact): string =>
  artifact.contentBase64 === null ? "absent" : sha256Bytes(Buffer.from(artifact.contentBase64, "base64"));

const taskMaterial = (artifacts: readonly ReviewedArtifact[]): AnchorDigest =>
  sha256Hex(JSON.stringify(["task", artifacts.map((artifact) => [artifact.path, digestOf(artifact)])])) as AnchorDigest;

const fileMaterial = (artifact: ReviewedArtifact): AnchorDigest =>
  sha256Hex(JSON.stringify(["file", artifact.path, digestOf(artifact)])) as AnchorDigest;

const linesMaterial = (file: string, lines: readonly string[]): AnchorDigest =>
  sha256Hex(JSON.stringify(["lines", file, lines])) as AnchorDigest;

const textLines = (artifact: ReviewedArtifact): readonly string[] | null =>
  artifact.contentBase64 === null ? null : Buffer.from(artifact.contentBase64, "base64").toString("utf8").split("\n");

/**
 * The version 1 anchor (ADR-0090): one sha256 over the advisory's own file
 * when it is one of the Task's reviewed artifacts (absent counts as its own
 * state), otherwise over the Task's whole reviewed artifact set. A version 1
 * record holds while this equals its anchor; a current `file` or `task`
 * anchor is this same digest.
 */
export function anchorDigest(file: string | null, artifacts: readonly ReviewedArtifact[]): AnchorDigest {
  const own = file === null ? undefined : artifacts.find(({ path }) => path === file);
  return own === undefined ? taskMaterial(artifacts) : fileMaterial(own);
}

/** How many windows of `lineCount` lines of `file` hash to `digest`. */
function windowOccurrences(file: string, lines: readonly string[], lineCount: number, digest: AnchorDigest): number {
  let count = 0;
  for (let start = 0; start + lineCount <= lines.length; start += 1) {
    if (linesMaterial(file, lines.slice(start, start + lineCount)) === digest) count += 1;
  }
  return count;
}

/**
 * The anchor of a decision on `finding` over `artifacts` (ADR-0131): its line
 * and two lines either side when its file is reviewed, holds that line and
 * holds that window nowhere else; the whole file when it is reviewed but
 * names no line within it, or the window recurs elsewhere in it (blank or
 * punctuation-only lines that recur would keep holding after the region
 * itself changed); else the Task's reviewed set.
 */
export function dispositionAnchor(
  finding: Pick<Finding, "file" | "line">,
  artifacts: readonly ReviewedArtifact[],
): DispositionAnchor {
  const own = finding.file === null ? undefined : artifacts.find(({ path }) => path === finding.file);
  if (own === undefined) return freeze({ kind: "task" as const, digest: taskMaterial(artifacts) });
  const lines = textLines(own);
  const line = finding.line;
  const fileAnchor = freeze({ kind: "file" as const, file: own.path, digest: fileMaterial(own) });
  if (lines === null || line === null || line > lines.length) return fileAnchor;
  const window = lines.slice(Math.max(0, line - 1 - ANCHOR_CONTEXT_LINES), Math.min(lines.length, line + ANCHOR_CONTEXT_LINES));
  const digest = linesMaterial(own.path, window);
  return windowOccurrences(own.path, lines, window.length, digest) === 1
    ? freeze({ kind: "lines" as const, file: own.path, lineCount: window.length, digest })
    : fileAnchor;
}

/** Whether `anchor` still holds over `artifacts`: a `lines` anchor holds while its window appears anywhere in its file. */
export function anchorHolds(anchor: DispositionAnchor, artifacts: readonly ReviewedArtifact[]): boolean {
  if (anchor.kind === "task") return taskMaterial(artifacts) === anchor.digest;
  const own = artifacts.find(({ path }) => path === anchor.file);
  if (own === undefined) return false;
  if (anchor.kind === "file") return fileMaterial(own) === anchor.digest;
  const lines = textLines(own);
  return lines !== null && windowOccurrences(anchor.file, lines, anchor.lineCount, anchor.digest) > 0;
}

/** Whether a deferral or dismissal still suppresses `finding`'s reissue over `artifacts`. */
function stillSuppressed(disposition: AdvisoryDisposition, finding: Finding, artifacts: readonly ReviewedArtifact[]): boolean {
  if (disposition.decision === "fixed") return false;
  if (disposition.schemaVersion === 1) return disposition.anchor === anchorDigest(finding.file, artifacts);
  return disposition.anchor !== null && anchorHolds(disposition.anchor, artifacts);
}

/**
 * The prior Findings a fresh review of `task` is issued over `artifacts`, its
 * reviewed bytes: every active Finding but an advisory whose governing
 * decision (`effectiveDisposition`) is a deferral or dismissal whose anchor
 * still holds over those bytes. The rule behind `waveReviewPriorFindings`,
 * which every issuing site reads. A Finding left out stays active on the
 * Task, because a run resolves only the priors it issued.
 */
export function issuedPriorFindings(
  task: Pick<Task, "id" | "findings">,
  dispositions: readonly AdvisoryDisposition[] | undefined,
  artifacts: readonly ReviewedArtifact[],
): readonly Finding[] {
  const standing = standingDispositions(dispositions);
  return freeze((task.findings ?? []).filter((finding) => {
    if (finding.severity !== "advisory") return true;
    const decided = effectiveDisposition(task, finding, standing);
    return decided === undefined || !stillSuppressed(decided, finding, artifacts);
  }));
}

/** The identities whose standing record defers them to Task `taskId`, in record order. */
export function deferralsTargeting(graph: Pick<TaskGraph, "advisory_dispositions">, taskId: string): readonly string[] {
  return freeze([...standingDispositions(graph.advisory_dispositions).entries()].flatMap(([identity, record]) =>
    record.schemaVersion === 2 && record.decision === "deferred" && record.target.kind === "task" && record.target.taskId === taskId
      ? [identity] : []));
}

/** One of a Task's own advisories recorded `fixed` and still active. */
export type FixedAdvisory = Readonly<{
  identity: string;
  file: string | null;
  line: number | null;
  claim: string;
  reason: string;
}>;

/** The advisories routed to one Task's implementation (ADR-0131): those deferred to it, and its own recorded `fixed`. */
export type TaskAdvisoryObligations = Readonly<{
  deferred: readonly InboundDeferral[];
  fixed: readonly FixedAdvisory[];
}>;

/**
 * What `task`'s brief carries so a deferral or a fix never depends on a
 * hand-written note: every advisory a deferral routed to it, and every one of
 * its own active advisories whose standing decision is `fixed`.
 */
export function taskAdvisoryObligations(
  graph: Pick<TaskGraph, "tasks" | "advisory_dispositions">,
  task: Task,
): TaskAdvisoryObligations {
  const standing = standingDispositions(graph.advisory_dispositions);
  const fixed = taskAdvisories([task]).flatMap(({ identity, subject }): readonly FixedAdvisory[] => {
    const decided = standing.get(identity);
    if (decided?.decision !== "fixed") return [];
    const { reason } = decided;
    return [match(subject)
      .with({ kind: "finding" }, ({ finding }) => freeze({ identity, file: finding.file, line: finding.line, claim: finding.claim, reason }))
      .with({ kind: "legacy-claim" }, ({ claim }) => freeze({ identity, file: null, line: null, claim, reason }))
      .exhaustive()];
  });
  return freeze({
    deferred: freeze(inboundDeferrals(graph, task.wave).filter(({ targetTaskId }) => targetTaskId === task.id)),
    fixed: freeze(fixed),
  });
}
