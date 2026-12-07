/**
 * Requirement Coverage Projection — the pure join of one Spec Index against the
 * whole protected Task roster: rows describe the current Wave, unclaimed
 * completion lists consider every Wave, and completed earlier Waves are
 * compared for Requirement drift since they passed.
 *
 * Every verdict here is decided by structure alone: an identifier is in the
 * Spec Index or it is not, a Task declared artifacts or it did not, a recorded
 * content hash equals the current one or it does not. None of it needs a model,
 * so none of it is prose. What survives as `candidate-pass` is exactly the
 * residue that genuinely requires reading code — the model's job shrinks to
 * behaviour, and `/spec-check` stops re-deriving the graph it was already
 * handed.
 *
 * Two facts about a row are deliberately orthogonal and never collapsed:
 * **who decides it** (`claimDecider`) and **how bad it is** (`claimSeverity`).
 * A Requirement whose text drifted since the claim is a CRITICAL-adjacent fact
 * about the specification AND an open question about the code, so it is graded
 * `MEDIUM` and still handed to the Agent. Folding those two axes into one
 * severity string is what told the Agent to skip the assessment the verdict
 * exists to request.
 *
 * The projection is derived join input, never a second source of truth: the
 * Spec Index owns Requirement identity, the protected TaskGraph owns the
 * Task→Requirement edges, and this module owns neither.
 */

import { match, P } from "ts-pattern";
import type {
  NonEmpty,
  ParsedSpec,
  SpecContentHash,
  SpecEntry,
  SpecEntryId,
  SpecGlossaryEntry,
  SpecParseError,
} from "./parse-spec";
import { specParseErrorMessage } from "./parse-spec";
import { parseArtifactDigest, type ArtifactDigest, mapNonEmpty, nonEmpty } from "./orchestration-contract";
import { DECISION_RECORD_AGENT, DISTILL_AGENT } from "./model-profiles";

/**
 * The families a Task may legitimately claim to have completed. `OOS` is
 * absent by construction: claiming to complete an excluded item is a category
 * error, and the branded families make that unrepresentable rather than
 * merely unlikely.
 */
export type CompletableEntry = SpecEntry<"FR"> | SpecEntry<"AS">;

/**
 * A hash as protected Task state actually holds it, classified at the boundary.
 *
 * The persisted form is an unbranded string in a hand-editable file, so it
 * enters the type through this parse rather than by assertion. Carrying the
 * rejected value as its own case is the point: dropping it made a truncated or
 * tampered hash indistinguishable from one that was never recorded.
 */
export type RecordedHash =
  | Readonly<{ kind: "readable"; hash: SpecContentHash }>
  | Readonly<{ kind: "unreadable"; stored: string }>;

/**
 * Whether the Requirement text still says what it said when the Task claimed
 * it. Orthogonal to whether the claim is implemented, so it travels beside the
 * verdict rather than collapsing into it.
 */
export type DriftFact =
  | Readonly<{ kind: "unverifiable"; populationObservation?: SpecIndexObservation }>
  | Readonly<{ kind: "unreadable-record"; stored: string }>
  | Readonly<{ kind: "stable" }>
  | Readonly<{ kind: "drifted"; recorded: SpecContentHash; current: SpecContentHash }>;

/**
 * One Requirement Completion Claim's structural outcome.
 *
 * `candidate-pass` is the only verdict that hands work to a model; the other
 * four are decided here and are not the model's to overturn.
 */
export type ClaimVerdict =
  | Readonly<{ kind: "unknown-requirement" }>
  | Readonly<{ kind: "excluded-requirement"; entry: SpecEntry<"OOS"> }>
  | Readonly<{ kind: "not-declared"; entry: CompletableEntry }>
  | Readonly<{ kind: "not-implemented"; entry: CompletableEntry }>
  | Readonly<{ kind: "candidate-pass"; entry: CompletableEntry; drift: DriftFact }>;

export type CoverageRow = Readonly<{
  taskId: string;
  claim: string;
  verdict: ClaimVerdict;
}>;

/**
 * Why no Spec Index was available. An absent projection is an honest absence
 * with a stated reason — never a pass, and never silence.
 *
 * `unreadable` arises only from the decompose-time observer, which never
 * throws; population then refuses it as a stated reason. The Wave Gate's own
 * observation refuses outright instead, because gate evidence must name exact
 * bytes.
 */
export type SpecIndexUnavailableReason =
  | Readonly<{ kind: "no-spec-file" }>
  | Readonly<{ kind: "unreadable"; path: string; reason: string }>
  | Readonly<{
      kind: "invalid-encoding";
      path: string;
      /** Digest of the exact bytes that were not valid UTF-8. */
      contentDigest: ArtifactDigest;
      reason: string;
    }>
  | Readonly<{
      kind: "unparsed";
      path: string;
      /** Digest of the exact bytes whose parse produced `errors`. */
      contentDigest: ArtifactDigest;
      errors: NonEmpty<SpecParseError>;
    }>;

/** Compatibility name retained for existing projection callers. */
export type SpecIndexUnavailable = SpecIndexUnavailableReason;

/**
 * Compact durable identity of the Spec Index observation made while Tasks were
 * populated. The indexed arm deliberately omits ParsedSpec: requirement text
 * remains derived from the canonical Spec, never copied into the TaskGraph.
 */
export type SpecIndexObservation =
  | Readonly<{ kind: "indexed"; path: string; contentDigest: ArtifactDigest }>
  | Readonly<{ kind: "unavailable"; reason: SpecIndexUnavailableReason }>;

/**
 * A Spec Index observation. Every bytes-backed outcome carries the digest of
 * the exact bytes observed; only the `indexed` arm proves they parsed.
 * Digest-less variants mean no bytes were observed.
 * The path is caller-supplied document identity and is proved against protected
 * authority by the Wave observation consumer.
 */
export type SpecIndexAvailability =
  | Readonly<{ kind: "indexed"; path: string; contentDigest: ArtifactDigest; index: ParsedSpec }>
  | Readonly<{ kind: "unavailable"; reason: SpecIndexUnavailableReason }>;

/**
 * One Task's join input. `inCurrentWave` rides on the Task rather than arriving
 * as a separate id list: a roster and a list of ids can disagree, a flag on the
 * row cannot.
 *
 * `anchorHashes` is always a map — an empty one means the graph recorded
 * nothing, which is the same fact a missing field carries and needs no second
 * representation.
 */
export type CoverageTask = Readonly<{
  id: string;
  inCurrentWave: boolean;
  /** The Task passed its Wave Gate. Its recorded hashes then name the text that
   * Wave verified (completion re-anchors them), which is what makes drift on an
   * earlier Wave's Requirement observable. */
  completed: boolean;
  /** How the Task traces to the specification when it makes no Completion
   * Claim and no Contribution (`TaskTraceRole`). */
  traceRole: TaskTraceRole;
  completionAnchors: readonly string[];
  /** Partial Requirement Contributions. Carried because a Wave that claims no
   * completion but contributes to a later one is a legitimate shape in this
   * domain: without this field the projection cannot tell it apart from a Wave
   * that traces nowhere, and asserted the latter about the former. */
  contributions: readonly string[];
  declaredFiles: readonly string[];
  modifiedFiles: readonly string[];
  anchorHashes: ReadonlyMap<string, RecordedHash>;
  /** Completion claims of this completed Task that a spec amendment changed
   * (ADR-0087). While one still drifts from the current text, the projection
   * puts it among the current Wave's rows, so spec-check judges it again;
   * the Wave's completion re-anchors it. Absent means none. */
  rejudgeClaims?: readonly string[];
}>;

