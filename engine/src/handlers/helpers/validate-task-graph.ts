/**
 * Validate task graph JSON schema.
 * Usage: bun cli.ts helper validate-task-graph [--minimal] [--decompose-payload] [--fix] [--accept-data-loss]
 * Reads JSON from stdin or file arg.
 *
 * `--fix` repairs a stored graph and says every change it made; a lossy one
 * needs `--accept-data-loss`. It never repairs a decompose payload: an
 * authored answer is admitted or refused, never completed (ADR-0129).
 *
 * `--decompose-payload` is a thin shell over decompose admission, the one
 * judgement of a decompose answer: it admits the payload against the run's
 * TaskGraph (its recorded plan, its frozen manifest's test suffixes and
 * affected runner, the repository's pinning tests) exactly as the decompose stop and population
 * do, writes nothing, and prints the digest the stop would capture.
 */

import { readFileSync } from "node:fs";
import type { HookHandler, HookResult, TaskGraph } from "../../types";
import { PHASE_ORDER } from "../../config";
import { KNOWN_AGENTS, REVIEW_SUB_AGENTS } from "../../core/agent-catalog-projections";
import {
  attributeFindings,
  claimsOfSeverity,
  currentFindingAuthorityError,
  deduplicateFindingIds,
  nextOrdinal,
  parseStoredFindings,
  parseStoredRefutations,
  parseStoredResolutions,
  recoverViewOnlyClaims,
  unrecoverableViewClaims,
  salvageFindingsFromMalformedRefutations,
  salvageFindingsFromMalformedResolutions,
  salvageMalformedFindings,
  priorUnassessedError,
  RECOVERED_AGENT,
} from "../../core/findings";
import { checkPlanModelBindings, modelBindingDepsAt, type PlanBindingCheck } from "./validate-model-bindings";
import {
  orphanExecutionReservationError,
  auditedSameWaveEdges,
  taskDependencyErrors,
  taskGraphLifecycleErrors,
  parseTaskGraph,
  taskIdError,
  storedTaskErrors,
} from "../../state-manager";
import { type ValidationResult, ok, fail } from "./validation-result";
import { parseSpecTraceContract, specTraceDiagnosticMessages } from "../../core/spec-trace";
import { parseTaskVerificationPolicy } from "../../core/verification-policy";
import { parseAcceptanceContracts } from "../../core/acceptance-contract";
import { redThenGreenScope, type RedThenGreenScope } from "../../core/proof-obligations";
import { parseFrozenVerificationManifest } from "../../core/verification-manifest";
import { isRecord } from "../../core/plain-record";
import { adrWaveErrors, waveGapErrors } from "../../core/roster-waves";
import { decomposeReplyFrom } from "../../core/decompose-capture";
import { taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import { admitCollectedDecomposition, observeGraphPlan, renderAdmissionFailure } from "./decompose-admission";
import { observePopulationManifest } from "./population-authority";
import { renderCollectionNotice } from "../../core/test-collection";
import { probeCollection } from "../../orchestration/test-collection-probe";
export type { ValidationResult } from "./validation-result";

const VALID_PHASES = new Set<string>(PHASE_ORDER);

/** Validate phase-tracking fields only; task fields are ignored. */
export function validateMinimal(json: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];

  const cp = json.current_phase as string | undefined;
  if (!cp) errors.push("Missing required field: current_phase");
  else if (!VALID_PHASES.has(cp)) errors.push(`current_phase '${cp}' not a valid phase`);

  if (typeof json.phase_artifacts !== "object" || Array.isArray(json.phase_artifacts)) {
    errors.push("phase_artifacts must be object");
  }
  if (!Array.isArray(json.skipped_phases)) errors.push("skipped_phases must be array");
  if (!("spec_file" in json)) errors.push("Missing required field: spec_file");
  if (!("plan_file" in json)) errors.push("Missing required field: plan_file");

  return errors.length === 0 ? ok() : fail(errors);
}

/** Fix minimal graph — preserve valid fields, default invalid ones */
function fixMinimal(json: Record<string, unknown>): string {
  return JSON.stringify({
    current_phase: VALID_PHASES.has(json.current_phase as string) ? json.current_phase : "init",
    phase_artifacts: typeof json.phase_artifacts === "object" && !Array.isArray(json.phase_artifacts)
      ? json.phase_artifacts : {},
    skipped_phases: Object.freeze(Array.isArray(json.skipped_phases) ? [...json.skipped_phases] : []),
    spec_file: "spec_file" in json ? json.spec_file : null,
    plan_file: "plan_file" in json ? json.plan_file : null,
  }, null, 2);
}

