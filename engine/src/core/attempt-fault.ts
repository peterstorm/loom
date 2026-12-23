/**
 * Attempt Fault (loom#332 C3, ADR-0130): why an implementation attempt could
 * not be settled on observed evidence, and who caused it.
 *
 * Every fault kind is declared exactly once, in `ATTEMPT_FAULT_TABLE`, with the
 * party that caused it. The party is part of the kind's type: there is no
 * default arm, so a new kind cannot be added without saying whose fault it is.
 *
 * - An **agent** fault is the attempt's own doing: its tool calls, the paths it
 *   wrote through, its payload. It is a semantic failure: it consumes the
 *   attempt, and the retry names the defect.
 * - An **environment** fault is something the agent cannot affect: Git, the
 *   filesystem, the harness, a ledger, a lock. It settles
 *   `infrastructure-blocked`, consumes no attempt, and counts toward the
 *   Environment Block Cap (`environment-block-cap.ts`).
 *
 * Every kind in the table can reach a receipt. A duplicate or late delivery is
 * not a fault: the Oracle ignores it before anything is observed
 * (`supersededDelivery` in `implementation-completion.ts`), so it has no kind.
 *
 * A fault is minted only by `agentFault`, `environmentFault` or
 * `parseAttemptFault`: the brand carries what they hold, a detail that is one
 * non-blank line of at most `MAX_FAULT_DETAIL_LENGTH` characters.
 *
 * The receipt records a fault as a failure kind: `agent-fault:<kind>: <detail>`
 * (the detail is what the retry appendix shows the agent) or
 * `environment-fault:<kind>` (what the cap counts and the escalation names).
 * `receiptFaultOf` is the one reader of those entries: the Environment Block
 * Cap, the retry appendix, Distill snapshot retention, the retro facts and
 * the remedy all read the typed `ReceiptFault` it returns, never the strings.
 * Receipts minted before ADR-0130 carry no entry and record no fault.
 *
 * A pure leaf: it imports nothing from the settlement modules that read it.
 */

import { match } from "ts-pattern";
import type { ImplementationSettlementKind } from "./settlement-kind";

type AgentEntry = Readonly<{ party: "agent"; guidance: string }>;
type EnvironmentEntry = Readonly<{ party: "environment"; fix: string }>;

/**
 * Every Attempt Fault kind and its party: the single source of the
 * classification. An agent kind carries the guidance its retry appendix
 * gives; an environment kind names what the operator fixes before remediating.
 */
export const ATTEMPT_FAULT_TABLE = Object.freeze({
  "malformed-tool-call": {
    party: "agent",
    guidance: "every tool call must carry an id, a name and an object of arguments; a Bash call's command is a string",
  },
  "unsafe-write-path": {
    party: "agent",
    guidance: "write only through well-formed paths inside the repository: no `..`, absolute path or symlink that " +
      "leads outside it, and no path a symlink loop or an over-long name makes unresolvable",
  },
  "agent-process-failed": {
    party: "environment",
    fix: "the agent's process ended before its evidence was complete; check the harness, model access and its logs",
  },
  "attempt-installation-failed": {
    party: "environment",
    fix: "the Task passed, but its files could not be installed into the main tree; its detail names why. For a conflicting file, either make the main tree's version what it was when the attempt started, or make it the attempt's; to discard the attempt, remove the worktree the detail names. Then dispatch the Task again",
  },
  "byte-observation-unavailable": {
    party: "environment",
    fix: "the attempt's bytes could not be compared with its baselines; check Git and the worktree",
  },
  "contract-observation-unavailable": {
    party: "environment",
    fix: "the Acceptance Contracts could not be read; check the frozen contract files",
  },
  "deletion-observation-unavailable": {
    party: "environment",
    fix: "whether the Task's Declared Deletions are gone could not be observed (permission or I/O error); check the filesystem",
  },
  "distill-restore-failed": {
    party: "environment",
    fix: "the distill snapshot could not be written back; restore the scope from refs/loom/distill/<authority digest>",
  },
  "evidence-ledger-unreadable": {
    party: "environment",
    fix: "the attempt's evidence ledger could not be read; check the session ledger and its permissions",
  },
  "lint-observation-unavailable": {
    party: "environment",
    fix: "the linter could not judge a file the attempt changed; its detail names why: fix the rule or configuration, make the file readable, or, for a rule that timed out, settle again on a less loaded machine",
  },
  "new-test-observation-unavailable": {
    party: "environment",
    fix: "the new-test diff could not be observed; check Git",
  },
  "project-boundary-unavailable": {
    party: "environment",
    fix: "the TaskGraph's project boundary could not be resolved; check the repository root",
  },
  "red-then-green-classification-unfrozen": {
    party: "environment",
    fix: "the TaskGraph owes red-then-green but froze no test-file classification; re-populate the TaskGraph",
  },
  "reservation-reclaimed": {
    party: "environment",
    fix: "the agent serving the reservation was proven gone; check why the agent stopped",
  },
  "result-malformed": {
    party: "environment",
    fix: "the harness returned a malformed result envelope; check the harness",
  },
  "result-missing": {
    party: "environment",
    fix: "the harness returned no result for the reserved slot; check the harness",
  },
  "result-processing-crashed": {
    party: "environment",
    fix: "the engine crashed while processing the result; read the diagnostic and fix the engine or its inputs",
  },
  "result-unmatched": {
    party: "environment",
    fix: "the result names another agent or Task than its reservation; check the dispatch",
  },
  "sibling-ownership-unavailable": {
    party: "environment",
    fix: "the Wave's sibling file lists could not be canonicalized; repair the TaskGraph",
  },
  "spawn-refused": {
    party: "environment",
    fix: "the dispatch guard refused the agent before launch; fix the refusal it names",
  },
  "transcript-malformed": {
    party: "environment",
    fix: "the harness transcript is malformed or truncated; check the harness and the transcript file",
  },
  "transcript-unavailable": {
    party: "environment",
    fix: "the harness transcript could not be located or read; check the transcript path and its permissions",
  },
  "write-path-unprobeable": {
    party: "environment",
    fix: "a written path's directories could not be inspected (permission or I/O error); check the filesystem",
  },
} as const satisfies Readonly<Record<string, AgentEntry | EnvironmentEntry>>);