/**
 * How one Task traces to the specification apart from its Claims and
 * Contributions, lifted from engine-recorded facts alone:
 * - `authored`: decompose authored it as work; it traces only through its
 *   Completion Claims or Contributions;
 * - `decision-record`: it records an Architecture Decision for work that
 *   already shipped, and traces to the plan's decisions;
 * - `operator-added`: an audited `task-added` Wave Plan Edit added it, and it
 *   traces to the operator's recorded reason (`add-task`), which can name work
 *   on a Requirement an earlier Wave already completed and no Contribution can
 *   reach (#345);
 * - `distill`: the engine's Distill Task, which traces through the Wave Tasks
 *   it distills and so decides nothing about the Wave's trace.
 */
export type TaskTraceRole = "authored" | "decision-record" | "operator-added" | "distill";

/** Where a Task came from: decompose authored it, or an audited `task-added` Wave Plan Edit appended it. */
export type TaskOrigin = "decomposed" | "plan-edit";

/** A Task's trace role from its Agent and its origin. */
export function traceRoleOf(agent: string, origin: TaskOrigin): TaskTraceRole {
  if (agent === DECISION_RECORD_AGENT) return "decision-record";
  if (agent === DISTILL_AGENT) return "distill";
  return origin === "plan-edit" ? "operator-added" : "authored";
}

/**
 * How a Wave that claims no Requirement completion still traces to the
 * specification — four facts, and only the last is a defect:
 * - `contributions`: some Task carries a valid Requirement Contribution, a
 *   legitimate foundation Wave;
 * - `decision-records`: every Task deciding it (all but the Distill Task)
 *   records an Architecture Decision for work that already shipped, the
 *   plan's closing Wave;
 * - `operator-additions`: every Task deciding it is a decision record or was
 *   added by an audited plan edit, and at least one was added;
 * - `nowhere`: the Wave's work traces to no Requirement, a decompose defect.
 */
export type UnclaimedWaveTrace = "contributions" | "decision-records" | "operator-additions" | "nowhere";

/** What the unclaimed-Wave trace reads of one Task: its Contributions and its trace role. */
export type WaveTraceMember = Readonly<{ contributions: readonly string[]; traceRole: TaskTraceRole }>;

/**
 * How a Wave whose Tasks make no Completion Claim traces: through a
 * Contribution to a completable Requirement, else by its Tasks' roles. The
 * Distill Task is set aside; a Wave left with no Task to decide it, or holding
 * an `authored` Task, traces nowhere. The one owner of this decision for the
 * Wave Gate's projection, which passes the Spec Index's completable ids, and
 * decompose admission, which has no Spec Index and counts every named id
 * (population refuses an id the Spec Index does not define).
 */
export function unclaimedWaveTrace(
  members: readonly WaveTraceMember[],
  isCompletable: (id: string) => boolean,
): UnclaimedWaveTrace {
  if (members.some(({ contributions }) => contributions.some(isCompletable))) return "contributions";
  const deciding = members.map(({ traceRole }) => traceRole).filter((role) => role !== "distill");
  if (deciding.length === 0 || deciding.includes("authored")) return "nowhere";
  return deciding.includes("operator-added") ? "operator-additions" : "decision-records";
}

/** What decompose admission reads of one authored Task to decide its Wave's trace. Every one is `decomposed`. */
export type AuthoredTraceTask = Readonly<{
  id: string;
  wave: number;
  agent: string;
  spec_anchors: readonly string[];
  spec_contributions: readonly string[];
}>;

/**
 * Every authored Wave that would trace nowhere: none of its Tasks makes a
 * Completion Claim, and `unclaimedWaveTrace` finds no Contribution and no role
 * trace. Its Wave Gate would settle that Wave CRITICAL for want of any trace, a
 * finding no work in the Wave can remedy, so decompose refuses it before any
 * Wave runs (#345). Whether each named id is defined is population's check.
 */
export function untracedWaveErrors(tasks: readonly AuthoredTraceTask[]): readonly string[] {
  const byWave = Map.groupBy(tasks, ({ wave }) => wave);
  return [...byWave].sort(([left], [right]) => left - right).flatMap(([wave, members]) => {
    if (members.some(({ spec_anchors }) => spec_anchors.length > 0)) return [];
    const trace = unclaimedWaveTrace(members.map(({ agent, spec_contributions }) => ({
      contributions: spec_contributions,
      traceRole: traceRoleOf(agent, "decomposed"),
    })), () => true);
    if (trace !== "nowhere") return [];
    return [
      `Wave ${wave} traces to no Requirement: none of its Tasks (${members.map(({ id }) => id).join(", ")}) ` +
        "claims completion of a Requirement in spec_anchors or contributes to one in spec_contributions, so its " +
        "Wave Gate would settle spec-check CRITICAL; give at least one of them a Completion Claim or a Contribution",
    ];
  });
}

/**
 * A Requirement an earlier Wave completed whose specification no longer says
 * what that Wave verified: its text was `rewritten`, the entry was `withdrawn`
 * (it is gone, or now Out of Scope), or its recorded hash is an
 * `unreadable-record` no engine could have written, so what that Wave verified
 * can no longer be known. Advisory by construction — it never enters the
 * settled floor, because the current Wave did not do the work and cannot
 * remedy it.
 */
export type CompletedClaimDrift = Readonly<{
  taskId: string;
  claim: string;
  change:
    | Readonly<{ kind: "rewritten"; entry: CompletableEntry; recorded: SpecContentHash }>
    | Readonly<{ kind: "withdrawn" }>
    | Readonly<{ kind: "unreadable-record"; stored: string }>;
}>;

export type RequirementCoverage =
  | Readonly<{ kind: "unavailable"; reason: SpecIndexUnavailable }>
  | Readonly<{
      kind: "projected";
      /** One row per current-Wave Requirement Completion Claim, in roster order. */
      rows: readonly CoverageRow[];
      /** Functional Requirements whose *completion* no Task claims at any Wave.
       * Requirement Contributions are deliberately not counted — they are
       * partial traceability and never assert completion — so an FR listed here
       * may still have contributing work planned. Wave-independent, so it is
       * honest at every gate. */
      unclaimed: readonly SpecEntryId<"FR">[];
      /** The same join over Acceptance Scenarios. Without it the Agent has no
       * roster of scenarios to check coverage for, and the step that exists to
       * find uncovered scenarios silently iterates nothing. */
      unclaimedScenarios: readonly SpecEntryId<"AS">[];
      /** Claims of completed Tasks outside the current Wave whose Requirement
       * changed since their Wave passed. Without it a Requirement rewritten
       * after its Wave completed is never compared again. */
      completedDrift: readonly CompletedClaimDrift[];
      /** How this Wave traces to the specification when it claims no
       * completions. Only `nowhere` is a settled CRITICAL. */
      unclaimedTrace: UnclaimedWaveTrace;
      /** The typed exclusion list, replacing a grep of the Out of Scope section. */
      exclusions: NonEmpty<SpecEntry<"OOS">>;
      /** The typed glossary, replacing a grep of the Appendix table. */
      glossary: NonEmpty<SpecGlossaryEntry>;
      /** Every entry id of the Spec Index (FR, AS, OOS), in index order: the
       * Requirements a spec-check `CRITICAL:` line may name (ADR-0131). */
      requirementIds: readonly string[];
    }>;