/** The graph's I6 scope — its era and the contract writers that era exempts —
 *  which decides the obligations each stored Proof carries (INV-6), as the
 *  loader builds it. A malformed manifest or `acceptance_contracts` is already
 *  reported by `parseTaskGraph` in `validateFull`; its Tasks are then checked
 *  as the legacy era or with no writers, so the graph stays refused. */
function taskGraphRedThenGreenScope(json: Record<string, unknown>): RedThenGreenScope {
  const manifest = json.verification_manifest === undefined
    ? undefined
    : parseFrozenVerificationManifest(json.verification_manifest);
  const contracts = json.acceptance_contracts === undefined
    ? undefined
    : parseAcceptanceContracts(json.acceptance_contracts);
  return redThenGreenScope(
    manifest?.ok === true ? manifest.value : undefined,
    contracts?.ok === true ? contracts.value : [],
  );
}

/**
 * Validate a stored TaskGraph: one `StateManager.load()` must be able to open,
 * so it is held to every load-boundary rule. A decompose payload is never
 * judged here: decompose admission (`admitDecomposition`) is its one gate.
 */
export function validateFull(json: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];
  const decoded = parseTaskGraph(json);
  if (!decoded.ok) errors.push(decoded.error);
  errors.push(...taskGraphLifecycleErrors(json));

  // Required top-level fields — path fields must be real strings, not merely
  // truthy, or a garbage value silently disarms downstream plan-based checks
  for (const field of ["plan_title", "plan_file", "spec_file"]) {
    if (!json[field]) errors.push(`Missing required field: ${field}`);
    else if (typeof json[field] !== "string") errors.push(`Field '${field}' must be a string`);
  }
  if (!json.tasks) errors.push("Missing required field: tasks");
  if (
    json.current_wave !== undefined &&
    (typeof json.current_wave !== "number" || !Number.isSafeInteger(json.current_wave) || json.current_wave < 1)
  ) {
    errors.push(`current_wave must be an integer >= 1 within the safe-integer range when present, got ${JSON.stringify(json.current_wave)}`);
  }

  const tasks = json.tasks;
  if (!Array.isArray(tasks)) {
    errors.push("'tasks' must be an array");
    return fail(errors);
  }

  if (tasks.length === 0) errors.push("'tasks' array is empty");

  const taskRecords = tasks.map((task) => isRecord(task) ? task : null);
  const validTaskRecords = taskRecords.filter((task): task is Record<string, unknown> => task !== null);
  const taskIds = validTaskRecords.flatMap((task) =>
    typeof task.id === "string" && task.id !== "" ? [task.id] : [],
  );
  const duplicateIds = [...new Set(taskIds.filter((id, index) => taskIds.indexOf(id) !== index))];
  for (const id of duplicateIds) errors.push(`Duplicate task id: ${id}`);
  const orphan = orphanExecutionReservationError(validTaskRecords, json.executing_tasks);
  if (orphan !== null) errors.push(orphan);
  errors.push(...taskDependencyErrors(validTaskRecords, auditedSameWaveEdges(json.wave_plan_edits)));

  const redThenGreen = taskGraphRedThenGreenScope(json);
  for (let i = 0; i < tasks.length; i++) {
    const task = taskRecords[i];
    if (task === null) {
      errors.push(`Task [${i}]: must be an object`);
      continue;
    }
    const tid = typeof task.id === "string" ? task.id : undefined;

    if (!tid) { errors.push(`Task [${i}]: missing 'id'`); continue; }
    const identityError = taskIdError(tid, `Task ${tid}`);
    if (identityError !== null) errors.push(identityError);

    if (typeof task.description !== "string" || task.description.trim() === "") {
      errors.push(`Task ${tid}: 'description' must be a non-empty string`);
    }
    const agent = task.agent;
    if (typeof agent !== "string" || agent.trim() === "") {
      errors.push(`Task ${tid}: 'agent' must be a non-empty string`);
    } else if (!KNOWN_AGENTS.has(agent)) {
      errors.push(`Task ${tid}: unknown agent '${agent}'`);
    }

    const wave = task.wave as number | undefined;
    if (wave === undefined) errors.push(`Task ${tid}: missing 'wave'`);
    else if (!Number.isSafeInteger(wave) || wave < 1) errors.push(`Task ${tid}: wave must be integer >= 1 within the safe-integer range`);

    const deps = task.depends_on;
    if (deps !== undefined && deps !== null && !Array.isArray(deps)) {
      errors.push(`Task ${tid}: 'depends_on' must be array`);
    }

    if (Array.isArray(deps) && deps.some((dep) => typeof dep !== "string")) {
      errors.push(`Task ${tid}: 'depends_on' entries must be strings`);
    }

    // Every persisted state Task is judged by the load boundary's own parser,
    // in its all-errors mode: the refusal `StateManager.load()` stops at, and
    // every findings-aggregate rule's. A second rule set here is the drift that
    // once let `helper validate-task-graph` report `{ok: true}` on a graph the
    // loader refuses to open.
    errors.push(...storedTaskErrors(task, i, redThenGreen));

    const verification = parseTaskVerificationPolicy(task, `Task ${tid}`, "stored");
    if (!verification.ok) errors.push(...verification.errors);
  }

  errors.push(...specTraceDiagnosticMessages(parseSpecTraceContract(json.spec_trace_version, tasks)));
  errors.push(...waveGapErrors(validTaskRecords), ...adrWaveErrors(validTaskRecords));
  return errors.length === 0 ? ok() : fail(errors);
}

