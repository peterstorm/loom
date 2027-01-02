/**
 * Known handler routes — the single routing table cli.ts validates against
 * before dynamic import. Extracted from cli.ts so it can be imported by
 * tests (importing cli.ts would run main()): hooks-sync pins that every
 * `cli.ts <hook-type> <handler>` route the hooks/scripts shims invoke is a
 * subset of this table. Per-operation traits of the orchestration helper live
 * beside its operation names in `orchestration-operations.ts`, and the
 * security-audit helper's in `security-audit-operations.ts`; this module only
 * consumes them.
 */
import { ORCHESTRATION_OPERATIONS, parseOrchestrationOperation } from "./handlers/helpers/orchestration-operations";
import { SECURITY_AUDIT_OPERATIONS, parseSecurityAuditOperation } from "./handlers/helpers/security-audit-operations";

export const KNOWN_HANDLERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "pre-tool-use": new Set([
    "block-direct-edits", "guard-state-file", "guard-subagent-authority", "validate-phase-order",
    "validate-task-execution", "validate-template-substitution",
    "validate-agent-model", "validate-agent-skill", "enforce-phase-tools", "rules-gate", "guard-red-then-green",
    "ready-attempt-worktree", "state-answer-format",
  ]),
  "subagent-stop": new Set([
    "dispatch", "advance-phase", "update-task-status",
    "store-reviewer-findings", "store-spec-check-findings",
    "cleanup-subagent-flag", "capture-orchestration-result",
  ]),
  "post-tool-use": new Set(["lint-file", "type-diagnostics", "record-evidence", "record-orchestration-spawn", "surface-stop-check-notes"]),
  "subagent-start": new Set(["mark-subagent-active"]),
  "session-start": new Set(["cleanup-stale-subagents", "resume-after-clear", "lint-coverage", "confine-bash"]),
  "helper": new Set([
    "populate-task-graph", "write-verification-manifest", "upgrade-spec-trace", "amend-spec-trace", "amend-spec", "revise-contract", "contract-status", "stop-check-plan", "red-then-green-status", "validate-task-graph", "repair-task-graph",
    "store-review-findings", "store-spec-check", "mark-tests-passed",
    "suggest-spec-anchors", "extract-task-id",
    "reconcile-implementation-proof", "set-phase", "cleanup-state", "complete-orchestration", "lint-wave-gate", "validate-lint-rules",
    "panel-contract", "model-profiles", "review-packet", "reopen-completed-wave",
    "model-calibration", "panel-program", "orchestration", "family-sites",
    "security-audit", "accept-plan-design-review", "mutation-check", "owner-check", "change-check", "branch-review", "lint-coverage", "run-tests", "report-problem", "suggest-affected-runner", "suggest-verification-manifest", "retro-facts", "record-retro", "review-backends", "agy-install",
  ]),
};

/**
 * Routes whose top-level crash must BLOCK (exit 2). Exit 1 is NON-blocking
 * for PreToolUse hooks, so a crash outside the handler (dynamic-import
 * failure, stdin error) on a gate route would fail the gate OPEN. Modeled
 * as route metadata next to the routing table — the polarity decision lives
 * with the routes, not as a string comparison buried in cli.ts.
 */
export const FAIL_CLOSED_ROUTES: ReadonlySet<string> = new Set([
  "pre-tool-use/enforce-phase-tools",
  "pre-tool-use/guard-state-file",
  // Subagent authority guard (ADR-0067 D6): a crash outside the handler would
  // let a subagent's audit-authority write through.
  "pre-tool-use/guard-subagent-authority",
  "pre-tool-use/block-direct-edits",
  // An isolated agent's read (ADR-0167): exit 1 would let it read a worktree nothing has prepared.
  "pre-tool-use/ready-attempt-worktree",
  // Rules gate: exit 1 is non-blocking, so a crash outside the handler would
  // wave an ungated code edit through.
  "pre-tool-use/rules-gate",
  // Task-spawn gates: a crash outside the handler (corrupt task graph on
  // mgr.load(), stdin error) would exit 1 — NON-blocking — and let a Task
  // spawn skip wave-order, dependency, review-gate, phase-order, and
  // template-substitution enforcement. These gate orchestration, so they
  // block on crash like the state-file guards.
  "pre-tool-use/validate-task-execution",
  "pre-tool-use/validate-phase-order",
  "pre-tool-use/validate-template-substitution",
  // validate-agent-model / validate-agent-skill are enforcing Task-spawn gates
  // too (they return block): a crash escaping the handler must exit 2
  // (blocking) or a Task spawns with the wrong model / a missing skill.
  "pre-tool-use/validate-agent-model",
  "pre-tool-use/validate-agent-skill",
]);

/**
 * CLI routes that can mutate protected TaskGraph, lifecycle, evidence, or Run
 * Directory state. A Pi-launched fresh process must prove it matches the
 * extension runtime before importing or executing one of these routes.
 *
 * Package-maintenance routes such as model-profiles/render-pi are deliberately
 * absent: operators must be able to regenerate Agents before `/reload`.
 */