/**
 * An entry as the join sees it. The family is decided once, at insertion, from
 * the collection the entry came out of — so nothing downstream re-derives it by
 * sniffing the identifier's prefix, which is exactly the drift the branded
 * families exist to prevent.
 */
type IndexedEntry =
  | Readonly<{ family: "completable"; entry: CompletableEntry }>
  | Readonly<{ family: "excluded"; entry: SpecEntry<"OOS"> }>;

const entryById = (index: ParsedSpec): ReadonlyMap<string, IndexedEntry> => {
  const byId = new Map<string, IndexedEntry>();
  for (const entry of [...index.frs, ...index.scenarios]) byId.set(entry.id, { family: "completable", entry });
  for (const entry of index.oos) byId.set(entry.id, { family: "excluded", entry });
  return byId;
};

/**
 * The recorded-vs-current comparison, as the only place a hash equality is
 * decided.
 *
 * Three different absences, three different facts: nothing recorded is
 * `unverifiable`, something recorded that the engine cannot have minted is
 * `unreadable-record`, and a recorded hash that disagrees is `drifted`. None of
 * them may be rendered as another — a graph carrying a value no engine could
 * have written is corrupt authority, not missing authority.
 */
function driftOf(
  anchorHashes: ReadonlyMap<string, RecordedHash>,
  claim: string,
  entry: CompletableEntry,
  populationObservation: SpecIndexObservation | undefined,
): DriftFact {
  const recorded = anchorHashes.get(claim);
  if (recorded === undefined) {
    return Object.freeze({
      kind: "unverifiable",
      ...(populationObservation === undefined ? {} : { populationObservation }),
    });
  }
  if (recorded.kind === "unreadable") {
    return Object.freeze({ kind: "unreadable-record", stored: recorded.stored });
  }
  return recorded.hash === entry.contentHash
    ? Object.freeze({ kind: "stable" })
    : Object.freeze({ kind: "drifted", recorded: recorded.hash, current: entry.contentHash });
}

/**
 * The single classification. Order is the point: an identifier that names
 * nothing cannot be assessed, an excluded identifier must not be assessed, and
 * a Requirement with no artifacts behind it has nothing to read — only what
 * survives all four gates earns a model's attention.
 */
function classify(
  task: CoverageTask,
  claim: string,
  byId: ReadonlyMap<string, IndexedEntry>,
  populationObservation: SpecIndexObservation | undefined,
): ClaimVerdict {
  const indexed = byId.get(claim);
  if (indexed === undefined) return Object.freeze({ kind: "unknown-requirement" });
  if (indexed.family === "excluded") {
    return Object.freeze({ kind: "excluded-requirement", entry: indexed.entry });
  }
  const entry = indexed.entry;
  if (task.declaredFiles.length === 0) return Object.freeze({ kind: "not-declared", entry });
  if (task.modifiedFiles.length === 0) return Object.freeze({ kind: "not-implemented", entry });
  return Object.freeze({
    kind: "candidate-pass",
    entry,
    drift: driftOf(task.anchorHashes, claim, entry, populationObservation),
  });
}

/**
 * One completed earlier-Wave claim against the current Spec Index. The hash
 * comparison is `driftOf`'s, so a completed claim and a current one can never
 * disagree on what drift is. A claim with nothing recorded has no verified text
 * to compare, so it reports only a withdrawal, which needs no hash to prove.
 */
function completedDriftOf(
  task: CoverageTask,
  claim: string,
  byId: ReadonlyMap<string, IndexedEntry>,
): CompletedClaimDrift | null {
  const of = (change: CompletedClaimDrift["change"]): CompletedClaimDrift =>
    Object.freeze({ taskId: task.id, claim, change: Object.freeze(change) });
  const indexed = byId.get(claim);
  if (indexed === undefined || indexed.family === "excluded") return of({ kind: "withdrawn" });
  const entry = indexed.entry;
  return match<DriftFact, CompletedClaimDrift | null>(driftOf(task.anchorHashes, claim, entry, undefined))
    .with({ kind: "drifted" }, ({ recorded }) => of({ kind: "rewritten", entry, recorded }))
    .with({ kind: "unreadable-record" }, ({ stored }) => of({ kind: "unreadable-record", stored }))
    .with({ kind: "stable" }, { kind: "unverifiable" }, () => null)
    .exhaustive();
}

/** The ids of `entries` no claim names, in index order: the one unclaimed rule. */
const unclaimedEntries = <F extends "FR" | "AS">(entries: readonly SpecEntry<F>[], claimed: ReadonlySet<string>): readonly SpecEntryId<F>[] =>
  Object.freeze(entries.filter(({ id }) => !claimed.has(id)).map(({ id }) => id));

/**
 * The FRs, then the Acceptance Scenarios, that no Task claims as its
 * completion (loom#198, Cause 3): the "no planned completion owner" the Wave
 * Gate's coverage projection reports, decided at population instead.
 * Contributions do not own a Requirement.
 */
export function unownedRequirements(
  index: ParsedSpec,
  completionClaims: Iterable<string>,
): readonly (SpecEntryId<"FR"> | SpecEntryId<"AS">)[] {
  const claimed = new Set(completionClaims);
  return Object.freeze([...unclaimedEntries(index.frs, claimed), ...unclaimedEntries(index.scenarios, claimed)]);
}

/**
 * The sole Requirement Coverage Projection derivation.
 *
 * Total and deterministic: the same Spec Index and roster always produce the
 * same rows in the same order, so the projection can be hashed into request
 * authority like any other frozen input.
 */
export function projectRequirementCoverage(
  specIndex: SpecIndexAvailability,
  tasks: readonly CoverageTask[],
  populationObservation?: SpecIndexObservation,
): RequirementCoverage {
  if (specIndex.kind === "unavailable") {
    return Object.freeze({ kind: "unavailable", reason: specIndex.reason });
  }
  const byId = entryById(specIndex.index);
  const rows: CoverageRow[] = [];
  const completedDrift: CompletedClaimDrift[] = [];
  const claimedAnywhere = new Set<string>();
  for (const task of tasks) {
    for (const claim of task.completionAnchors) {
      claimedAnywhere.add(claim);
      if (!task.inCurrentWave) {
        const drift = task.completed ? completedDriftOf(task, claim, byId) : null;
        // A rewritten claim a spec amendment owes a re-judgement is judged now,
        // as a row of this Wave, rather than reported as advisory drift.
        if (drift?.change.kind === "rewritten" && (task.rejudgeClaims ?? []).includes(claim)) {
          rows.push(Object.freeze({ taskId: task.id, claim, verdict: classify(task, claim, byId, populationObservation) }));
        } else if (drift !== null) {
          completedDrift.push(drift);
        }
        continue;
      }
      rows.push(Object.freeze({
        taskId: task.id,
        claim,
        verdict: classify(task, claim, byId, populationObservation),
      }));
    }
  }
  const unclaimedOf = <F extends "FR" | "AS">(entries: readonly SpecEntry<F>[]): readonly SpecEntryId<F>[] =>
    unclaimedEntries(entries, claimedAnywhere);
  return Object.freeze({
    kind: "projected",
    rows: Object.freeze(rows),
    unclaimedTrace: unclaimedWaveTrace(
      tasks.filter(({ inCurrentWave }) => inCurrentWave),
      (claim) => byId.get(claim)?.family === "completable",
    ),
    unclaimed: unclaimedOf(specIndex.index.frs),
    unclaimedScenarios: unclaimedOf(specIndex.index.scenarios),
    completedDrift: Object.freeze(completedDrift),
    exclusions: specIndex.index.oos,
    glossary: specIndex.index.glossary,
    requirementIds: Object.freeze([...specIndex.index.frs, ...specIndex.index.scenarios, ...specIndex.index.oos].map(({ id }) => id)),
  });
}