/** What one task's findings repair changed, so the handler can say so. */
interface FindingsRepair {
  readonly fields: Record<string, unknown>;
  /** Claims that existed only in a `string[]` view and were given identity. */
  readonly recovered: readonly string[];
  /** Claims rescued from a `findings` entry too malformed to parse. */
  readonly salvaged: readonly string[];
  /** View-only claims that could not be given identity — an empty string or a
   *  no-findings sentinel. Removed, correctly, but the removal flips a task
   *  from gate-blocking to gate-passing, so it is reported like every other
   *  lossy path rather than being inferred from a count that never saw it. */
  readonly unrecoverableViewClaims: readonly string[];
  /** Ids that collided and were re-minted. */
  readonly reminted: number;
  /** Malformed active `findings` entries carrying nothing salvageable. Counted
   *  and reported rather than vanishing between the raw array and parsed one. */
  readonly dropped: number;
  /** Claims returned to the active set from malformed refutation envelopes. */
  readonly recoveredRefutationFindings: readonly string[];
  /** Malformed `refuted_findings` records whose audit trail was unrecoverable. */
  readonly droppedRefutations: number;
  /** Claims returned to the active set from malformed remediation envelopes. */
  readonly recoveredResolutionFindings: readonly string[];
  /** Malformed remediation records whose audit trail was unrecoverable. */
  readonly droppedResolutions: number;
  /** The review record was cleared because its evidence-failure biconditional
   *  was broken and no honest reconstruction exists. */
  readonly clearedReviewRecord: boolean;
}

/**
 * Recover findings that survive only as malformed entries or as claims left in
 * a derived view.
 *
 * Both recoveries exist for the same reason: a finding that reaches only the
 * `critical_findings`/`advisory_findings` string views, or that is structurally
 * broken in `findings`, would otherwise be dropped by repair — and dropping one
 * silently loses a blocker. What cannot be recovered is reported rather than
 * discarded.
 */
function salvageAndRecoverFindings(
  t: Record<string, unknown>,
  rawFindings: readonly unknown[],
  parsed: ReturnType<typeof deduplicateFindingIds>,
  refuted: ReturnType<typeof parseStoredRefutations>,
  resolved: ReturnType<typeof parseStoredResolutions>,
) {
  const salvagedDrafts = salvageMalformedFindings(rawFindings);
  const salvagedFindings = salvagedDrafts.length === 0
    ? []
    : attributeFindings(
        salvagedDrafts,
        RECOVERED_AGENT,
        nextOrdinal(parsed, refuted, RECOVERED_AGENT, resolved),
      );
  const identified = [...parsed, ...salvagedFindings];

  const viewClaims = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((claim): claim is string => typeof claim === "string") : [];
  const recoveredFindings = recoverViewOnlyClaims(
    identified,
    refuted,
    { critical: viewClaims(t.critical_findings), advisory: viewClaims(t.advisory_findings) },
    resolved,
  );
  return {
    salvagedFindings,
    recoveredFindings,
    findings: [...identified, ...recoveredFindings],
    unrecoverable: unrecoverableViewClaims(
      identified,
      viewClaims(t.critical_findings),
      viewClaims(t.advisory_findings),
    ),
  };
}

/**
 * Normalize the three stored containers and recover findings nested inside
 * malformed refutation/resolution records.
 *
 * A singleton object is malformed as a CONTAINER but not necessarily as a
 * record, so it is normalized to one entry rather than read as no evidence —
 * discarding it would lose the audit record and any finding nested in it.
 */
