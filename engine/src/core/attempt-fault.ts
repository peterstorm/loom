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
 * The receipt records a fault as a failure kind: `agent-fault:<kind>: <detail>`
 * (the detail is what the retry appendix shows the agent) or
 * `environment-fault:<kind>` (what the cap counts and the escalation names).
 * Receipts minted before ADR-0130 carry neither.
 *
 * A pure leaf: it imports nothing from the settlement modules that read it.
 */

/** Who caused a fault. */
export type FaultParty = "agent" | "environment";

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
  "byte-observation-unavailable": {
    party: "environment",
    fix: "the attempt's bytes could not be compared with its baselines; check Git and the worktree",
  },
  "contract-observation-unavailable": {
    party: "environment",
    fix: "the Acceptance Contracts could not be read; check the frozen contract files",
  },
  "delivery-superseded": {
    party: "environment",
    fix: "a duplicate or late result was delivered; nothing to fix",
  },
  "distill-restore-failed": {
    party: "environment",
    fix: "the distill snapshot could not be written back; restore the scope from refs/loom/distill/<authority digest>",
  },
  "evidence-ledger-unreadable": {
    party: "environment",
    fix: "the attempt's evidence ledger could not be read; check the session ledger and its permissions",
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
type KindOf<Party extends FaultParty> = {
  [Kind in AttemptFaultKind]: Table[Kind]["party"] extends Party ? Kind : never;
}[AttemptFaultKind];

export type AgentFaultKind = KindOf<"agent">;
export type EnvironmentFaultKind = KindOf<"environment">;

export type AgentFault = Readonly<{ party: "agent"; kind: AgentFaultKind; detail: string }>;
export type EnvironmentFault = Readonly<{ party: "environment"; kind: EnvironmentFaultKind; detail: string }>;

/** One fault with its party, which the kind fixes. */
export type AttemptFault = AgentFault | EnvironmentFault;

/** The longest detail a fault carries; a receipt failure kind is bounded by 4,096 characters. */
export const MAX_FAULT_DETAIL_LENGTH = 1_000;

const DEFAULT_DETAIL = "no detail was recorded";

/** A detail as one bounded, non-blank line: a line break inside it never opens a new prompt line. */
const boundedDetail = (detail: string): string => {
  const line = detail.replace(/[\r\n]+/gu, " ").trim();
  return (line === "" ? DEFAULT_DETAIL : line).slice(0, MAX_FAULT_DETAIL_LENGTH);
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

export const agentFault = (kind: AgentFaultKind, detail: string): AgentFault =>
  Object.freeze({ party: "agent", kind, detail: boundedDetail(detail) });

export const environmentFault = (kind: EnvironmentFaultKind, detail: string): EnvironmentFault =>
  Object.freeze({ party: "environment", kind, detail: boundedDetail(detail) });

const isAttemptFaultKind = (text: string): text is AttemptFaultKind => Object.hasOwn(ATTEMPT_FAULT_TABLE, text);
const isAgentFaultKind = (text: string): text is AgentFaultKind => (AGENT_FAULT_KINDS as readonly string[]).includes(text);
const isEnvironmentFaultKind = (text: string): text is EnvironmentFaultKind =>
  (ENVIRONMENT_FAULT_KINDS as readonly string[]).includes(text);

/** The fault a kind names, with the party the table gives it. */
export function attemptFault(kind: AttemptFaultKind, detail: string): AttemptFault {
  return isEnvironmentFaultKind(kind) ? environmentFault(kind, detail) : agentFault(kind, detail);
}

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
  if (typeof detail !== "string" || detail.trim() === "" || detail.length > MAX_FAULT_DETAIL_LENGTH || /[\r\n]/u.test(detail)) {
    return { ok: false, errors: [`${path}.detail must be one non-blank line of at most ${MAX_FAULT_DETAIL_LENGTH} characters`] };
  }
  return { ok: true, value: attemptFault(kind, detail) };
}

const AGENT_FAULT_PREFIX = "agent-fault:";
const ENVIRONMENT_FAULT_PREFIX = "environment-fault:";

/** The receipt failure kind of an agent fault: its kind and the detail the retry shows. */
export const agentFaultFailureKind = (fault: AgentFault): string => `${AGENT_FAULT_PREFIX}${fault.kind}: ${fault.detail}`;

/** The receipt failure kind of an environment fault: its kind alone. */
export const environmentFaultFailureKind = (kind: EnvironmentFaultKind): string => `${ENVIRONMENT_FAULT_PREFIX}${kind}`;

/** The environment faults a receipt's failure kinds record, in order; none for a receipt minted before ADR-0130. */
export function recordedEnvironmentFaults(failureKinds: readonly string[]): readonly EnvironmentFaultKind[] {
  return Object.freeze(failureKinds.flatMap((failureKind) => {
    if (!failureKind.startsWith(ENVIRONMENT_FAULT_PREFIX)) return [];
    const kind = failureKind.slice(ENVIRONMENT_FAULT_PREFIX.length);
    return isEnvironmentFaultKind(kind) ? [kind] : [];
  }));
}

/** The agent faults a receipt's failure kinds record, in order. */
export function recordedAgentFaults(failureKinds: readonly string[]): readonly AgentFault[] {
  return Object.freeze(failureKinds.flatMap((failureKind) => {
    if (!failureKind.startsWith(AGENT_FAULT_PREFIX)) return [];
    const body = failureKind.slice(AGENT_FAULT_PREFIX.length);
    const separator = body.indexOf(": ");
    const kind = separator < 0 ? body : body.slice(0, separator);
    return isAgentFaultKind(kind) ? [agentFault(kind, separator < 0 ? "" : body.slice(separator + 2))] : [];
  }));
}

/** What the retry appendix tells the agent about an agent fault kind. */
export const agentFaultGuidance = (kind: AgentFaultKind): string => ATTEMPT_FAULT_TABLE[kind].guidance;

/** What the operator fixes before remediating an environment fault kind. */
export const environmentFaultFix = (kind: EnvironmentFaultKind): string => ATTEMPT_FAULT_TABLE[kind].fix;

/**
 * The fix for each distinct environment fault a receipt's failure kinds
 * record, as `kind: fix` clauses; empty when they record none (an escalation
 * an environment fault did not cause, or a receipt minted before ADR-0130).
 */
export function describeEnvironmentFixes(failureKinds: readonly string[]): string {
  return [...new Set(recordedEnvironmentFaults(failureKinds))]
    .map((kind) => `${kind}: ${environmentFaultFix(kind)}`)
    .join("; ");
}
