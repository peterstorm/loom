/**
 * Guarded Skill Machine — core types.
 *
 * Evidence is a CLOSED discriminated union. There is deliberately no
 * expression language: adding an evidence kind is a reviewed code change,
 * not a config entry. Evidence events are captured at execution time
 * (PostToolUse) — transcript text is never evidence.
 */

import type { AgentType } from "./evidence";

// --- Evidence (ground truth events) ---

import type { TestReportSummary } from "../core/structured-test-report";
export type { TestReportSummary } from "../core/structured-test-report";
import type { SandboxReceipt } from "../core/security-sandbox";
import type { RecordedComparisons } from "../core/testcase-comparison";
import type { RunScope } from "../core/run-scope";
import type { ReportedProblem } from "../core/problem-report";

/**
 * Provenance of a FileWrite: "tool" = the harness's own file-modifying tools
 * (Edit/Write/MultiEdit — the gate can enforce them), "shell" = a Bash
 * redirect/tee target (the gate can NOT enforce Bash). Guard advancement
 * counts only tool writes (tokensFor); shell writes still feed the
 * agent-authored-artifact veto and the modified-after-pass demotion.
 * Absent on the WIRE means "tool" (historically only tool writes were
 * minted) — the parse boundary (parseEvent) maps absence to "tool", so the
 * domain type carries `via` unconditionally and consumers never re-derive
 * the default.
 */
export type FileWriteVia = "tool" | "shell";

/**
 * Who chose what ran in a TestRun.
 *
 * - `agent-command`: the agent's own shell command, classified from its text
 *   and paired with a report it pointed the runner at.
 * - `engine-run`: `helper run-tests` ran a frozen Verification Manifest's
 *   `affectedRunner` over named test files and printed the receipt this fact
 *   was minted from. The binding names the canonical repository root the
 *   helper ran in and the frozen manifest digest it ran under, so settlement
 *   admits the run only for its own TaskGraph: a run against another checkout
 *   or another manifest is never this graph's evidence. `scope` is the Run
 *   Scope the receipt carried (ADR-0127): what the helper observed of every
 *   live attempt's scope bytes around the runner. It exists only here, since
 *   only an engine run's receipt can carry one; a line recorded before Run
 *   Scopes, or one whose field its parse refused, reads back `unobserved`. An
 *   unobserved scope shows no bytes; a moved scope shows only the artifacts
 *   it holds.
 *
 * Absent on the WIRE means `agent-command` (every record before engine runs);
 * a malformed one fails closed to it, which never qualifies where an engine
 * run is required.
 */
export type TestRunOrigin =
  | Readonly<{ kind: "agent-command" }>
  | Readonly<{ kind: "engine-run"; repositoryRoot: string; manifestDigest: string; scope: RunScope }>;

export const AGENT_COMMAND_ORIGIN: TestRunOrigin = Object.freeze({ kind: "agent-command" });

/**
 * Evidence stores FACTS ONLY — never derived judgments. `passed`/`trusted`
 * are computed from `exit` + `report` via `judgeTestRun` at read time, so a
 * ledger line can never carry an inconsistent (or forged-inconsistent)
 * judgment. Note the residual limit: a consistent forgery of the facts
 * themselves is only mitigated by the guard-state-file Bash hook protecting
 * the ledger path — full integrity (HMAC / out-of-reach storage) is a
 * documented follow-up.
 */
export type Evidence =
  | { readonly kind: "FileRead"; readonly path: string }
  | { readonly kind: "FileWrite"; readonly path: string; readonly via: FileWriteVia }
  | {
      readonly kind: "TestRun";
      readonly origin: TestRunOrigin;
      readonly command: string;
      /** Real exit status captured at execution time; null when the harness didn't expose one. */
      readonly exit: number | null;
      readonly report: TestReportSummary | null;
      /**
       * The baseline comparison of each modified test file the engine run
       * compared (ADR-0118): present only on an `engine-run` fact whose
       * receipt carried one, absent on every other TestRun. A ledger line
       * whose field its parse refused reads back as `unreadable`, never as
       * absent, so damaged evidence stays distinct from none.
       */
      readonly testcases?: RecordedComparisons;
    }
  /**
   * One bounded local execution, minted by parsing the receipt line
   * `scripts/security-sandbox.sh` prints last (ADR-0066). The receipt IS the
   * fact: the exit it observed, the limits the script enforced, the
   * allowlisted environment, and the scratch footprint. A hunter's prose
   * saying "reproduced" mints nothing, so "reproduced locally" stays a
   * `needs_validation` blocker until a receipt exists.
   */
  | { readonly kind: "SandboxRun"; readonly receipt: SandboxReceipt }
  /**
   * What the agent of an implementation attempt reported through `helper
   * report-problem` (ADR-0178), minted from that helper's receipt. The fact is
   * that it was reported, not that it is true: settlement copies it into the
   * TaskGraph, and no guard, Proof or verdict reads it.
   */
  | { readonly kind: "ProblemReport"; readonly reported: ReportedProblem };

/** One FileWrite fact. */
export type FileWriteFact = Extract<Evidence, { kind: "FileWrite" }>;

declare const PENDING_WRITES: unique symbol;
/**
 * The FileWrite facts one call appends if it succeeds, read before it runs
 * (ADR-0124). Only `pendingWriteFacts`, the minting rule's own reading,
 * produces one, so a decision over a call's pending writes can never be
 * handed a TestRun, a FileRead or a hand-built path.
 */