/**
 * The total renderer for every `SpecIndexUnavailable`. Exhaustive by
 * construction: a new reason cannot reach an operator without text.
 */
export function specIndexUnavailableMessage(reason: SpecIndexUnavailable): string {
  return match<SpecIndexUnavailable, string>(reason)
    .with({ kind: "no-spec-file" }, () => "the TaskGraph records no spec_file, so no Spec Index exists to join against")
    .with({ kind: "unreadable" }, ({ path, reason: cause }) => `spec file ${path} could not be read: ${cause}`)
    .with({ kind: "invalid-encoding" }, ({ path, reason: cause }) =>
      `spec file ${path} is not valid UTF-8: ${cause}`)
    .with({ kind: "unparsed" }, ({ path, errors }) =>
      `spec file ${path} is not a canonical specification: ${errors.map(specParseErrorMessage).join("; ")}`)
    .exhaustive();
}

/**
 * Who decided a row. The engine decides everything structure can settle; only
 * a `candidate-pass` is handed to an Agent, whatever its severity — which is
 * why this is derived from the verdict's kind and never from its severity.
 */
export type ClaimDecider = "engine" | "agent";

export function claimDecider(verdict: ClaimVerdict): ClaimDecider {
  return verdict.kind === "candidate-pass" ? "agent" : "engine";
}

/**
 * How bad a row is, independent of who decides it. `NONE` is not "fine" — it
 * means the structure raised nothing and the Agent's assessment supplies the
 * verdict.
 */
export type ClaimSeverity = "CRITICAL" | "MEDIUM" | "NONE";

export function claimSeverity(verdict: ClaimVerdict): ClaimSeverity {
  return match<ClaimVerdict, ClaimSeverity>(verdict)
    .with(
      P.union(
        { kind: "unknown-requirement" },
        { kind: "excluded-requirement" },
        { kind: "not-declared" },
        { kind: "not-implemented" },
      ),
      () => "CRITICAL",
    )
    .with({ kind: "candidate-pass" }, ({ drift }) => match<DriftFact, ClaimSeverity>(drift)
      // A stored hash the engine cannot have minted is corrupt authority, not
      // missing authority, and outranks every other fact about the row.
      .with({ kind: "unreadable-record" }, () => "CRITICAL")
      .with({ kind: "drifted" }, () => "MEDIUM")
      .with({ kind: "unverifiable" }, () => "NONE")
      .with({ kind: "stable" }, () => "NONE")
      .exhaustive())
    .exhaustive();
}

declare const SETTLED_CRITICAL_COUNT: unique symbol;
export type SettledCriticalCount = number & { readonly [SETTLED_CRITICAL_COUNT]: true };

declare const SETTLED_CRITICAL_FINDING: unique symbol;
export type SettledCriticalFinding = string & { readonly [SETTLED_CRITICAL_FINDING]: true };

const settledFinding = (finding: string): SettledCriticalFinding => finding as SettledCriticalFinding;
const footerIdentity = (value: string): string => JSON.stringify(value).replace(/\|/gu, "\\u007c");

/**
 * The exact engine-derived CRITICAL lines the Agent must preserve in its
 * footer. Identity, not cardinality alone, binds captured evidence to the
 * structural defects rendered into its immutable packet.
 */
export function settledCriticalFindings(
  coverage: RequirementCoverage,
): readonly SettledCriticalFinding[] {
  if (coverage.kind === "unavailable") return Object.freeze([]);
  const rowFindings = coverage.rows
    .filter(({ verdict }) => claimSeverity(verdict) === "CRITICAL")
    .map((row) => settledFinding(
      `Task ${footerIdentity(row.taskId)} claim ${footerIdentity(row.claim)} — ${claimVerdictMessage(row.verdict)}`,
    ));
  const syntheticFinding = coverage.rows.length === 0 && coverage.unclaimedTrace === "nowhere"
    ? [settledFinding("Current Wave has no Requirement Completion Claims or valid Requirement Contributions")]
    : [];
  const unclaimedRequirements = coverage.unclaimed.map((id) =>
    settledFinding(`${id} has no planned completion owner`));
  const unclaimedScenarios = coverage.unclaimedScenarios.map((id) =>
    settledFinding(`${id} has no planned completion owner`));
  return Object.freeze([
    ...rowFindings,
    ...syntheticFinding,
    ...unclaimedRequirements,
    ...unclaimedScenarios,
  ]);
}

/**
 * The settled floor as it travels to a settlement path.
 *
 * Current floors carry the exact engine-derived CRITICAL lines rendered into
 * the Agent packet. `legacy-settled` is a parsed compatibility state for an
 * epoch written before identities were persisted; it remains count-enforced
 * for its original packet and upgrades on the next byte-identical install.
 *
 * A current floor's `count` is persisted wire data, never independent
 * authority: the brand is minted only by `currentSettledFloor`, which derives
 * it from `criticalFindings.length`, so a count that disagrees with its
 * findings is unrepresentable.
 */
export type SettledFloor =
  | CurrentSettledFloor
  | Readonly<{ kind: "legacy-settled"; count: SettledCriticalCount }>
  | Readonly<{ kind: "unprojected"; reason: string }>;

declare const CURRENT_SETTLED_FLOOR: unique symbol;
export type CurrentSettledFloor = Readonly<{
  kind: "settled";
  count: SettledCriticalCount;
  criticalFindings: readonly SettledCriticalFinding[];
  /**
   * The Spec Index ids the Wave's batch was prepared over: each `CRITICAL:` line
   * the Agent adds must begin with one (ADR-0131). Absent on a floor recorded
   * before typed CRITICAL lines, which checks none.
   */
  requirementIds?: readonly string[];
  readonly [CURRENT_SETTLED_FLOOR]: true;
}>;

/** The only constructor of a current floor: its count is the findings' length. */
function currentSettledFloor(
  criticalFindings: readonly SettledCriticalFinding[],
  requirementIds: readonly string[] | undefined,
): CurrentSettledFloor {
  return Object.freeze({
    kind: "settled",
    count: criticalFindings.length as SettledCriticalCount,
    criticalFindings,
    ...(requirementIds === undefined ? {} : { requirementIds: Object.freeze([...requirementIds]) }),
  }) as CurrentSettledFloor;
}

declare const MANUAL_OVERRIDE_FLOOR: unique symbol;
/** Parser-minted authority from the separately authorized manual helper. */
export type ManualOverrideFloor = Readonly<{
  kind: "manual-override";
  reason: string;
  readonly [MANUAL_OVERRIDE_FLOOR]: true;
}>;
export type SpecCheckFloorAuthority = SettledFloor | ManualOverrideFloor;