type Table = typeof ATTEMPT_FAULT_TABLE;

/** Every Attempt Fault kind. */
export type AttemptFaultKind = keyof Table;

/** The kinds the table attributes to `party`. */
type KindOf<Party extends "agent" | "environment"> = {
  [Kind in AttemptFaultKind]: Table[Kind]["party"] extends Party ? Kind : never;
}[AttemptFaultKind];

export type AgentFaultKind = KindOf<"agent">;
export type EnvironmentFaultKind = KindOf<"environment">;

declare const MINTED_FAULT: unique symbol;

/** The brand of a fault one of this module's constructors minted: its detail is bounded and non-blank. */
type MintedFault = Readonly<{ [MINTED_FAULT]: true }>;

export type AgentFault = Readonly<{ party: "agent"; kind: AgentFaultKind; detail: string }> & MintedFault;
export type EnvironmentFault = Readonly<{ party: "environment"; kind: EnvironmentFaultKind; detail: string }> & MintedFault;

/** One fault with its party, which the kind fixes. */
export type AttemptFault = AgentFault | EnvironmentFault;

/** The longest detail a fault carries; a receipt failure kind is bounded by 4,096 characters. */
export const MAX_FAULT_DETAIL_LENGTH = 1_000;

const DEFAULT_DETAIL = "no detail was recorded";

/**
 * A detail as one bounded, non-blank line, with no surrounding whitespace: a
 * line break inside it never opens a new prompt line. Idempotent, so a detail
 * read back from a receipt is canonical exactly when it is its own bound.
 */
const boundedDetail = (detail: string): string => {
  const line = detail.replace(/[\r\n]+/gu, " ").trim();
  return (line === "" ? DEFAULT_DETAIL : line).slice(0, MAX_FAULT_DETAIL_LENGTH).trimEnd();
};

const ALL_KINDS = Object.freeze(Object.keys(ATTEMPT_FAULT_TABLE)) as readonly AttemptFaultKind[];

/** Every agent fault kind, in table order. */
export const AGENT_FAULT_KINDS: readonly AgentFaultKind[] = Object.freeze(
  ALL_KINDS.filter((kind): kind is AgentFaultKind => ATTEMPT_FAULT_TABLE[kind].party === "agent"),
);

/** Every environment fault kind, in table order. */
export const ENVIRONMENT_FAULT_KINDS: readonly EnvironmentFaultKind[] = Object.freeze(
  ALL_KINDS.filter((kind): kind is EnvironmentFaultKind => ATTEMPT_FAULT_TABLE[kind].party === "environment"),
);

/** An agent fault of `kind`; the detail is bounded to one non-blank line. One of the three minting points. */
export const agentFault = (kind: AgentFaultKind, detail: string): AgentFault =>
  Object.freeze({ party: "agent", kind, detail: boundedDetail(detail) }) as AgentFault;

