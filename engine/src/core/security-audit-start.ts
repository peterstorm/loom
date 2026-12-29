/**
 * Starting a security-audit run: the `start` payload, parsed, and everything a
 * run derives from it — identity, scope and lens selection — in one pure step.
 *
 * Its own volume because it JOINS four others: the contract (run metadata and
 * the wire kit), the lens selector (`StackSignals`, the selection), the
 * coverage volume (the seeded ledger) and the run report (its status). The selector and the coverage
 * volume both import the contract, so the contract cannot import either back —
 * not even a type — without closing a cycle the source-domain graph forbids.
 * Nothing imports this module except the shell.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { z } from "zod/v4";
import { compareStrings } from "./ordering";
import { failure, success, type DomainResult } from "./orchestration-contract/identity";
import {
  SECURITY_PROFILE_LENSES,
  commitIdSchema,
  expecting,
  isWireRecord,
  parseWire,
  type CommitId,
  type SecurityProfile,
  type SecurityRunMetadata,
  type WireViolation,
} from "./security-audit-contract";
import { parseCoverageSeeds, type CoverageLedger } from "./security-coverage";
import { reportedStatusOf, runStateOf, type UnattributedDeferrals } from "./security-run-report";
import {
  STACK_SIGNAL_NAMES,
  STACK_SIGNAL_SHAPES,
  selectSecurityLenses,
  type LensSelection,
} from "./security-lens-select";

// --- The `start` payload ---

/** What a run's scope is over, before its paths are derived from the seeds: a
 *  `tree` names no refs, a `diff` names both commits — the metadata's own
 *  scope union without its paths. */
export type SecurityStartScope =
  | Readonly<{ kind: "tree"; baseRef: null; headRef: null }>
  | Readonly<{ kind: "diff"; baseRef: CommitId; headRef: CommitId }>;

const TREE_SCOPE: SecurityStartScope = Object.freeze({ kind: "tree", baseRef: null, headRef: null });

const scopeRef = z.string(expecting("expected a string or null")).nullable().optional();
const SCOPE_REFS = ["baseRef", "headRef"] as const;

/**
 * The scope, with its refs paired to its kind: a `diff` names BOTH refs, each a
 * commit object id, and a `tree` names neither. A diff with a missing ref
 * identifies no diff (the report would print `?..?`), and refs on a tree would
 * be kept in the metadata with nothing reading them. The shape is read first,
 * whatever the kind, so an unknown key or a mistyped ref is named even beside
 * an unknown kind; the pairing is the one pass that follows.
 */
const startScopeSchema = z
  .strictObject(
    { kind: z.enum(["tree", "diff"], expecting("expected tree or diff")), baseRef: scopeRef, headRef: scopeRef },
    { error: (issue) => (issue.code === "invalid_type" ? "expected an object with kind tree or diff" : undefined) },
  )
  .transform((scope, ctx): SecurityStartScope => {
    const refuse = (ref: (typeof SCOPE_REFS)[number], message: string) => ctx.addIssue({ code: "custom", path: [ref], message });
    if (scope.kind === "tree") {
      for (const ref of SCOPE_REFS) if (scope[ref] != null) refuse(ref, "a tree scope names no refs");
      return TREE_SCOPE;
    }
    const commitOf = (ref: (typeof SCOPE_REFS)[number]): CommitId | null => {
      const value = scope[ref];
      if (value == null) {
        refuse(ref, "a diff scope names both refs");
        return null;
      }
      const commit = commitIdSchema.safeParse(value);
      if (!commit.success) refuse(ref, "expected a 40- or 64-hex commit id");
      return commit.success ? commit.data : null;
    };
    const baseRef = commitOf("baseRef");
    const headRef = commitOf("headRef");
    return baseRef === null || headRef === null ? z.NEVER : { kind: "diff", baseRef, headRef };
  });

/** `expecting`, for a signal: an absent one is told what to write, because "not
 *  there" and "nobody looked" are different facts. */
const signalExpecting = (message: string, answer: string) => ({
  error: (issue: Readonly<{ input?: unknown }>): string => (issue.input === undefined ? `required — write ${answer}` : message),
});
const listSignal = z
  .array(z.string(expecting("expected a string")), signalExpecting("expected an array of strings", "the names the repository has, or [] when it has none"))
  .readonly();
const flagSignal = z.boolean(signalExpecting("expected a boolean", "true or false"));

/** The schema each stack-signal wire shape is parsed by. */
const SIGNAL_SCHEMA = { boolean: flagSignal, "string-list": listSignal } as const;

/** Each signal's schema, read off the lens selector's one signal table. */
type SignalSchemas = { readonly [Signal in keyof typeof STACK_SIGNAL_SHAPES]: (typeof SIGNAL_SCHEMA)[(typeof STACK_SIGNAL_SHAPES)[Signal]] };

// The entries are built from the typed table key by key; `fromEntries` only
// forgets the per-key pairing the mapped type restates.
const SIGNAL_SCHEMAS = Object.fromEntries(
  STACK_SIGNAL_NAMES.map((name) => [name, SIGNAL_SCHEMA[STACK_SIGNAL_SHAPES[name]]]),
) as SignalSchemas;