/** The only mint for a current settled floor: a coverage projection decides it. */
export function settledFloorOf(coverage: RequirementCoverage): SettledFloor {
  if (coverage.kind === "unavailable") {
    return unprojectedFloor(specIndexUnavailableMessage(coverage.reason));
  }
  return currentSettledFloor(settledCriticalFindings(coverage), coverage.requirementIds);
}

/** A stated absence of projection authority; blank absence reasons are illegal. */
export function unprojectedFloor(reason: string): SettledFloor {
  if (reason.trim() === "") throw new Error("unprojected floor requires a non-empty reason");
  return Object.freeze({ kind: "unprojected", reason });
}

/** Mint authority for the already-approved manual helper path only. */
export function manualOverrideFloor(reason: string): ManualOverrideFloor {
  if (reason.trim() === "") throw new Error("manual override floor requires a non-empty reason");
  return Object.freeze({ kind: "manual-override", reason }) as ManualOverrideFloor;
}

const safeCount = (raw: unknown): SettledCriticalCount | null =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw as SettledCriticalCount
    : null;

const parseSettledCriticalFindings = (raw: unknown): readonly SettledCriticalFinding[] | null => {
  if (!Array.isArray(raw) ||
      !raw.every((finding) => typeof finding === "string" && finding.trim() !== "") ||
      new Set(raw).size !== raw.length) return null;
  return Object.freeze(raw.map((finding) => settledFinding(finding)));
};

const parseRequirementIds = (raw: unknown): readonly string[] | null =>
  Array.isArray(raw) && raw.every((id) => typeof id === "string" && /^(?:FR|AS|OOS)-\d+$/.test(id)) && new Set(raw).size === raw.length
    ? Object.freeze([...raw])
    : null;

const hasExactFields = (record: Record<string, unknown>, fields: readonly string[]): boolean => {
  const actual = Object.keys(record).sort();
  const expected = [...fields].sort();
  return actual.length === expected.length && actual.every((field, index) => field === expected[index]);
};

type SpecIndexObservationParseResult =
  | Readonly<{ ok: true; value: SpecIndexObservation }>
  | Readonly<{ ok: false; error: string }>;

const observationParseError = (error: string): SpecIndexObservationParseResult =>
  Object.freeze({ ok: false, error });

const SPEC_PARSE_ERROR_FIELDS: Readonly<Record<SpecParseError["kind"], readonly string[]>> = Object.freeze({
  "unterminated-fence": Object.freeze(["kind"]),
  "missing-section": Object.freeze(["kind", "section"]),
  "repeated-section": Object.freeze(["kind", "section"]),
  "entry-not-bulleted": Object.freeze(["kind", "section", "line"]),
  "entry-not-canonical": Object.freeze(["kind", "section", "line"]),
  "section-has-no-entries": Object.freeze(["kind", "section"]),
  "duplicate-entry-id": Object.freeze(["kind", "section", "id"]),
  "scenario-not-bulleted": Object.freeze(["kind", "line", "insideBlock"]),
  "acceptance-block-has-no-bullets": Object.freeze(["kind", "headerLine"]),
  "no-acceptance-block": Object.freeze(["kind"]),
  "glossary-row-expected": Object.freeze(["kind", "line"]),
  "glossary-column-count": Object.freeze(["kind", "line"]),
  "glossary-reserved-header-term": Object.freeze(["kind", "line", "term"]),
  "glossary-cell-empty": Object.freeze(["kind", "line"]),
  "glossary-has-no-terms": Object.freeze(["kind"]),
  "duplicate-glossary-term": Object.freeze(["kind", "term"]),
  "id-outside-section": Object.freeze(["kind", "line"]),
});

const REQUIRED_SPEC_SECTIONS = Object.freeze([
  "User Scenarios",
  "Functional Requirements",
  "Out of Scope",
  "Appendix: Glossary",
]);
const ENTRY_SPEC_SECTIONS = Object.freeze([
  "Functional Requirements",
  "Acceptance Scenarios",
  "Out of Scope",
]);
const LINE_SPEC_ERRORS = new Set<SpecParseError["kind"]>([
  "entry-not-bulleted",
  "entry-not-canonical",
  "scenario-not-bulleted",
  "glossary-row-expected",
  "glossary-column-count",
  "glossary-reserved-header-term",
  "glossary-cell-empty",
  "id-outside-section",
]);

function parseStoredSpecParseError(raw: unknown, label: string): Readonly<{ ok: true; value: SpecParseError }> |
Readonly<{ ok: false; error: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Object.freeze({ ok: false, error: `${label} must be an object` });
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.kind !== "string" || !Object.hasOwn(SPEC_PARSE_ERROR_FIELDS, record.kind)) {
    return Object.freeze({ ok: false, error: `${label} is not a canonical Spec Parse Error` });
  }
  const kind = record.kind as SpecParseError["kind"];
  const expected = SPEC_PARSE_ERROR_FIELDS[kind];
  if (expected === undefined || !hasExactFields(record, expected)) {
    return Object.freeze({ ok: false, error: `${label} is not a canonical Spec Parse Error` });
  }
  if (LINE_SPEC_ERRORS.has(kind) &&
      (typeof record.line !== "number" || !Number.isSafeInteger(record.line) || record.line < 1)) {
    return Object.freeze({ ok: false, error: `${label}.line must be a positive safe integer` });
  }
  if (kind === "acceptance-block-has-no-bullets" &&
      (typeof record.headerLine !== "number" || !Number.isSafeInteger(record.headerLine) || record.headerLine < 1)) {
    return Object.freeze({ ok: false, error: `${label}.headerLine must be a positive safe integer` });
  }
  if ((kind === "missing-section" || kind === "repeated-section") &&
      (typeof record.section !== "string" || !REQUIRED_SPEC_SECTIONS.includes(record.section))) {
    return Object.freeze({ ok: false, error: `${label}.section is not a canonical required section` });
  }
  if ((kind === "entry-not-bulleted" || kind === "entry-not-canonical" ||
      kind === "section-has-no-entries" || kind === "duplicate-entry-id") &&
      (typeof record.section !== "string" || !ENTRY_SPEC_SECTIONS.includes(record.section))) {
    return Object.freeze({ ok: false, error: `${label}.section is not a canonical entry section` });
  }
  if (kind === "duplicate-entry-id") {
    const family = record.section === "Functional Requirements" ? "FR"
      : record.section === "Acceptance Scenarios" ? "AS" : "OOS";
    if (typeof record.id !== "string" || !new RegExp(`^${family}-\\d{3}$`, "u").test(record.id)) {
      return Object.freeze({ ok: false, error: `${label}.id is not canonical for ${String(record.section)}` });
    }
  }
  if (kind === "scenario-not-bulleted" && typeof record.insideBlock !== "boolean") {
    return Object.freeze({ ok: false, error: `${label}.insideBlock must be boolean` });
  }
  if ((kind === "glossary-reserved-header-term" || kind === "duplicate-glossary-term") &&
      (typeof record.term !== "string" || record.term.trim() === "")) {
    return Object.freeze({ ok: false, error: `${label}.term must be a non-empty string` });
  }
  return Object.freeze({
    ok: true,
    value: Object.freeze({ ...record }) as SpecParseError,
  });
}