function readFindingContainers(t: Record<string, unknown>) {
  const asEntries = (raw: unknown): readonly unknown[] => {
    if (Array.isArray(raw)) return raw;
    if (raw === undefined) return [];
    return [raw];
  };

  const rawRefutations = asEntries(t.refuted_findings);
  const rawResolutions = asEntries(t.resolved_findings);
  const rawFindings = asEntries(t.findings);
  const refuted = parseStoredRefutations(rawRefutations);
  const resolved = parseStoredResolutions(rawResolutions);
  const stored = parseStoredFindings(rawFindings);

  const represented = [
    ...stored,
    ...refuted.map((record) => record.finding),
    ...resolved.map((record) => record.finding),
  ];
  type FindingIdentity = { readonly id: string; readonly severity: string; readonly claim: string };
  const sameFinding = (left: FindingIdentity, right: FindingIdentity): boolean =>
    left.id === right.id && left.severity === right.severity && left.claim === right.claim;

  const recoveredRefutationFindings = salvageFindingsFromMalformedRefutations(rawRefutations)
    .filter((candidate) => !represented.some((existing) => sameFinding(existing, candidate)));
  const recoveredResolutionFindings = salvageFindingsFromMalformedResolutions(rawResolutions)
    .filter((candidate) => ![...represented, ...recoveredRefutationFindings]
      .some((existing) => sameFinding(existing, candidate)));

  return {
    rawFindings,
    refuted,
    resolved,
    stored,
    recoveredRefutationFindings,
    recoveredResolutionFindings,
    rawRefutedCount: rawRefutations.length,
    rawResolvedCount: rawResolutions.length,
    rawFindingCount: rawFindings.length,
  };
}

/**
 * Repair one task's findings and the two `string[]` views over them.
 *
 * Every path here CONSERVES claims, or SAYS that it could not. That is the
 * whole rule, and it used not to hold in two ways. A claim in
 * `critical_findings` with no counterpart in `findings` was deleted, silently,
 * by the repair the load-boundary diagnostic itself tells the operator to run —
 * and the Wave Gate counts that view, so the deletion turned a blocking
 * wave into a passing one. A claim carried ONLY by a malformed `findings` entry
 * was deleted the same way, because conservation rested entirely on the views
 * still holding it and nothing reported the difference when they did not.
 *
 * Four repairs, in order:
 *
 *   1. Findings nested in malformed refutation/remediation records are
 *      recovered before those unusable audit envelopes are dropped and counted.
 *   2. Stored and recovered findings with colliding ids are re-minted, because
 *      the load boundary rejects duplicates and repair must clear that dead end.
 *   3. Malformed active `findings` entries lose their IDENTITY, not their claim:
 *      `salvageMalformedFindings` re-mints usable claims under RECOVERED_AGENT;
 *      entries with no usable severity or claim are counted as dropped.
 *   4. Claims present only in a view gain identity after salvage. This makes a
 *      pre-identity task adjudicable and prevents a salvaged claim being minted
 *      twice when the views are re-derived.
 *
 * The views are then re-derived from the result, which is the lockstep
 * `findingsLockstepError` proves at load.
 */
function fixTaskFindings(t: Record<string, unknown>): FindingsRepair {
  const { rawFindings, refuted, resolved, stored, recoveredRefutationFindings,
    recoveredResolutionFindings, rawRefutedCount, rawResolvedCount, rawFindingCount } = readFindingContainers(t);
  // Order- and length-preserving, so an id that differs at the same index is
  // exactly one this repair re-minted. Recovered nested findings participate in
  // the same collision proof before returning to the active set.
  const beforeDedup = [...stored, ...recoveredRefutationFindings, ...recoveredResolutionFindings];
  const parsed = deduplicateFindingIds(beforeDedup, refuted, resolved);
  const reminted = parsed.filter((finding, index) => finding.id !== beforeDedup[index]?.id).length;

  const salvage = salvageAndRecoverFindings(t, rawFindings, parsed, refuted, resolved);
  const { salvagedFindings, recoveredFindings, findings, unrecoverable } = salvage;

  const review = repairReviewRecord(t);
  const runInvalidated = t.review_run !== undefined && (
    recoveredFindings.length > 0 || salvagedFindings.length > 0 ||
    unrecoverable.length > 0 || reminted > 0 || recoveredRefutationFindings.length > 0 ||
    recoveredResolutionFindings.length > 0 ||
    rawFindingCount !== stored.length || rawRefutedCount !== refuted.length ||
    rawResolvedCount !== resolved.length
  );

  return {
    fields: {
      findings,
      critical_findings: [...claimsOfSeverity(findings, "critical")],
      advisory_findings: [...claimsOfSeverity(findings, "advisory")],
      refuted_findings: refuted,
      resolved_findings: resolved,
      ...review.fields,
      ...(runInvalidated
        ? {
            review_run: undefined,
            review_status: "pending",
            review_error: undefined,
            review_evidence_failures: undefined,
            review_prior_unassessed: undefined,
          }
        : {}),
    },
    recovered: recoveredFindings.map((finding) => finding.claim),
    salvaged: salvagedFindings.map((finding) => finding.claim),
    unrecoverableViewClaims: unrecoverable,
    reminted,
    dropped: rawFindingCount - stored.length - salvagedFindings.length,
    recoveredRefutationFindings: recoveredRefutationFindings.map((finding) => finding.claim),
    droppedRefutations: rawRefutedCount - refuted.length,
    recoveredResolutionFindings: recoveredResolutionFindings.map((finding) => finding.claim),
    droppedResolutions: rawResolvedCount - resolved.length,
    clearedReviewRecord: review.cleared || runInvalidated,
  };
}