/** An environment fault of `kind`; the detail is bounded to one non-blank line. One of the three minting points. */
export const environmentFault = (kind: EnvironmentFaultKind, detail: string): EnvironmentFault =>
  Object.freeze({ party: "environment", kind, detail: boundedDetail(detail) }) as EnvironmentFault;

const isAttemptFaultKind = (text: string): text is AttemptFaultKind => Object.hasOwn(ATTEMPT_FAULT_TABLE, text);
const isAgentFaultKind = (text: string): text is AgentFaultKind => (AGENT_FAULT_KINDS as readonly string[]).includes(text);
const isEnvironmentFaultKind = (text: string): text is EnvironmentFaultKind =>
  (ENVIRONMENT_FAULT_KINDS as readonly string[]).includes(text);

export type AttemptFaultParse =
  | Readonly<{ ok: true; value: AttemptFault }>
  | Readonly<{ ok: false; errors: readonly [string, ...string[]] }>;

/** Parse an exact `{party, kind, detail}` record whose party is the one the table gives its kind. */
export function parseAttemptFault(raw: unknown, path: string): AttemptFaultParse {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: [`${path} must be a plain object`] };
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const surplus = Object.keys(record).filter((key) => key !== "party" && key !== "kind" && key !== "detail");
  if (surplus.length > 0) return { ok: false, errors: [`${path} carries unknown field(s): ${surplus.sort().join(", ")}`] };
  const { party, kind, detail } = record;
  if (typeof kind !== "string" || !isAttemptFaultKind(kind)) {
    return { ok: false, errors: [`${path}.kind must name an Attempt Fault kind`] };
  }
  if (party !== ATTEMPT_FAULT_TABLE[kind].party) {
    return { ok: false, errors: [`${path}.party must be ${ATTEMPT_FAULT_TABLE[kind].party} for ${kind}`] };
  }
  if (typeof detail !== "string" || detail !== boundedDetail(detail)) {
    return {
      ok: false,
      errors: [`${path}.detail must be one non-blank line of at most ${MAX_FAULT_DETAIL_LENGTH} characters, without surrounding whitespace`],
    };
  }
  return { ok: true, value: isEnvironmentFaultKind(kind) ? environmentFault(kind, detail) : agentFault(kind, detail) };
}

const AGENT_FAULT_PREFIX = "agent-fault:";
const ENVIRONMENT_FAULT_PREFIX = "environment-fault:";
const DETAIL_SEPARATOR = ": ";

/** The receipt failure kind of an agent fault: its kind and the detail the retry shows. */
export const agentFaultFailureKind = (fault: AgentFault): string =>
  `${AGENT_FAULT_PREFIX}${fault.kind}${DETAIL_SEPARATOR}${fault.detail}`;

/** The receipt failure kind of an environment fault: its kind alone (the detail stays in the settlement's description). */
export const environmentFaultFailureKind = (fault: EnvironmentFault): string => `${ENVIRONMENT_FAULT_PREFIX}${fault.kind}`;

/**
 * One fault entry a receipt records, as this engine reads it. An entry that
 * names a kind this engine does not know, is malformed, or carries the other
 * party's prefix (only another engine version, or a deliberate edit that
 * recomputed the receipt id, writes one) is kept verbatim as `unrecognized`:
 * it is never dropped, and every consumer says what it does with one.
 */
export type RecordedFault<Fault> =
  | Readonly<{ kind: "recognized"; fault: Fault }>
  | Readonly<{ kind: "unrecognized"; entry: string }>;

type NonEmptyFaults<Fault> = readonly [RecordedFault<Fault>, ...RecordedFault<Fault>[]];

/**
 * The fault one settlement receipt records, read from its failure kinds once
 * (ADR-0130). The transition decides the party, the entries name the faults:
 *
 * - `retry-required` and `escalation-required` record the agent fault that
 *   consumed the attempt, or none when the Proof judged it;
 * - `infrastructure-blocked` records the environment faults that blocked it,
 *   or none when it was minted before ADR-0130;
 * - `implemented` records none, and so does `escalation-remediated`: a
 *   remediation restates its escalation's failure kinds, it causes no fault.
 */
export type ReceiptFault =
  | Readonly<{ party: "none" }>
  | Readonly<{ party: "agent"; faults: NonEmptyFaults<AgentFault> }>
  | Readonly<{ party: "environment"; faults: NonEmptyFaults<EnvironmentFaultKind> }>;