function parseStoredUnavailableReason(raw: unknown): Readonly<{ ok: true; value: SpecIndexUnavailableReason }> |
Readonly<{ ok: false; error: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Object.freeze({ ok: false, error: "spec_index_observation.reason must be an object" });
  }
  const record = raw as Record<string, unknown>;
  if (record.kind === "no-spec-file") {
    return hasExactFields(record, ["kind"])
      ? Object.freeze({ ok: true, value: Object.freeze({ kind: "no-spec-file" }) })
      : Object.freeze({ ok: false, error: "spec_index_observation.reason no-spec-file shape is malformed" });
  }
  if (record.kind === "unreadable") {
    if (!hasExactFields(record, ["kind", "path", "reason"]) || typeof record.path !== "string" ||
        typeof record.reason !== "string" || record.reason.trim() === "") {
      return Object.freeze({ ok: false, error: "spec_index_observation.reason unreadable shape is malformed" });
    }
    return Object.freeze({
      ok: true,
      value: Object.freeze({ kind: "unreadable", path: record.path, reason: record.reason }),
    });
  }
  if (record.kind === "invalid-encoding") {
    if (!hasExactFields(record, ["kind", "path", "contentDigest", "reason"]) ||
        typeof record.path !== "string" || typeof record.reason !== "string" || record.reason.trim() === "") {
      return Object.freeze({ ok: false, error: "spec_index_observation.reason invalid-encoding shape is malformed" });
    }
    const digest = parseArtifactDigest(record.contentDigest);
    return digest.ok
      ? Object.freeze({
          ok: true,
          value: Object.freeze({
            kind: "invalid-encoding",
            path: record.path,
            contentDigest: digest.value,
            reason: record.reason,
          }),
        })
      : Object.freeze({ ok: false, error: `spec_index_observation.reason.contentDigest: ${digest.error.message}` });
  }
  if (record.kind === "unparsed") {
    if (!hasExactFields(record, ["kind", "path", "contentDigest", "errors"]) ||
        typeof record.path !== "string" || !Array.isArray(record.errors) || record.errors.length === 0) {
      return Object.freeze({ ok: false, error: "spec_index_observation.reason unparsed shape is malformed" });
    }
    const digest = parseArtifactDigest(record.contentDigest);
    if (!digest.ok) {
      return Object.freeze({ ok: false, error: `spec_index_observation.reason.contentDigest: ${digest.error.message}` });
    }
    const errors: SpecParseError[] = [];
    for (const [index, error] of record.errors.entries()) {
      const parsed = parseStoredSpecParseError(error, `spec_index_observation.reason.errors[${index}]`);
      if (!parsed.ok) return parsed;
      errors.push(parsed.value);
    }
    const parsedErrors = nonEmpty(errors);
    if (parsedErrors === null) {
      return Object.freeze({ ok: false, error: "spec_index_observation.reason unparsed shape is malformed" });
    }
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        kind: "unparsed",
        path: record.path,
        contentDigest: digest.value,
        errors: parsedErrors,
      }),
    });
  }
  return Object.freeze({ ok: false, error: "spec_index_observation.reason kind is not recognized" });
}

/** Parse the compact durable observation at the StateManager load boundary. */
export function parseSpecIndexObservation(raw: unknown): SpecIndexObservationParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return observationParseError("spec_index_observation must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (record.kind === "indexed") {
    if (!hasExactFields(record, ["kind", "path", "contentDigest"]) || typeof record.path !== "string") {
      return observationParseError("spec_index_observation indexed shape is malformed");
    }
    const digest = parseArtifactDigest(record.contentDigest);
    return digest.ok
      ? Object.freeze({
          ok: true,
          value: Object.freeze({ kind: "indexed", path: record.path, contentDigest: digest.value }),
        })
      : observationParseError(`spec_index_observation.contentDigest: ${digest.error.message}`);
  }
  if (record.kind !== "unavailable" || !hasExactFields(record, ["kind", "reason"])) {
    return observationParseError("spec_index_observation kind or unavailable shape is malformed");
  }
  const reason = parseStoredUnavailableReason(record.reason);
  return reason.ok
    ? Object.freeze({ ok: true, value: Object.freeze({ kind: "unavailable", reason: reason.value }) })
    : reason;
}

/** Compact and defensively freeze the single prepared decompose observation. */
export function specIndexObservationOf(availability: SpecIndexAvailability): SpecIndexObservation {
  return match<SpecIndexAvailability, SpecIndexObservation>(availability)
    .with({ kind: "indexed" }, ({ path, contentDigest }) =>
      Object.freeze({ kind: "indexed", path, contentDigest }))
    .with({ kind: "unavailable", reason: { kind: "no-spec-file" } }, () =>
      Object.freeze({ kind: "unavailable", reason: Object.freeze({ kind: "no-spec-file" }) }))
    .with({ kind: "unavailable", reason: { kind: "unreadable" } }, ({ reason }) =>
      Object.freeze({ kind: "unavailable", reason: Object.freeze({ ...reason }) }))
    .with({ kind: "unavailable", reason: { kind: "invalid-encoding" } }, ({ reason }) =>
      Object.freeze({ kind: "unavailable", reason: Object.freeze({ ...reason }) }))
    .with({ kind: "unavailable", reason: { kind: "unparsed" } }, ({ reason }) =>
      Object.freeze({
        kind: "unavailable",
        reason: Object.freeze({
          ...reason,
          errors: mapNonEmpty(reason.errors, (error) => Object.freeze({ ...error })),
        }),
      }))
    .exhaustive();
}

/** The protected spec_file identity carried by a durable observation. */
export function specIndexObservationPath(observation: SpecIndexObservation): string | null {
  return observation.kind === "indexed"
    ? observation.path
    : specIndexPath(Object.freeze({ kind: "unavailable", reason: observation.reason }));
}

/** Parse persisted current and historical settled-floor authority. */
const FLOOR_VARIANTS: Readonly<Record<SettledFloor["kind"], (record: Record<string, unknown>) => SettledFloor | null>> =
  Object.freeze({
    settled: (record) => {
      const count = safeCount(record.count);
      if (count === null) return null;
      if (record.criticalFindings === undefined) {
        return hasExactFields(record, ["kind", "count"])
          ? Object.freeze({ kind: "legacy-settled" as const, count })
          : null;
      }
      const typed = Object.hasOwn(record, "requirementIds");
      if (!hasExactFields(record, ["kind", "count", "criticalFindings", ...(typed ? ["requirementIds"] : [])])) return null;
      const criticalFindings = parseSettledCriticalFindings(record.criticalFindings);
      const requirementIds = typed ? parseRequirementIds(record.requirementIds) : undefined;
      return criticalFindings !== null && criticalFindings.length === count && requirementIds !== null
        ? currentSettledFloor(criticalFindings, requirementIds)
        : null;
    },
    "legacy-settled": (record) => {
      const count = safeCount(record.count);
      return count !== null && hasExactFields(record, ["kind", "count"])
        ? Object.freeze({ kind: "legacy-settled" as const, count })
        : null;
    },
    unprojected: (record) => hasExactFields(record, ["kind", "reason"]) &&
        typeof record.reason === "string" && record.reason.trim() !== ""
      ? Object.freeze({ kind: "unprojected" as const, reason: record.reason })
      : null,
  });