/**
 * Repair the review record's evidence-failure invariant
 * (`evidenceFailureError` at the load boundary): the status is
 * `evidence_capture_failed` exactly when `review_evidence_failures` names at
 * least one reviewer, and only that state may retain `review_error`.
 *
 * There is no honest reconstruction of a broken pairing — nothing on disk says
 * WHICH reviewer's transcript could not be parsed — so the repair clears the
 * whole review record rather than guessing. That is the fail-closed direction:
 * `checkReviews` counts a task with no review_status as unreviewed and fails the
 * gate, whereas inventing an agent name would leave a block nothing can clear,
 * and dropping the status alone would advance a wave over a reviewer whose
 * findings were never captured.
 */
function repairReviewRecord(t: Record<string, unknown>): {
  readonly fields: Record<string, unknown>;
  readonly cleared: boolean;
} {
  const raw = t.review_evidence_failures;
  const run = typeof t.review_run === "object" && t.review_run !== null && !Array.isArray(t.review_run)
    ? t.review_run as Record<string, unknown>
    : null;
  const expected = Array.isArray(run?.expected_agents) &&
    run.expected_agents.every((agent) => typeof agent === "string")
    ? new Set(run.expected_agents as string[])
    : null;
  const allowed = expected ?? REVIEW_SUB_AGENTS;
  const agents = Array.isArray(raw)
    ? [...new Set(raw.filter((a): a is string =>
        typeof a === "string" && a.trim() !== "" && allowed.has(a),
      ))]
    : [];
  const failed = t.review_status === "evidence_capture_failed";
  const rawArrayWellFormed = raw === undefined || (
    Array.isArray(raw) &&
    raw.every((agent) => typeof agent === "string" && agent.trim() !== "" && allowed.has(agent)) &&
    new Set(raw).size === raw.length
  );
  const reviewErrorWellFormed = t.review_error === undefined ||
    (typeof t.review_error === "string" && t.review_error.trim() !== "");
  const staleReviewError = !failed && t.review_error !== undefined;
  const wellFormed = failed === agents.length > 0 && rawArrayWellFormed &&
    reviewErrorWellFormed && !staleReviewError;

  if (wellFormed) {
    // Install the canonical fresh array. Duplicate, blank, or unknown entries
    // make `wellFormed` false and clear the inconsistent review record below.
    // A prior-unassessed list that is not the engine's, or that describes a
    // reviewer whose failure is gone, is dropped: the failed slot still blocks
    // the gate through `review_evidence_failures`, only its restart line goes.
    const priorUnassessed = priorUnassessedError(t, "repair") === null ? {} : { review_prior_unassessed: undefined };
    return {
      fields: { ...(agents.length > 0 ? { review_evidence_failures: agents } : {}), ...priorUnassessed },
      cleared: false,
    };
  }
  return {
    fields: {
      review_status: "pending",
      review_error: undefined,
      review_evidence_failures: undefined,
      review_prior_unassessed: undefined,
    },
    cleared: true,
  };
}

/** What `fixFull` changed beyond structural defaults — reported, never silent. */
export interface FixReport {
  readonly json: string;
  readonly notes: readonly string[];
  /** Exact notes for transformations that discard unrecoverable source data. */
  readonly dataLoss: readonly string[];
}

/**
 * Fix full graph — add missing per-task defaults and restore findings lockstep.
 *
 * Returns the notes rather than writing them: `--fix` is a pure transformation
 * whose output is piped, and a repair that changed a claim's identity must reach
 * the operator's stderr rather than only the file.
 */
const currentWaveIsValid = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

function pushDataLoss(notes: string[], dataLoss: string[], note: string): void {
  notes.push(note);
  dataLoss.push(note);
}

function appendDroppedFindingNote(id: string, repair: FindingsRepair, notes: string[], dataLoss: string[]): void {
  if (repair.dropped === 0) return;
  const note =
    `${id}: DROPPED ${repair.dropped} findings entr(y/ies) carrying no usable claim — ` +
    `data lost; check the reviewer output for this task`;
  pushDataLoss(notes, dataLoss, note);
}

function appendDroppedAuditNote(
  id: string,
  count: number,
  recordKind: string,
  preservation: string,
  notes: string[],
  dataLoss: string[],
): void {
  if (count === 0) return;
  const note = `${id}: DROPPED ${count} malformed ${recordKind} record(s) — audit trail lost; ${preservation}`;
  pushDataLoss(notes, dataLoss, note);
}