export type PendingWrites = readonly FileWriteFact[] & { readonly [PENDING_WRITES]: true };

/**
 * Branded attribution key (`<agent_id>:<agent_type>`, minted at
 * SubagentStart). Only `epochOf` (composition from branded identity) and
 * `parseEpoch` (the deserialization boundary) in evidence.ts produce one —
 * a raw string can never silently flow into epoch stamps or comparisons,
 * so the recorder's stamp and the reader's key cannot desync by
 * construction. Serialized as a plain JSON string; wire format unchanged.
 */
declare const EPOCH: unique symbol;
export type Epoch = string & { readonly [EPOCH]: true };

/**
 * A ledger line: an evidence event stamped with the epoch it belongs to.
 * Readers fold only their own epoch, so a stale or foreign ledger line is
 * inert rather than cross-credited.
 */
export interface EvidenceRecord {
  readonly epoch: Epoch;
  readonly event: Evidence;
  /**
   * Idempotency key: the harness's tool_use_id for the call that minted this
   * record. A re-delivered PostToolUse appends byte-identical lines; the fold
   * boundary (eventsForEpoch) drops duplicates on (epoch, callId, event) so a
   * duplicated hook cannot double-count guard evidence. Optional and additive:
   * old records (and harnesses that expose no id) carry none and are never
   * deduplicated — the pre-existing behavior.
   */
  readonly callId?: string;
}

/** Countable event tokens the machine's guards reference. */
export const EVENT_TOKENS = ["FileRead", "FileWrite", "TestRun", "TestRunPassed"] as const;
export type EventToken = (typeof EVENT_TOKENS)[number];

export type EventCounts = Readonly<Record<EventToken, number>>;

export const ZERO_COUNTS: EventCounts = {
  FileRead: 0,
  FileWrite: 0,
  TestRun: 0,
  TestRunPassed: 0,
};

// --- Machine definition ---

/**
 * Tools the PreToolUse gate is actually wired to intercept — pinned against
 * the `enforce-phase-tools.sh` matchers in `hooks/hooks.json` by
 * tests/machine/hooks-sync.test.ts (Edit / Write / MultiEdit). A machine
 * enforcing a tool outside this set would declare a guarantee the hook
 * never delivers, so parseMachine rejects it. FILE_MODIFYING_TOOLS
 * (core/tool-vocabulary.ts) is DERIVED from this tuple — one source of
 * truth for "tools that write files".
 */
export const GATE_WIRED_TOOLS = ["Edit", "Write", "MultiEdit"] as const;

/**
 * A tool the PreToolUse gate is wired for. `enforcedTools`/`allowedTools`
 * carry this type (not `string`) because parseMachine PROVES membership in
 * GATE_WIRED_TOOLS before constructing a MachineDef — the type records the
 * proof instead of discarding it.
 */
export type GateWiredTool = (typeof GATE_WIRED_TOOLS)[number];

/** A guard: "at least `min` events of `event` observed". No expressions. */
export interface Requirement {
  readonly event: EventToken;
  readonly min: number;
}

/**
 * A phase is EITHER working (has an advance guard, no completion
 * requirements) OR terminal (has completion requirements, nothing to
 * advance to). The discriminant makes the illegal combinations —
 * terminal-with-advance, working-without-advance, working-with-requires —
 * unrepresentable, so consumers never null-check `advance` or guess
 * whether `requires` is meaningful.
 */
export type PhaseDef =
  | {
      readonly terminal: false;
      readonly id: string;
      /**
       * Tools from the machine's `enforcedTools` jurisdiction that this phase
       * permits. Deny-by-default within the jurisdiction: an enforced tool not
       * listed here is blocked while this phase is current.
       */
      readonly allowedTools: readonly GateWiredTool[];
      /** Guard to advance past this phase. */
      readonly advance: Requirement;
    }
  | {
      readonly terminal: true;
      readonly id: string;
      readonly allowedTools: readonly GateWiredTool[];
      /** Evidence that must exist for clean completion. */
      readonly requires: readonly Requirement[];
    };

/**
 * Brand: only `parseMachine` produces a MachineDef. The symbol is declared
 * (never exported, never given a runtime value), so no other module can
 * structurally construct one — "a MachineDef that exists is structurally
 * valid by construction" is now enforced by the type system, not by a
 * header comment.
 */
declare const MACHINE_PARSED: unique symbol;

export type MachineDef = {
  /** Agent type this machine binds to (e.g. "code-implementer-agent").
   *  BRANDED: parseMachine proves it through parseAgentType, so a machine's
   *  agent can always safely name its definition file and key epochs. */
  readonly agent: AgentType;
  /**
   * The closed set of tools this machine claims authority over.
   * Tools outside this set always pass the gate — the machine is honest
   * about its jurisdiction instead of pretending to enforce everything.
   */
  readonly enforcedTools: readonly GateWiredTool[];
  readonly phases: readonly PhaseDef[];
} & { readonly [MACHINE_PARSED]: true };

// --- Runtime state (a pure fold over the evidence ledger) ---

export interface PhaseState {
  readonly phaseIndex: number;
  readonly counts: EventCounts;
}

export const initialState: PhaseState = { phaseIndex: 0, counts: ZERO_COUNTS };

// --- Parse results (parse, don't validate) ---

export { parseErr, parseOk, type LineParseResult } from "../core/parse-result";