export function parseSettledFloor(raw: unknown): SettledFloor | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const variant = typeof record.kind === "string" && Object.hasOwn(FLOOR_VARIANTS, record.kind)
    ? FLOOR_VARIANTS[record.kind as SettledFloor["kind"]]
    : undefined;
  return variant === undefined ? null : variant(record);
}

/**
 * The total renderer for every `ClaimVerdict`. Owning the prose in one place is
 * what lets every caller discriminate on `kind` instead of matching text.
 */
export function claimVerdictMessage(verdict: ClaimVerdict): string {
  return match<ClaimVerdict, string>(verdict)
    .with({ kind: "unknown-requirement" }, () =>
      "names no entry in the Spec Index — a Completion Claim that the specification does not define")
    .with({ kind: "excluded-requirement" }, ({ entry }) =>
      `claims completion of the explicitly excluded ${entry.id} — an Out-of-Scope item cannot be completed`)
    .with({ kind: "not-declared" }, ({ entry }) =>
      `claims ${entry.id} but the Task declared no artifacts, so nothing can satisfy it`)
    .with({ kind: "not-implemented" }, ({ entry }) =>
      `claims ${entry.id} but the Task modified no files`)
    .with({ kind: "candidate-pass" }, ({ entry, drift }) => match<DriftFact, string>(drift)
      .with({ kind: "unverifiable" }, ({ populationObservation }) => {
        const base = `${entry.id} is structurally covered; drift is unverifiable because no hash was recorded when the claim was made`;
        if (populationObservation === undefined) return base;
        return populationObservation.kind === "unavailable"
          ? `${base}; population Spec Index was unavailable: ${specIndexUnavailableMessage(populationObservation.reason)}`
          : `${base}; population observed Spec Index ${populationObservation.path} at ` +
              `${populationObservation.contentDigest.slice(0, 12)}, so this claim named no indexed entry at population time`;
      })
      .with({ kind: "unreadable-record" }, ({ stored }) =>
        `${entry.id} is structurally covered but its recorded hash is not a value this engine could have written (stored ${JSON.stringify(stored.slice(0, 32))}) — the TaskGraph's Requirement hashes have been altered`)
      .with({ kind: "stable" }, () => `${entry.id} is structurally covered and its text is unchanged since the claim`)
      .with({ kind: "drifted" }, ({ recorded, current }) =>
        `${entry.id} is structurally covered but its text changed since the claim (recorded ${recorded.slice(0, 12)}, now ${current.slice(0, 12)})`)
      .exhaustive())
    .exhaustive();
}

/**
 * Make one value safe to place in a Markdown table cell.
 *
 * `claim` and `taskId` originate in the agent-authored decompose payload.
 * Task IDs satisfy the `T\d+` grammar, while claim text is otherwise
 * unrestricted. Interpolated raw, one pipe or newline forges extra rows in a table the packet declares
 * engine-settled authority — so the untrusted text is neutralized at the one
 * seam where it becomes table structure.
 */
function cell(value: string): string {
  // Backslashes FIRST, then pipes. Escaping pipes alone turned an input that
  // already contained a backslash-pipe into an escaped BACKSLASH followed by a
  // LIVE delimiter — so a claim could still forge its own columns and push the
  // engine-settled ones out of the row entirely.
  return value.replace(/\\/gu, "\\\\").replace(/\|/gu, "\\|").replace(/[\r\n]+/gu, " ");
}

/** The Requirement's own text, for the rows where one exists. */
function requirementText(verdict: ClaimVerdict): string {
  return verdict.kind === "unknown-requirement" ? "—" : verdict.entry.content;
}

/** The honest-absence rendering: what is NOT carried is as load-bearing as what is. */
function renderUnavailable(reason: SpecIndexUnavailable): readonly string[] {
  return [
    "## Requirement Coverage Projection — UNAVAILABLE",
    "",
    `No structural projection was possible: ${specIndexUnavailableMessage(reason)}`,
    "",
    "Nothing below is settled. Every Requirement Completion Claim must be assessed by reading the",
    "specification and the code, and the Out-of-Scope list and glossary must be read from the",
    "specification directly — this projection carries neither.",
    "An unavailable projection is an absence of evidence, never a pass, and the report must say so.",
  ];
}

function renderRows(rows: readonly CoverageRow[], unclaimedTrace: UnclaimedWaveTrace): readonly string[] {
  if (rows.length === 0) {
    // Three different facts, and only one of them is a defect. Asserting the
    // defect about a legitimate shape forces the Agent to substantiate a
    // finding that is false, with no remedy available to it.
    return [match<UnclaimedWaveTrace, string>(unclaimedTrace)
      .with("contributions", () => "| — | — | engine | NONE | — |" +
        " this Wave's Tasks claim no Requirement completion; they trace through Requirement Contributions, which is a legitimate foundation Wave |")
      .with("decision-records", () => "| — | — | engine | NONE | — |" +
        " this Wave's Tasks record Architecture Decisions for work that already shipped; they trace to the plan's decisions, not to a Requirement |")
      .with("operator-additions", () => "| — | — | engine | NONE | — |" +
        " this Wave's Tasks were added by the operator through audited Wave Plan Edits, or record Architecture Decisions; they trace to the recorded reasons and the plan's decisions, not to a Requirement |")
      .with("nowhere", () => "| — | — | engine | CRITICAL | — |" +
        " this Wave's Tasks make no Requirement Completion Claims and no Contributions, so no work in this Wave traces to a Requirement |")
      .exhaustive()];
  }
  return rows.map((row) => [
    "|", cell(row.taskId),
    "|", cell(row.claim),
    "|", claimDecider(row.verdict),
    "|", claimSeverity(row.verdict),
    "|", cell(requirementText(row.verdict)),
    "|", cell(claimVerdictMessage(row.verdict)), "|",
  ].join(" "));
}

/** One unclaimed roster, rendered so an empty one still states its emptiness. */
function renderUnclaimed(heading: string, family: string, ids: readonly string[]): readonly string[] {
  return [
    `### ${heading} whose completion no Task claims, at any Wave`,
    "",
    ...(ids.length === 0
      ? [`Every ${family} in the Spec Index is claimed by some Task.`]
      : ids.map((id) => `- ${id} — CRITICAL: no Task in the graph claims its completion`)),
    "",
  ];
}

/**
 * Earlier-Wave drift, rendered only when present: an empty roster adds no
 * bytes, so every packet without such drift keeps the identity it had before
 * this section existed.
 */
function renderCompletedDrift(drift: readonly CompletedClaimDrift[]): readonly string[] {
  if (drift.length === 0) return [];
  return [
    "### Requirements completed in earlier Waves whose text changed since they passed",
    "",
    "Advisory, never settled: each Requirement below passed an earlier Wave Gate, but since then its text",
    "changed, it stopped being completable, or the record of what was verified became unreadable. Report",
    "each as a MEDIUM finding. The current Wave did not do this work and is not blocked by it.",
    "",
    ...drift.map(({ taskId, claim, change }) => `- ${cell(taskId)} completed ${cell(claim)} — MEDIUM: ` +
      match<CompletedClaimDrift["change"], string>(change)
        .with({ kind: "rewritten" }, ({ recorded, entry }) =>
          `its text changed since that Wave passed (verified ${recorded.slice(0, 12)}, now ${entry.contentHash.slice(0, 12)})`)
        .with({ kind: "withdrawn" }, () => "it is no longer a completable entry in the Spec Index")
        .with({ kind: "unreadable-record" }, ({ stored }) =>
          `its recorded hash is not a value this engine could have written (stored ${cell(JSON.stringify(stored.slice(0, 32)))}) — the TaskGraph's Requirement hashes have been altered`)
        .exhaustive()),
    "",
  ];
}