function appendUnrecoverableViewNotes(id: string, repair: FindingsRepair, notes: string[], dataLoss: string[]): void {
  for (const claim of repair.unrecoverableViewClaims) {
    const note =
      `${id}: DROPPED view-only claim carrying no finding — "${claim}". ` +
      `The wave gate counts that view and does not filter sentinels, so this task ` +
      `blocked the gate before this repair and no longer does`;
    pushDataLoss(notes, dataLoss, note);
  }
}

function appendFindingsRepairNotes(id: string, repair: FindingsRepair, notes: string[], dataLoss: string[]): void {
  for (const claim of repair.recovered) notes.push(`${id}: recovered view-only claim into findings — "${claim}"`);
  for (const claim of repair.salvaged) notes.push(`${id}: re-minted identity for a malformed findings entry — "${claim}"`);
  if (repair.reminted > 0) notes.push(`${id}: re-minted ${repair.reminted} colliding finding id(s)`);
  appendDroppedFindingNote(id, repair, notes, dataLoss);
  for (const claim of repair.recoveredRefutationFindings) notes.push(`${id}: recovered finding from malformed refutation record — "${claim}"`);
  appendDroppedAuditNote(
    id,
    repair.droppedRefutations,
    "refutation",
    "valid nested findings were preserved or returned to the active set",
    notes,
    dataLoss,
  );
  for (const claim of repair.recoveredResolutionFindings) notes.push(`${id}: recovered finding from malformed remediation resolution — "${claim}"`);
  appendDroppedAuditNote(
    id,
    repair.droppedResolutions,
    "remediation resolution",
    "valid nested findings were returned to the active set",
    notes,
    dataLoss,
  );
  if (repair.clearedReviewRecord) {
    notes.push(`${id}: cleared an inconsistent review evidence-failure record and reset review_status to pending`);
  }
  appendUnrecoverableViewNotes(id, repair, notes, dataLoss);
}

function fixTaskRecord(rawTask: unknown, taskIndex: number, notes: string[], dataLoss: string[]): unknown {
  if (!isRecord(rawTask)) {
    notes.push(`tasks[${taskIndex}]: cannot repair non-object task entry ${JSON.stringify(rawTask)}; refusing unchanged input`);
    return rawTask;
  }
  const currentAuthorityError = currentFindingAuthorityError(rawTask);
  if (currentAuthorityError !== null) {
    notes.push(`tasks[${taskIndex}]: ${currentAuthorityError}; refusing unchanged input`);
    return rawTask;
  }
  const repair = fixTaskFindings(rawTask);
  const id = typeof rawTask.id === "string" ? rawTask.id : "<task with no id>";
  appendFindingsRepairNotes(id, repair, notes, dataLoss);
  appendDefaultNotes(id, rawTask, notes, dataLoss);
  return {
    ...rawTask,
    depends_on: Array.isArray(rawTask.depends_on) ? rawTask.depends_on : [],
    status: rawTask.status ?? "pending",
    review_status: rawTask.review_status ?? "pending",
    ...repair.fields,
  };
}

/**
 * Every default the repair writes into a stored Task, said (loom#328 B3). An
 * absent field is defaulted and noted; a present `depends_on` that is not an
 * array is discarded, which loses the Task's ordering, so it is data loss the
 * operator must accept explicitly. A decompose payload is never repaired.
 */
function appendDefaultNotes(id: string, rawTask: Readonly<Record<string, unknown>>, notes: string[], dataLoss: string[]): void {
  if (rawTask.depends_on === undefined || rawTask.depends_on === null) {
    notes.push(`${id}: depends_on was ${rawTask.depends_on === null ? "null" : "absent"}; set to [] (no dependency)`);
  } else if (!Array.isArray(rawTask.depends_on)) {
    pushDataLoss(notes, dataLoss, `${id}: DISCARDED malformed depends_on ${JSON.stringify(rawTask.depends_on)} and set it to [] — the Task's ordering is lost; restore it by hand`);
  }
  if (rawTask.status === undefined) notes.push(`${id}: status was absent; set to pending`);
  if (rawTask.review_status === undefined) notes.push(`${id}: review_status was absent; set to pending`);
}