/** Stack signals: an object holding EXACTLY the known signals, each with its own
 *  type (ADR-0203). A missing, misspelled or mistyped signal is a violation,
 *  because reading it as absent changes which lenses the run selects while the
 *  payload still parses. An absent object is read as an empty one, so it names
 *  every signal it owes. The fields are derived from the selector's
 *  `STACK_SIGNAL_SHAPES` table, so a signal the selector adds is parsed here
 *  with no second list to keep in step. */
const stackSignalsSchema = z.preprocess(
  (raw) => (raw === undefined ? {} : raw),
  z.strictObject(
    SIGNAL_SCHEMAS,
    { error: (issue) => (issue.code === "invalid_type" ? "expected an object of stack signals" : undefined) },
  ).readonly(),
);

/**
 * The `start` payload. Strict, and every violation at once: a `units` array is
 * required, unknown keys are refused at every level, `scope.kind` is `tree` or
 * `diff` with exactly the refs that kind names, and each stack signal has its
 * own type and must be there. An absent scope is a tree scope.
 *
 * Strict because every field here CHANGES the run: an unknown `scope.kind`
 * coerced to `tree`, or a mistyped signal spread into the selector, would start
 * a run over a different scope or with different lenses than the caller asked
 * for, and nothing downstream could tell. The seed units are the coverage
 * volume's to parse (`parseStartInput`).
 */
const securityAuditStartSchema = z
  .strictObject(
    {
      units: z.array(z.unknown(), { error: () => "start input requires a `units` array" }).readonly(),
      scope: startScopeSchema.default(TREE_SCOPE),
      signals: stackSignalsSchema,
    },
    { error: (issue) => (issue.code === "invalid_type" ? "start input must be an object" : undefined) },
  )
  .readonly();

export type SecurityAuditStart = z.output<typeof securityAuditStartSchema>;

export type SecurityAuditStartError = Readonly<{
  kind: "invalid-security-audit-start";
  violations: readonly WireViolation[];
}>;

/** Parse the `start` payload, or every violation it carries. */
export function parseSecurityAuditStart(raw: unknown): DomainResult<SecurityAuditStart, SecurityAuditStartError> {
  const parsed = parseWire(securityAuditStartSchema, raw, "");
  return parsed.ok ? parsed : failure({ kind: "invalid-security-audit-start" as const, violations: parsed.error });
}

/** What `start` reads: the payload, and the ledger its units seed. The units are
 *  parsed even when the rest is refused, so one refusal lists both. */
export type StartInput = Readonly<{ payload: SecurityAuditStart; ledger: CoverageLedger }>;

export function parseStartInput(raw: unknown): DomainResult<StartInput, SecurityAuditStartError> {
  const payload = parseSecurityAuditStart(raw);
  // Without a `units` array there is nothing to seed, and the payload's own
  // refusal says so.
  const ledger = isWireRecord(raw) && Array.isArray(raw.units) ? parseCoverageSeeds(raw.units) : null;
  if (payload.ok && ledger?.ok) return success({ payload: payload.value, ledger: ledger.value });
  return failure({
    kind: "invalid-security-audit-start",
    violations: [
      ...(payload.ok ? [] : payload.error.violations),
      ...(ledger === null || ledger.ok ? [] : ledger.error.violations),
    ],
  });
}

// --- What a start derives ---

export type RunStartFacts = Readonly<{
  /** The run directory's own name: the default run id is minted from it. */
  directoryName: string;
  repo: string;
  /** The caller's `--run-id`, or null for the default. */
  runId: string | null;
  profile: SecurityProfile;
  budget: number | null;
  sourceRef: SecurityRunMetadata["sourceRef"];
}>;

/**
 * Everything `start` derives — run identity, scope, lens selection — in one
 * pure step, so the shell's job is only: read the payload, write files. The
 * scope's paths are the seeds' starting paths, the lens cap is the profile's,
 * and the run's status comes from `runStateOf` — the same derivation `publish`
 * and `status` read. No critic has judged a run that is only starting, so it is
 * in progress whatever its seeds are (ADR-0218). A seed whose every unit is
 * settled or deferred, with a deferral that names no cause, has no status to
 * record and is refused.
 */
export function startMetadata(
  facts: RunStartFacts,
  payload: SecurityAuditStart,
  ledger: CoverageLedger,
): DomainResult<Readonly<{ metadata: SecurityRunMetadata; selection: LensSelection }>, UnattributedDeferrals> {
  const state = runStateOf(ledger, { kind: "never-merged" });
  if (state.kind === "unattributed-deferrals") return failure(state);
  const scopePaths = [...new Set(ledger.flatMap((unit) => unit.starting_paths))].sort(compareStrings);
  const selection = selectSecurityLenses(payload.signals, { maxLenses: SECURITY_PROFILE_LENSES[facts.profile] });
  return success({
    selection,
    metadata: {
      schemaVersion: 1,
      runId: facts.runId ?? `${facts.directoryName}-${facts.sourceRef.commit.slice(0, 12)}`,
      repo: facts.repo,
      target: facts.repo,
      profile: facts.profile,
      scope: { paths: scopePaths, ...payload.scope },
      scopePaths,
      sourceRef: facts.sourceRef,
      budget: facts.budget,
      executionPolicy: "sandboxed-source-and-local-only",
      selectedCompanions: selection.included.map((entry) => entry.lens),
      priorRuns: [],
      ...reportedStatusOf(state),
      published: false,
    },
  });
}