export const PI_RUNTIME_HANDSHAKE_ROUTES: ReadonlySet<string> = new Set([
  "pre-tool-use/validate-task-execution",
  "subagent-stop/dispatch",
  "subagent-stop/advance-phase",
  "subagent-stop/update-task-status",
  "subagent-stop/store-reviewer-findings",
  "subagent-stop/store-spec-check-findings",
  "subagent-stop/cleanup-subagent-flag",
  "subagent-stop/capture-orchestration-result",
  "post-tool-use/record-evidence",
  "post-tool-use/record-orchestration-spawn",
  "subagent-start/mark-subagent-active",
  "session-start/cleanup-stale-subagents",
  "helper/populate-task-graph",
  "helper/write-verification-manifest",
  "helper/upgrade-spec-trace",
  "helper/amend-spec-trace",
  "helper/amend-spec",
  "helper/revise-contract",
  "helper/repair-task-graph",
  "helper/store-review-findings",
  "helper/store-spec-check",
  "helper/mark-tests-passed",
  "helper/reconcile-implementation-proof",
  "helper/set-phase",
  "helper/accept-plan-design-review",
  "helper/cleanup-state",
  "helper/complete-orchestration",
  "helper/review-packet",
  "helper/reopen-completed-wave",
  "helper/orchestration",
  // A security-audit run owns a run directory and its coverage ledger; a
  // Pi-launched process must prove it matches the extension runtime before
  // moving either. The helper's read-only operations (`status`, `findings`, `nonce`)
  // are exempted per operation below, so a run stays diagnosable during skew.
  "helper/security-audit",
]);

/** The two per-operation traits the route predicates consult: `input` for
 *  stdin, `runtimeSkew` for the Pi handshake. Every operation helper's table
 *  declares them (`orchestration-operations.ts`, `security-audit-operations.ts`);
 *  the tables' other traits belong to other readers. */
type HelperOperationTraits = Readonly<{
  input: "stdin" | "flags";
  runtimeSkew: "available" | "handshake-required";
}>;

/** The traits of the operation a helper's arguments name, or null when they
 *  name no known operation. */
type OperationTraitsLookup = (extraArgs: readonly string[]) => HelperOperationTraits | null;

/**
 * Helpers that dispatch per operation, keyed by helper name: one row each, so
 * a new operation helper is one entry here and both route predicates below
 * consult it through the same lookup. A helper absent from this registry is
 * judged as a whole route. A Map, so an inherited property name (`constructor`)
 * is never a row and a lookup's absence is in its type.
 */
const OPERATION_HELPERS: ReadonlyMap<string, OperationTraitsLookup> = new Map<string, OperationTraitsLookup>([
  ["orchestration", (extraArgs) => {
    const operation = parseOrchestrationOperation(extraArgs[0]);
    return operation === null ? null : ORCHESTRATION_OPERATIONS[operation];
  }],
  ["security-audit", (extraArgs) => {
    const operation = parseSecurityAuditOperation(extraArgs[0]);
    return operation === null ? null : SECURITY_AUDIT_OPERATIONS[operation];
  }],
]);

/**
 * The other helpers that take flags alone. One that is missing here waits for
 * the end of a stdin it never uses, and hangs under a parent that keeps its
 * stdin open (observed: `change-check` for ten minutes). The route test holds
 * this list to the handlers' own source.
 */
const FLAGS_ONLY_HELPERS: ReadonlySet<string> = new Set([
  "amend-spec", "revise-contract", "contract-status", "stop-check-plan", "red-then-green-status", "mark-tests-passed",
  "suggest-spec-anchors", "reconcile-implementation-proof", "set-phase", "cleanup-state", "complete-orchestration",
  "lint-wave-gate", "validate-lint-rules", "model-profiles", "review-packet", "family-sites", "accept-plan-design-review",
  "mutation-check", "owner-check", "change-check", "branch-review", "lint-coverage", "run-tests", "report-problem",
  "suggest-affected-runner", "suggest-verification-manifest", "retro-facts", "record-retro", "review-backends", "agy-install",
]);

/**
 * How a route's operation resolves: `whole-route` when the route is not an
 * operation helper (its traits are the route's own), otherwise the traits of
 * the named operation — `null` for an unknown one, which needs the runtime
 * handshake and reads no stdin (it prints usage).
 */
type RouteOperation =
  | Readonly<{ kind: "whole-route" }>
  | Readonly<{ kind: "operation"; traits: HelperOperationTraits | null }>;

function routeOperation(
  hookType: string | undefined,
  handlerName: string | undefined,
  extraArgs: readonly string[],
): RouteOperation {
  const lookup = hookType === "helper" && handlerName !== undefined ? OPERATION_HELPERS.get(handlerName) : undefined;
  return lookup === undefined ? { kind: "whole-route" } : { kind: "operation", traits: lookup(extraArgs) };
}

/** Whether a route must prove it matches the Pi extension runtime first. An
 *  operation declared skew-`available` (a read-only projection) never does. */
export function piRuntimeHandshakeRequired(
  hookType: string | undefined,
  handlerName: string | undefined,
  extraArgs: readonly string[] = [],
): boolean {
  if (hookType === "init-state") return true;
  if (!PI_RUNTIME_HANDSHAKE_ROUTES.has(`${hookType}/${handlerName}`)) return false;
  const operation = routeOperation(hookType, handlerName, extraArgs);
  return operation.kind === "whole-route" || operation.traits?.runtimeSkew !== "available";
}

/** Whether a route reads stdin to end-of-input. Hook routes always receive
 *  their event payload on stdin; a flags-only helper never reads it, and an
 *  operation helper only for an operation declared `stdin` (an unknown
 *  operation reads nothing and prints usage). */
export function routeConsumesStdin(
  hookType: string | undefined,
  handlerName: string | undefined,
  extraArgs: readonly string[] = [],
): boolean {
  if (hookType === "helper" && handlerName !== undefined && FLAGS_ONLY_HELPERS.has(handlerName)) return false;
  const operation = routeOperation(hookType, handlerName, extraArgs);
  return operation.kind === "whole-route" || operation.traits?.input === "stdin";
}

/** Exit code for a crash outside the handler, derived from the route. */
export function failureExitCode(hookType: string | undefined, handlerName: string | undefined): 1 | 2 {
  return FAIL_CLOSED_ROUTES.has(`${hookType}/${handlerName}`) ? 2 : 1;
}