/**
 * The Requirement Coverage Projection as the spec-check Agent reads it.
 *
 * Deterministic text: the same projection always renders the same bytes, so the
 * rendering contributes to Context Packet identity like any other frozen input.
 * The `Decided by` column, not the severity, says which rows the Agent still
 * has work to do on.
 */
export function renderRequirementCoverage(coverage: RequirementCoverage): string {
  if (coverage.kind === "unavailable") return renderUnavailable(coverage.reason).join("\n");
  const criticalFindings = settledCriticalFindings(coverage);
  return [
    "## Requirement Coverage Projection",
    "",
    "Engine-derived structural verdicts. A row decided by `engine` is settled — copy it into the",
    "report verbatim; it is not yours to overturn. A row decided by `agent` still needs you to read",
    "the code, **including** rows already carrying a `MEDIUM` or `CRITICAL` severity: severity says",
    "how bad the structural fact is, `Decided by` says whether an assessment is still owed.",
    "",
    "| Task | Claim | Decided by | Severity | Requirement | Detail |",
    "|---|---|---|---|---|---|",
    ...renderRows(coverage.rows, coverage.unclaimedTrace),
    "",
    ...renderUnclaimed("Functional Requirements", "Functional Requirement", coverage.unclaimed),
    ...renderUnclaimed("Acceptance Scenarios", "Acceptance Scenario", coverage.unclaimedScenarios),
    ...renderCompletedDrift(coverage.completedDrift),
    "### Required settled CRITICAL footer lines",
    "",
    "Copy every line below verbatim into the machine-readable footer. These structural findings remain",
    "CRITICAL even when an agent-decided row's implementation assessment passes.",
    "",
    ...(criticalFindings.length === 0
      ? ["No settled CRITICAL footer lines."]
      : criticalFindings.map((finding) => `CRITICAL: ${finding}`)),
    "",
    "### Out of Scope (typed exclusion list)",
    "",
    ...coverage.exclusions.map(({ id, content }) => `- ${id}: ${content}`),
    "",
    "### Glossary (typed terms)",
    "",
    ...coverage.glossary.map(({ term, definition }) => `- ${term}: ${definition}`),
    "",
    `Settled CRITICAL findings: ${criticalFindings.length}. Your report may not fall below this count.`,
  ].join("\n");
}

/**
 * The Spec Index content hash for every claim the Task can be joined to, as the
 * specification stands at the moment the Task→Requirement edge is created, and
 * again when the registered Wave Gate completes (`reanchorVerifiedClaims`).
 *
 * The inverse of the drift comparison above, and the reason `driftOf` can ever
 * answer anything but `unverifiable`. Hashes are taken from the entries
 * themselves, never recomputed: an entry's hash is derived from its own
 * canonical content by the parser's smart constructor, so re-deriving it here
 * would introduce a second canonicalization that could disagree with the first.
 * The brand rides all the way to the persistence edge, where the caller widens
 * it once rather than every reader re-earning it.
 *
 * Unknown identifiers are omitted rather than stamped with a placeholder. A
 * recorded hash asserts "the Requirement said this when the edge was made", and
 * there is nothing to assert about an identifier the specification does not
 * define — the projection reports that separately, as `unknown-requirement`.
 */
export function recordedAnchorHashes(
  index: ParsedSpec,
  completionAnchors: readonly string[],
): Readonly<Record<string, SpecContentHash>> {
  const byId = entryById(index);
  const hashes: Record<string, SpecContentHash> = {};
  for (const claim of completionAnchors) {
    const indexed = byId.get(claim);
    if (indexed !== undefined) hashes[claim] = indexed.entry.contentHash;
  }
  return Object.freeze(hashes);
}

/**
 * Every identifier a Task may claim or contribute to: the completable FR and AS
 * entries. An Out-of-Scope entry is indexed but excluded, so it is absent here.
 */
export function completableRequirementIds(index: ParsedSpec): ReadonlySet<string> {
  return new Set([...entryById(index)]
    .filter(([, indexed]) => indexed.family === "completable")
    .map(([id]) => id));
}

/** One Task→Requirement edge a trace introduces: a Completion Claim or a Contribution. */
export type RequirementTraceEdge = Readonly<{ taskId: string; id: string }>;

/** Why introduced trace edges cannot be admitted: no Spec Index can prove them,
 *  or the Spec Index defines no completable entry for some of them. */
export type UnprovenRequirementTrace =
  | Readonly<{ kind: "spec-index-unavailable"; reason: SpecIndexUnavailableReason }>
  | Readonly<{ kind: "unknown-requirement"; edges: NonEmpty<RequirementTraceEdge> }>;

/**
 * The one admission rule for new Task→Requirement edges, shared by population
 * and trace amendment: every introduced id must be a completable FR or AS entry
 * of the observed Spec Index. Without it an edge the Implementation Brief later
 * refuses could be written into the TaskGraph and surface only at dispatch.
 */
export function unprovenRequirementTrace(
  specIndex: SpecIndexAvailability,
  edges: readonly RequirementTraceEdge[],
): UnprovenRequirementTrace | null {
  if (edges.length === 0) return null;
  if (specIndex.kind === "unavailable") return Object.freeze({ kind: "spec-index-unavailable", reason: specIndex.reason });
  const completable = completableRequirementIds(specIndex.index);
  const [first, ...rest] = edges.filter(({ id }) => !completable.has(id));
  return first === undefined ? null : Object.freeze({ kind: "unknown-requirement", edges: Object.freeze([first, ...rest] as const) });
}

/** The edges as `T1 → FR-009` operator text. */
export const renderRequirementTraceEdges = (edges: readonly RequirementTraceEdge[]): string =>
  edges.map(({ taskId, id }) => `${taskId} → ${id}`).join(", ");

/**
 * The spec file an observation was taken from, whichever way it turned out.
 *
 * Total accessor owned by the type, so a caller proving the observation names
 * the protected `spec_file` does not have to re-derive the path from each
 * variant — and a new variant cannot silently answer `null`.
 */
export function specIndexPath(availability: SpecIndexAvailability): string | null {
  return match<SpecIndexAvailability, string | null>(availability)
    .with({ kind: "indexed" }, ({ path }) => path)
    .with({ kind: "unavailable", reason: { kind: "no-spec-file" } }, () => null)
    .with({ kind: "unavailable", reason: { kind: "unreadable" } }, ({ reason }) => reason.path)
    .with({ kind: "unavailable", reason: { kind: "invalid-encoding" } }, ({ reason }) => reason.path)
    .with({ kind: "unavailable", reason: { kind: "unparsed" } }, ({ reason }) => reason.path)
    .exhaustive();
}

/** The digest of every bytes-backed parse outcome; `null` when no bytes were observed. */
export function specIndexDigest(availability: SpecIndexAvailability): ArtifactDigest | null {
  if (availability.kind === "indexed") return availability.contentDigest;
  return availability.reason.kind === "unparsed" || availability.reason.kind === "invalid-encoding"
    ? availability.reason.contentDigest
    : null;
}