export function fixFull(json: Record<string, unknown>): FixReport {
  const tasks: readonly unknown[] = Array.isArray(json.tasks) ? json.tasks : [];
  const notes: string[] = [];
  const dataLoss: string[] = [];
  const currentWaveValid = currentWaveIsValid(json.current_wave);
  if (json.current_wave !== undefined && !currentWaveValid) {
    notes.push(`normalized invalid current_wave ${JSON.stringify(json.current_wave)} to 1`);
  }
  const taskIds = new Set(tasks.flatMap((task) =>
    isRecord(task) && typeof task.id === "string" ? [task.id] : []));
  const executing = Array.isArray(json.executing_tasks)
    ? json.executing_tasks.filter((id) => {
        if (typeof id !== "string" || taskIds.has(id)) return true;
        notes.push(`removed orphan execution reservation ${id}; no Task with that id exists`);
        return false;
      })
    : json.executing_tasks;
  const fixed = {
    ...json,
    ...(json.current_wave === undefined ? {} : { current_wave: currentWaveValid ? json.current_wave : 1 }),
    ...(json.executing_tasks === undefined ? {} : { executing_tasks: executing }),
    tasks: tasks.map((rawTask, taskIndex) => fixTaskRecord(rawTask, taskIndex, notes, dataLoss)),
  };
  return { json: JSON.stringify(fixed, null, 2), notes, dataLoss };
}

/** The verdict on a repaired graph's JSON, held to the same tier the input was. */
function revalidateRepair(repairedJson: string, isMinimal: boolean): ValidationResult {
  const repaired: unknown = JSON.parse(repairedJson);
  if (!isRecord(repaired)) return fail(["repaired task graph is not a JSON object"]);
  return isMinimal ? validateMinimal(repaired) : validateFull(repaired);
}

/** The task records of a graph, or `[]` when `tasks` is absent or not an array. */
function tasksOf(json: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(json.tasks) ? (json.tasks as Record<string, unknown>[]) : [];
}

/**
 * The binding verdict on JSON given to this CLI. The JSON may be piped or a
 * copy anywhere, so it names no project: its relative paths are read in the
 * directory the CLI is run in, like the file argument itself.
 */
const checkGivenBindings = (json: Record<string, unknown>): PlanBindingCheck =>
  checkPlanModelBindings(json.plan_file, tasksOf(json), modelBindingDepsAt(process.cwd()));

const refusedPayload = (message: string): HookResult => ({ kind: "error", message: `validate-task-graph --decompose-payload: ${message}` });

/**
 * Admit a decompose payload against the run's TaskGraph, read-only: the same
 * admission the decompose stop and population run, under the same recorded
 * plan, frozen test suffixes and repository. On admission it prints the
 * digest the stop captures for this payload (stdout), the one owner of the
 * payload's canonical form.
 */