/** What `receiptFaultOf` reads of a receipt. */
export type FaultRecordingReceipt = Readonly<{ transition: ImplementationSettlementKind; failureKinds: readonly string[] }>;

const NO_FAULT: ReceiptFault = Object.freeze({ party: "none" });

const isFaultEntry = (failureKind: string): boolean =>
  failureKind.startsWith(AGENT_FAULT_PREFIX) || failureKind.startsWith(ENVIRONMENT_FAULT_PREFIX);

const unrecognized = <Fault>(entry: string): RecordedFault<Fault> => Object.freeze({ kind: "unrecognized", entry });

/** An agent entry: `agent-fault:<agent kind>: <canonical detail>`. */
function readAgentEntry(entry: string): RecordedFault<AgentFault> {
  if (!entry.startsWith(AGENT_FAULT_PREFIX)) return unrecognized(entry);
  const body = entry.slice(AGENT_FAULT_PREFIX.length);
  const separator = body.indexOf(DETAIL_SEPARATOR);
  if (separator < 0) return unrecognized(entry);
  const kind = body.slice(0, separator);
  const detail = body.slice(separator + DETAIL_SEPARATOR.length);
  return isAgentFaultKind(kind) && detail === boundedDetail(detail)
    ? Object.freeze({ kind: "recognized", fault: agentFault(kind, detail) })
    : unrecognized(entry);
}

/** An environment entry: `environment-fault:<environment kind>`. */
function readEnvironmentEntry(entry: string): RecordedFault<EnvironmentFaultKind> {
  const kind = entry.startsWith(ENVIRONMENT_FAULT_PREFIX) ? entry.slice(ENVIRONMENT_FAULT_PREFIX.length) : null;
  return kind !== null && isEnvironmentFaultKind(kind)
    ? Object.freeze({ kind: "recognized", fault: kind })
    : unrecognized(entry);
}

function nonEmpty<T>(values: readonly T[]): readonly [T, ...T[]] | null {
  const [head, ...tail] = values;
  return head === undefined ? null : Object.freeze([head, ...tail]);
}

/** The one reader of a receipt's fault entries (`ReceiptFault`). Total: every receipt projects, legacy ones to `none`. */
export function receiptFaultOf(receipt: FaultRecordingReceipt): ReceiptFault {
  const entries = receipt.failureKinds.filter(isFaultEntry);
  return match(receipt.transition)
    .with("implemented", "escalation-remediated", () => NO_FAULT)
    .with("retry-required", "escalation-required", (): ReceiptFault => {
      const faults = nonEmpty(entries.map(readAgentEntry));
      return faults === null ? NO_FAULT : Object.freeze({ party: "agent", faults });
    })
    .with("infrastructure-blocked", (): ReceiptFault => {
      const faults = nonEmpty(entries.map(readEnvironmentEntry));
      return faults === null ? NO_FAULT : Object.freeze({ party: "environment", faults });
    })
    .exhaustive();
}

/** What the retry appendix tells the agent about an agent fault kind. */
export const agentFaultGuidance = (kind: AgentFaultKind): string => ATTEMPT_FAULT_TABLE[kind].guidance;

/** What the operator fixes before remediating an environment fault kind. */
export const environmentFaultFix = (kind: EnvironmentFaultKind): string => ATTEMPT_FAULT_TABLE[kind].fix;

/** What the operator is told about an environment entry this engine does not recognize. */
export const UNRECOGNIZED_ENVIRONMENT_FAULT_FIX =
  "not an environment fault kind this engine knows (another engine version wrote it); read the receipt and fix what it names";

/** What the retry appendix tells the agent about an agent entry this engine does not recognize. */
export const UNRECOGNIZED_AGENT_FAULT_GUIDANCE =
  "not an agent fault kind this engine knows (another engine version wrote it); do not repeat what it names";

/**
 * The fix for each distinct environment fault a receipt records, as
 * `kind: fix` clauses (an unrecognized entry is named verbatim with
 * `UNRECOGNIZED_ENVIRONMENT_FAULT_FIX`); empty when it records none: an
 * escalation an environment fault did not cause, or a receipt minted before
 * ADR-0130.
 */
export function describeEnvironmentFixes(fault: ReceiptFault): string {
  if (fault.party !== "environment") return "";
  const clauses = fault.faults.map((recorded) => recorded.kind === "recognized"
    ? `${recorded.fault}: ${environmentFaultFix(recorded.fault)}`
    : `${recorded.entry}: ${UNRECOGNIZED_ENVIRONMENT_FAULT_FIX}`);
  return [...new Set(clauses)].join("; ");
}