async function admitDecomposePayload(raw: unknown): Promise<HookResult> {
  const reply = decomposeReplyFrom(raw);
  if (!reply.ok) return refusedPayload(`the payload is not JSON data: ${reply.error}`);
  const statePath = taskGraphPath();
  const mgr = StateManager.fromPath(statePath);
  if (mgr === null) {
    return refusedPayload(`a payload is admitted against the run's TaskGraph, and there is none at ${statePath}`);
  }
  let state: TaskGraph;
  try {
    state = mgr.load();
  } catch (error) {
    return refusedPayload(`cannot read the TaskGraph at ${statePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const graphPlan = observeGraphPlan(state, statePath);
  if (!graphPlan.ok) return refusedPayload(`Decompose admission unavailable: ${graphPlan.error}`);
  const manifest = observePopulationManifest(graphPlan.value.project);
  if (!manifest.ok) return refusedPayload(manifest.error);
  const admission = await admitCollectedDecomposition(reply.value, { ...graphPlan.value, manifest: manifest.value }, probeCollection);
  if (admission.kind !== "admitted") return { kind: "error", message: renderAdmissionFailure(admission) };
  process.stdout.write(`${admission.reply.digest}\n`);
  process.stderr.write(
    `Decompose payload admitted: ${admission.decompose.tasks.length} tasks; its decompose stop captures digest ${admission.reply.digest}\n`,
  );
  for (const notice of admission.notices) process.stderr.write(`${renderCollectionNotice(notice)}\n`);
  return { kind: "passthrough" };
}

const handler: HookHandler = async (stdin, args) => {
  const isMinimal = args.includes("--minimal");
  const isDecomposePayload = args.includes("--decompose-payload");
  const isFix = args.includes("--fix");
  const acceptsDataLoss = args.includes("--accept-data-loss");
  if (isFix && isDecomposePayload) {
    return {
      kind: "error",
      message: "validate-task-graph: --fix is refused with --decompose-payload. A decompose payload is never repaired: " +
        "a default would stand in for an answer the decompose agent never gave (ADR-0129). Re-spawn decompose-agent " +
        "with the refusal's defects instead",
    };
  }

  // Read JSON from stdin or file arg
  const fileArg = args.find((a) =>
    a !== "--minimal" && a !== "--decompose-payload" && a !== "--fix" && a !== "--accept-data-loss" && a !== "-"
  );
  let raw: string;

  if (fileArg && fileArg !== "-") {
    try {
      raw = readFileSync(fileArg, "utf-8");
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return {
        kind: "error",
        message: code === "ENOENT"
          ? `File not found: ${fileArg}`
          : `Cannot read task graph file ${fileArg}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  } else {
    raw = stdin;
  }

  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isDecomposePayload) return await admitDecomposePayload(parsed);
    // `JSON.parse` yields any JSON value, not an object. Assigning `null`, an
    // array, or a bare number straight into `Record<string, unknown>` compiled
    // fine and then threw an uncaught TypeError on the first property access
    // downstream — past the refusal this branch exists to produce.
    if (!isRecord(parsed)) {
      return { kind: "error", message: "Invalid JSON: task graph must be a JSON object" };
    }
    json = parsed;
  } catch (e) {
    // Unparseable input is a refusal on EVERY path, including `--fix --minimal`.
    // That branch used to write `fixMinimal({})` and return `passthrough`
    // (exit 0), so a corrupt graph produced a clean success and a plausible
    // default graph — with the parse error discarded and the `repair.dataLoss`
    // refusal structurally unable to fire, because the "repair" was diffed
    // against an empty stub rather than the real bytes. `--fix` repairs
    // valid-but-incomplete JSON; `{}` is still a legal input for callers that
    // want the canonical template. The caught message is preserved: every
    // sibling catch in this file reports the real cause.
    return {
      kind: "error",
      message: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (isFix) {
    // Validation of the INPUT is deliberately not run here. `validateFull`
    // writes `new_tests_required=false` warnings to stderr as a side effect,
    // and this path discards its result and re-validates the REPAIRED graph
    // below — so evaluating it eagerly printed every such warning twice, once
    // for a verdict nothing reads.
    const repair = isMinimal
      ? { json: fixMinimal(json), notes: [], dataLoss: [] }
      : fixFull(json);
    if (repair.dataLoss.length > 0 && !acceptsDataLoss) {
      return {
        kind: "error",
        message: [
          "validate-task-graph --fix refused a lossy repair; inspect the source evidence or retry with --accept-data-loss:",
          ...repair.dataLoss.map((loss) => `  - ${loss}`),
        ].join("\n"),
      };
    }
    process.stdout.write(repair.json);
    // A repair that gave a claim identity or renamed one changed the data the
    // panel will vote on. Silent conservation is still a change.
    for (const note of repair.notes) process.stderr.write(`  ${note}\n`);
    // Re-validate the REPAIRED graph, not the input. Reporting the input's
    // errors as "remaining" told the operator the repair had failed on exactly
    // the runs where it succeeded — and named issues they would then go looking
    // for in a file that no longer has them. A repair that cannot clear an error
    // is worth saying; one that did is worth not saying.
    const after = revalidateRepair(repair.json, isMinimal);
    if (!after.ok) {
      process.stderr.write(`Fixed structural defaults; ${after.errors.length} issues remain\n`);
      for (const err of after.errors) process.stderr.write(`  - ${err}\n`);
    }
    // --fix is a transformation, not a gate — but binding problems are not
    // structurally fixable, so surface them rather than dropping them.
    // populate-task-graph enforces bindings fail-closed before any state write.
    if (!isMinimal) {
      const bindings = checkGivenBindings(json);
      if (!bindings.ok) {
        process.stderr.write(`Executable-model binding issues (not fixable by --fix; populate-task-graph will block):\n`);
        for (const err of bindings.errors) process.stderr.write(`  - ${err}\n`);
      }
    }
    return { kind: "passthrough" };
  }

  const result = isMinimal ? validateMinimal(json) : validateFull(json);

  if (!result.ok) {
    return {
      kind: "error",
      message: [`Validation FAILED (${result.errors.length} errors):`, ...result.errors.map((e) => `  - ${e}`)].join("\n"),
    };
  }

  // Executable-models policy: cross-check model bindings declared in the plan.
  // Fail-closed — an unreadable plan is an error, not a skipped check; plans
  // without model sections produce zero checks (genuine opt-out).
  if (!isMinimal) {
    const bindings = checkGivenBindings(json);
    if (!bindings.ok) {
      return {
        kind: "error",
        message: [`Executable-model binding validation FAILED (${bindings.errors.length} errors):`, ...bindings.errors.map((e) => `  - ${e}`)].join("\n"),
      };
    }
    const { models } = bindings.plan;
    if (models.lifecycles.length > 0 || models.pipeline !== null || models.invariants.length > 0) {
      process.stderr.write(`Executable-model bindings valid: ${models.lifecycles.length} lifecycles, ${models.pipeline ? 1 : 0} pipeline, ${models.invariants.length} invariants\n`);
    }
  }

  process.stderr.write(isMinimal ? "Minimal graph valid\n" : `Task graph valid: ${(json.tasks as unknown[]).length} tasks\n`);
  return { kind: "passthrough" };
};

export default handler;
