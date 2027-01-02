/**
 * Pure half of the evidence ledger: identity brands, binding-line and
 * ledger-line parsing, epoch attribution, and the SessionRegistry port.
 *
 * No I/O lives here — every function is `(data) => data`. The imperative
 * shell (ledger.ts) owns the files and locks and re-uses these parsers, so
 * the pure reducer (advance.ts and friends) can be imported without ever
 * transitively touching node:fs.
 */

import { match } from "ts-pattern";
import { AGENT_COMMAND_ORIGIN, type Epoch, type Evidence, type EvidenceRecord, type FileWriteVia, type TestReportSummary, type TestRunOrigin } from "./types";
import { parseReportSource, parseReportSummary } from "../core/structured-test-report";
import { parseSandboxReceiptValue } from "../core/security-sandbox";
import { parseEngineRunBinding } from "../core/engine-test-run";
import { parseRecordedComparisons, UNREADABLE_COMPARISONS, type RecordedComparisons } from "../core/testcase-comparison";
import { hasExactKeys, isRecord } from "../core/plain-record";
import { parseReportedProblem } from "../core/problem-report";
import { parseRunScope, unobserved } from "../core/run-scope";
import type { HostIdentity } from "../core/roster-liveness";
export { judgeTestRun, type TrustedTestVerdict } from "./test-report";

// --- Branded agent identity ---

/**
 * Branded agent identity. The brand proves binding-encoding AND path
 * safety. The binding file is `\t`-separated lines and the epoch key is
 * `<agent_id>:<agent_type>` — an id containing whitespace or `:` would
 * desync the recorder's epoch from the reader's (epochOf), silently
 * degrading evidence. An agent TYPE also names the machine-definition file
 * (`<machinesDir>/<agent_type>.machine.json`), so `/`, `\`, and `..`
 * traversal would let hook input load a machine from OUTSIDE machinesDir —
 * a traversal-substituted permissive machine would defeat the gate. The
 * smart constructors below are the only producers, so every
 * AgentId/AgentType in the system is safe for both encodings by
 * construction.
 */
declare const AGENT_ID: unique symbol;
declare const AGENT_TYPE: unique symbol;
declare const GRANTED_AGENT_ID: unique symbol;
export type AgentId = string & { readonly [AGENT_ID]: true };
export type AgentType = string & { readonly [AGENT_TYPE]: true };

/**
 * The reserved namespace for write-grant capability identities.
 *
 * `AgentId` proves binding-encoding and path safety — NOT authorization. The
 * write gate nonetheless has to recognise the one identity that carries a
 * capability, because the grant record is burnt at consume time
 * (`consumePiWriteGrant` renames and deletes it) and cannot be re-checked
 * afterwards. Recognition is therefore only as trustworthy as the namespace is
 * exclusive: it is enforced at BOTH ends — `parseGrantedAgentId` is the sole
 * producer the gate accepts, and `parseReportedAgentId` is the sole
 * constructor for harness-reported ids, which refuses the namespace outright.
 */
export const WRITE_GRANT_AGENT_NAMESPACE = "pi-grant-";

/**
 * An agent identity inside the write-grant namespace. Distinct from `AgentId`
 * so "self-reported identity" and "identity that carries a write capability"
 * are different types at every call site that decides between them.
 */
export type GrantedAgentId = AgentId & { readonly [GRANTED_AGENT_ID]: true };

/**
 * Characters reserved by the binding-file and epoch encodings (whitespace,
 * `:`) plus the path separators that would escape machineDefPath (`/`, `\`).
 * `..` sequences are rejected separately below.
 */
const BINDING_UNSAFE = /[\s:/\\]/;

/**
 * The one binding-safety predicate behind both smart constructors below. An id
 * and a type are interpolated into the same file paths and the same
 * tab-separated ledger lines, so they answer to identical rules; two copies of
 * the predicate could drift and open one of the two.
 */
const bindingSafe = (raw: string): boolean =>
  raw !== "" && !BINDING_UNSAFE.test(raw) && !raw.includes("..");

/** Smart constructor: null when the raw id cannot be safely bound/attributed. */
export function parseAgentId(raw: string): AgentId | null {
  return bindingSafe(raw) ? (raw as AgentId) : null;
}

/**
 * Smart constructor for a HARNESS-REPORTED agent id — one that arrives as hook
 * input and was never proved to carry anything.
 *
 * Null for the reserved write-grant namespace, on top of the binding/path
 * rules. Both harnesses report an opaque `agent_id`, and the write gate reads
 * that id back off the `.active` roster; without this refusal a reported id
 * merely SHAPED like a grant identity would be indistinguishable from one the
 * grant flow minted, and would be granted Edit/Write with no grant ever having
 * been verified. Harness-boundary callers map the null to a non-authorizing
 * placeholder through `reportedRosterAgentId` in ledger.ts; `rosterAgentId`
 * deliberately preserves legitimate engine-minted grant identities.
 */
export function parseReportedAgentId(raw: string): AgentId | null {
  return raw.startsWith(WRITE_GRANT_AGENT_NAMESPACE) ? null : parseAgentId(raw);
}

/**
 * Smart constructor for a write-grant capability identity: null unless the id
 * is binding-safe AND inside the reserved namespace. The only legitimate
 * producer is the Pi write-grant consume path; the write gate accepts a write
 * capability on no other evidence.
 */
export function parseGrantedAgentId(raw: string): GrantedAgentId | null {
  if (!raw.startsWith(WRITE_GRANT_AGENT_NAMESPACE)) return null;
  const parsed = parseAgentId(raw);
  return parsed === null ? null : (parsed as GrantedAgentId);
}

/** Smart constructor: null when the raw type cannot be safely bound/attributed
 *  or safely name a machine-definition file. */
export function parseAgentType(raw: string): AgentType | null {
  return bindingSafe(raw) ? (raw as AgentType) : null;
}

// --- Branded session identity ---

/**
 * Branded session identity. Session ids are interpolated into SUBAGENT_DIR
 * file paths (`<session>.evidence.jsonl`, `<session>.machine`, …) — a raw
 * id containing a path separator, a `..` traversal, or whitespace would let
 * hook input address files outside the subagent dir. The smart constructor
 * is the only producer, mirroring parseAgentId.
 */
declare const SESSION_ID: unique symbol;
export type SessionId = string & { readonly [SESSION_ID]: true };

/** Characters/sequences that would escape the SUBAGENT_DIR path encoding. */
const SESSION_UNSAFE = /[/\\\s]|\.\./;

/** Smart constructor: null when the raw id cannot safely name session files. */
export function parseSessionId(raw: string): SessionId | null {
  return raw !== "" && !SESSION_UNSAFE.test(raw) ? (raw as SessionId) : null;
}

/** The per-session binding file suffix — the presence of a `<session>.machine`
 * file is what marks a session as gated. Named so the gate's binding scan
 * (enforce-phase-tools) cannot drift from the suffix vocabulary below. */
export const MACHINE_SUFFIX = ".machine" as const;

/** The per-session call-start stamp file suffix — a small recency-ordered
 * JSON array of `{ id, startMs }` entries (harness tool_use_id →
 * call-start-ms), written at PreToolUse and consumed by
 * the report-freshness ordering check (a disk artifact may vouch only when
 * its mtime is at/after the START of the tool call being judged). */
export const CALL_START_SUFFIX = ".callstart.json" as const;

/** Engine-issued Pi run bindings available to the parent session's spawn hook. */
export const ORCHESTRATION_RUNS_SUFFIX = ".orchestration-runs.json" as const;

/** Claude implementation authority sidecars encode the reported Agent id
 * before this suffix; the stale-session sweep decodes the session prefix. */
export const IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX = ".implementation-attempt.json" as const;
export const TASK_GRAPH_POINTER_BINDING_SUFFIX = ".task-graph-pointer-binding.json" as const;
export const TASK_GRAPH_POINTER_LEASES_SUFFIX = ".task-graph-pointer-leases.json" as const;
/** The per-session pointer naming the TaskGraph file the session is bound to. */
export const TASK_GRAPH_POINTER_SUFFIX = ".task_graph" as const;

/** The per-session record of the file Claude Code sources before each Bash command of the session. */
export const BASH_ENVIRONMENT_SUFFIX = ".bash-environment" as const;

/** The attempts, one per line, whose spawn told the operator that nothing confines the agent's Bash. */
export const UNCONFINED_REPORT_SUFFIX = ".unconfined-report" as const;

/**
 * Every per-session file suffix written under SUBAGENT_DIR — the single
 * source of truth for the ledger's path helpers (ledger.ts) and the
 * SessionStart sweep's group detection (cleanup-stale-subagents). No suffix
 * here is itself a suffix of another, so suffix-matching a file name is
 * unambiguous regardless of iteration order.
 */
export const SESSION_SUFFIXES = [
  ".evidence.jsonl",
  MACHINE_SUFFIX,
  ".active",
  ".cleanup",
  TASK_GRAPH_POINTER_SUFFIX,
  TASK_GRAPH_POINTER_LEASES_SUFFIX,
  CALL_START_SUFFIX,
  ORCHESTRATION_RUNS_SUFFIX,
  IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX,
  TASK_GRAPH_POINTER_BINDING_SUFFIX,
  BASH_ENVIRONMENT_SUFFIX,
  UNCONFINED_REPORT_SUFFIX,
] as const;

export type SessionFileSuffix = (typeof SESSION_SUFFIXES)[number];

/** Per-agent stop-check note sidecars: `<sidecarKey(session)>.<sidecarKey(agent)>`
 *  followed by this suffix. */
export const STOP_CHECK_NOTE_SUFFIX = ".stop-check-note.json" as const;

/** Per-child Antigravity CLI (`agy`) spawn metadata sidecars:
 *  `<sidecarKey(rootConversationId)>.<sidecarKey(childConversationId)>.agy-spawn.json`. */
export const AGY_SPAWN_SUFFIX = ".agy-spawn.json" as const;

/** A key as one file-name segment. "." is excluded, so it separates a session
 *  key from an agent key unambiguously. */
export const sidecarKey = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, "_");

/**
 * The ONE key every tracking file of a session is grouped under: the session's
 * sidecar key. Stop-check notes can only carry that spelling, so grouping every
 * other file under it too makes a two-spelling split of one session
 * unrepresentable. Two ids that differ only outside `[A-Za-z0-9_-]` (`s.1`,
 * `s_1`) share a group; for the sweep that only ever protects more.
 */
declare const SESSION_GROUP_KEY: unique symbol;
export type SessionGroupKey = string & { readonly [SESSION_GROUP_KEY]: true };

export const sessionGroupKey = (sessionId: string): SessionGroupKey => sidecarKey(sessionId) as SessionGroupKey;

/**
 * The session group of one tracking file under SUBAGENT_DIR, or null when the
 * name matches no per-session file. The single classification the SessionStart
 * sweep groups by: SESSION_SUFFIXES name `<session><suffix>`; the per-agent
 * sidecars carry an agent segment after the session — hex-encoded for the
 * implementation-attempt and pointer-binding sidecars, a `sidecarKey` for
 * stop-check notes.
 */
export function sessionGroupOfTrackingFile(entry: string): SessionGroupKey | null {
  const session = sessionPrefixOfTrackingFile(entry);
  return session === null ? null : sessionGroupKey(session);
}

function sessionPrefixOfTrackingFile(entry: string): string | null {
  for (const suffix of [IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX, TASK_GRAPH_POINTER_BINDING_SUFFIX]) {
    if (!entry.endsWith(suffix)) continue;
    const keyed = entry.slice(0, -suffix.length);
    const separator = keyed.lastIndexOf(".");
    const encodedAgent = separator < 0 ? "" : keyed.slice(separator + 1);
    if (separator > 0 && encodedAgent.length > 0 && encodedAgent.length % 2 === 0 &&
        /^[0-9a-f]+$/.test(encodedAgent)) {
      return keyed.slice(0, separator);
    }
    return null;
  }
  for (const suffix of [STOP_CHECK_NOTE_SUFFIX, AGY_SPAWN_SUFFIX]) {
    if (!entry.endsWith(suffix)) continue;
    const keyed = entry.slice(0, -suffix.length);
    const separator = keyed.indexOf(".");
    return separator > 0 && separator < keyed.length - 1 ? keyed.slice(0, separator) : null;
  }
  for (const suffix of SESSION_SUFFIXES) {
    if (entry.endsWith(suffix) && entry.length > suffix.length) {
      return entry.slice(0, -suffix.length);
    }
  }
  return null;
}

// --- Call-start stamps (wire format: JSON array [{ id, startMs }, …], oldest first) ---

/**
 * Bound on retained call-start entries per session. Stamps are consumed by
 * the SAME call's PostToolUse, so only a handful need to survive — but
 * interleaved calls in a busy session must not evict each other instantly,
 * hence a bound comfortably above realistic concurrency instead of 1.
 */
export const CALL_START_CAP = 32;

/** One call-start stamp: the harness tool_use_id and the epoch-ms start. */
export interface CallStartEntry {
  readonly id: string;
  readonly startMs: number;
}

/**
 * Deserialization boundary for the call-start stamp file. Accepts exactly
 * what recordCallStart writes: a JSON ARRAY of `{ id, startMs }` entries in
 * recency order (oldest first) — an explicit ordering on the wire, not a
 * reliance on JS object key-ordering semantics. `id` is UNTRUSTED harness
 * text — it lives only inside the JSON payload, never in a filesystem path,
 * so any non-empty string is acceptable. The array is one authority value:
 * any malformed entry or duplicate id makes the complete file corrupt. Dropping
 * only a malformed newest duplicate would reveal its older timestamp and let a
 * stale artifact vouch as fresh. Non-array shapes likewise yield null so callers
 * log corruption instead of silently reading partial stamps.
 */
export function parseCallStartEntries(raw: string): readonly CallStartEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const ids = new Set<string>();
  const entries: CallStartEntry[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) return null;
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.id !== "string" || candidate.id === "" ||
        typeof candidate.startMs !== "number" || !Number.isSafeInteger(candidate.startMs) ||
        candidate.startMs < 0 || ids.has(candidate.id)) {
      return null;
    }
    ids.add(candidate.id);
    entries.push(Object.freeze({ id: candidate.id, startMs: candidate.startMs }));
  }
  return Object.freeze(entries);
}

/**
 * Keep only the LAST `cap` entries. The array is recency-ordered (oldest
 * first — recordCallStart removes any prior entry for the id and appends),
 * so slicing from the end drops the oldest stamps first.
 */
export function pruneCallStarts(
  entries: readonly CallStartEntry[],
  cap: number,
): readonly CallStartEntry[] {
  return entries.slice(Math.max(0, entries.length - cap));
}

/** The stamp for one tool call, or null when absent or duplicate. Parsed
 * files cannot contain duplicates; this second fail-closed check protects
 * in-memory adapters and direct callers from hand-constructed partial authority. */
export function callStartOf(entries: readonly CallStartEntry[], toolUseId: string): number | null {
  let found: number | null = null;
  for (const entry of entries) {
    if (entry.id !== toolUseId) continue;
    if (found !== null) return null;
    found = entry.startMs;
  }
  return found;
}

// --- Bindings (wire format: "<agent_id>\t<agent_type>\t<bound_at_ms>") ---

export interface MachineBinding {
  readonly agentId: AgentId;
  readonly agentType: AgentType;
  /** Attribution key stamped on every evidence record of this run. */
  readonly epoch: Epoch;
}

/** A binding as persisted on disk: the binding plus its bind-time stamp. */
export interface PersistedBinding {
  readonly binding: MachineBinding;
  /** Epoch-ms timestamp minted when the binding was written. */
  readonly boundAtMs: number;
}

export const epochOf = (agentId: AgentId, agentType: AgentType): Epoch =>
  `${agentId}:${agentType}` as Epoch;

/**
 * Deserialization boundary for epochs read back from ledger lines. Accepts
 * exactly what epochOf produces: `<agent_id>:<agent_type>` where both
 * halves satisfy their smart constructors (AgentId cannot contain `:`, so
 * a valid epoch has exactly one). Anything else is corrupt and yields null.
 */
export function parseEpoch(raw: string): Epoch | null {
  const idx = raw.indexOf(":");
  if (idx < 0) return null;
  const agentId = parseAgentId(raw.slice(0, idx));
  const agentType = parseAgentType(raw.slice(idx + 1));
  return agentId !== null && agentType !== null ? (raw as Epoch) : null;
}

/**
 * Parse one binding-file line. Null for malformed lines: wrong field count,
 * fields the smart constructors reject, or a bind stamp that is not a
 * non-negative integer. Callers count nulls loudly — a binding file that
 * silently parses to zero bindings would open the gate.
 */
export function parseBindingLine(line: string): PersistedBinding | null {
  const fields = line.split("\t");
  if (fields.length !== 3) return null;
  const agentId = parseAgentId(fields[0]);
  const agentType = parseAgentType(fields[1]);
  if (!agentId || !agentType) return null;
  if (!/^\d+$/.test(fields[2])) return null;
  const boundAtMs = Number(fields[2]);
  if (!Number.isSafeInteger(boundAtMs)) return null;
  return { binding: { agentId, agentType, epoch: epochOf(agentId, agentType) }, boundAtMs };
}

/** Serialize a binding for the binding file (inverse of parseBindingLine). */
export function formatBindingLine(binding: MachineBinding, boundAtMs: number): string {
  return `${binding.agentId}\t${binding.agentType}\t${boundAtMs}`;
}

/**
 * Binding liveness: a binding is fresh while its last observed activity —
 * the bind stamp or the binding file's activity anchor (mtime, touched by
 * the gate and the recorder on every SESSION tool call — one anchor per
 * session file, not per agent), whichever is later — is within the TTL. This is
 * session-activity liveness, not per-agent liveness: a subagent that dies
 * without its SubagentStop hook keeps a fresh binding while the parent
 * session stays active, and expires only after the whole session idles
 * past the TTL — bounded recovery instead of gating the session forever.
 */
export function isBindingFresh(args: {
  readonly boundAtMs: number;
  readonly anchorMs: number;
  readonly nowMs: number;
  readonly ttlMs: number;
}): boolean {
  return args.nowMs - Math.max(args.boundAtMs, args.anchorMs) <= args.ttlMs;
}

// --- Evidence record parsing (parse, don't validate) ---

// Parse (not merely validate) a ledger `report` field: returns the RE-MINTED
// summary from the smart constructor, never the raw object. Embedding the raw
// `o.report` would let unknown extra fields ride inside a branded
// TestReportSummary and back out on re-serialization; the brand must mean
// "exactly what parseReportSummary built". Impossible counts (fractional/
// negative total, failed > total) yield null and never vouch. Per-file
// results are handed to the same constructor raw (INV-8): it reads an absent
// `files` as unrecorded (a pre-feature line) and refuses malformed or
// unreconciled ones, nulling the report while the TestRun fact stays readable.
function parseReportField(v: unknown): TestReportSummary | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const source = parseReportSource(o.source);
  return source === null ? null : parseReportSummary(o.total, o.failed, source, o.files);
}

/** An engine-run origin recorded before Run Scopes (ADR-0127) carries the binding alone. */
const UNSCOPED_ENGINE_RUN_KEYS: readonly string[] = Object.freeze(["kind", "repositoryRoot", "manifestDigest"]);
const ENGINE_RUN_ORIGIN_KEYS: readonly string[] = Object.freeze([...UNSCOPED_ENGINE_RUN_KEYS, "scope"]);
const RECORDED_BEFORE_RUN_SCOPES = unobserved("the ledger line was recorded before Run Scopes, so it carries none");

/**
 * A ledger TestRun's origin. Absent = `agent-command` (every record before
 * engine runs); an `engine-run` must carry exactly its kind, the binding the
 * receipt carried (`parseEngineRunBinding`, the receipt's own grammar) and
 * its Run Scope, re-minted by `parseRunScope`, which reads a damaged field as
 * `unobserved`. A line recorded before Run Scopes carries no scope and reads
 * back `unobserved`, so it shows no bytes. Anything else fails closed to
 * `agent-command`, which never qualifies where an engine run is required.
 */
function parseTestRunOrigin(raw: unknown): TestRunOrigin {
  if (!isRecord(raw) || raw.kind !== "engine-run") return AGENT_COMMAND_ORIGIN;
  const scoped = hasExactKeys(raw, ENGINE_RUN_ORIGIN_KEYS);
  if (!scoped && !hasExactKeys(raw, UNSCOPED_ENGINE_RUN_KEYS)) return AGENT_COMMAND_ORIGIN;
  const binding = parseEngineRunBinding(raw);
  if (!binding.ok) return AGENT_COMMAND_ORIGIN;
  return Object.freeze({ kind: "engine-run", ...binding.value, scope: scoped ? parseRunScope(raw.scope) : RECORDED_BEFORE_RUN_SCOPES });
}

/** A report is a `runner-crash` summary only on the engine run that minted it; on any other origin it vouches for nothing. */
const reportForOrigin = (report: TestReportSummary | null, origin: TestRunOrigin): TestReportSummary | null =>
  report?.source === "runner-crash" && origin.kind !== "engine-run" ? null : report;

/**
 * A ledger TestRun's baseline comparisons (ADR-0118), as the spread its fact
 * carries: absent when the line carries none, else re-minted by the receipt's
 * own parser. Only an engine run's receipt can carry them, so a field on any
 * other origin, like a malformed one, reads back as `unreadable`: it never
 * credits a test, and the verdict names it apart from a run that compared
 * nothing.
 */
function testcasesForOrigin(raw: unknown, origin: TestRunOrigin): Readonly<{ testcases?: RecordedComparisons }> {
  if (raw === undefined) return {};
  return { testcases: origin.kind === "engine-run" ? parseRecordedComparisons(raw) : UNREADABLE_COMPARISONS };
}

function parseEvent(raw: unknown): Evidence | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  // `o.kind` is `unknown` — a wire field, not a union type — so totality cannot
  // be proven here. `.otherwise` names the unknown-kind arm explicitly rather
  // than hiding it in a `default`; every known arm re-mints its payload.
  return match(o.kind)
    .returnType<Evidence | null>()
    .with("FileRead", () =>
      typeof o.path === "string" && o.path !== "" ? { kind: "FileRead", path: o.path } : null,
    )
    .with("FileWrite", () => {
      if (typeof o.path !== "string" || o.path === "") return null;
      // Absent via = "tool" (old records — only tool writes were minted
      // historically); the parse boundary makes the default explicit so the
      // domain type carries `via` unconditionally. An UNRECOGNIZED via fails
      // closed to "shell": the write still vetoes/demotes but never advances
      // a guard — the fail-closed direction for both consumers.
      if (o.via === undefined) return { kind: "FileWrite", path: o.path, via: "tool" };
      const via: FileWriteVia = o.via === "tool" ? "tool" : "shell";
      return { kind: "FileWrite", path: o.path, via };
    })
    .with("TestRun", () => {
      if (typeof o.command !== "string") return null;
      const exit = typeof o.exit === "number" ? o.exit : null;
      const origin = parseTestRunOrigin(o.origin);
      return {
        kind: "TestRun",
        origin,
        command: o.command,
        exit,
        report: reportForOrigin(parseReportField(o.report), origin),
        ...testcasesForOrigin(o.testcases, origin),
      };
    })
    .with("SandboxRun", () => {
      // Re-minted from the strict receipt grammar, never embedded raw: a
      // receipt is the only evidence that the sandbox enforced anything, so
      // an unknown field or a false literal invalidates the whole fact.
      const receipt = parseSandboxReceiptValue(o.receipt);
      return receipt.ok ? { kind: "SandboxRun", receipt: receipt.value } : null;
    })
    .with("ProblemReport", () => {
      const reported = parseReportedProblem(o.reported);
      return reported.ok ? { kind: "ProblemReport", reported: reported.value } : null;
    })
    .otherwise(() => null);
}

export type EvidenceLineParse =
  | Readonly<{ ok: true; value: EvidenceRecord }>
  | Readonly<{ ok: false; error: string }>;

/** Parse one ledger line exactly. Corruption is data the reader must fail on, never absence. */
export function parseEvidenceLine(line: string): EvidenceLineParse {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    return Object.freeze({
      ok: false,
      error: `evidence line is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Object.freeze({ ok: false, error: "evidence line must be an object" });
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.epoch !== "string") return Object.freeze({ ok: false, error: "evidence line epoch is missing" });
  const epoch = parseEpoch(o.epoch);
  if (epoch === null) return Object.freeze({ ok: false, error: "evidence line epoch is invalid" });
  const event = parseEvent(o.event);
  if (event === null) return Object.freeze({ ok: false, error: "evidence line event is invalid" });
  // callId is the optional idempotency stamp (harness tool_use_id) —
  // additive wire change: absent or non-string reads as "no stamp".
  const value = typeof o.callId === "string" && o.callId !== ""
    ? { epoch, event, callId: o.callId }
    : { epoch, event };
  return Object.freeze({ ok: true, value });
}

/**
 * Events attributable to one run — the fold boundary every reader (gate,
 * recorder veto, SubagentStop resolver) goes through. Duplicate DELIVERIES
 * are dropped here: a re-sent PostToolUse appends identical records, so a
 * record whose (callId, event) pair was already seen within the epoch is a
 * duplicate of the same tool call, never a second call (one call mints each
 * of its events at most once — shell targets are Set-deduped, one TestRun).
 * Records with NO callId (old ledgers, harnesses without tool_use_id) are
 * never deduplicated — absent evidence of duplication, keep everything.
 */
export function eventsForEpoch(records: readonly EvidenceRecord[], epoch: Epoch): Evidence[] {
  const seen = new Set<string>();
  const events: Evidence[] = [];
  for (const r of records) {
    if (r.epoch !== epoch) continue;
    if (r.callId !== undefined) {
      const key = JSON.stringify([r.callId, r.event]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    events.push(r.event);
  }
  return events;
}

/**
 * The sole-active attribution rule, as one pure decision shared by the fs
 * adapter (ledger.ts) and the in-memory test fake: evidence may be
 * attributed ONLY when exactly one machine binding exists AND the active
 * roster contains exactly the bound agent. An EMPTY roster is a leaked
 * binding shape (the bound agent's roster entry is gone but its binding
 * survived) — attributing session activity to it would credit whoever is
 * actually running, so it stands down like any other contention.
 */
export function resolveSoleActiveBinding(
  bindings: readonly MachineBinding[],
  activeRoster: readonly AgentId[],
): MachineBinding | null {
  if (bindings.length !== 1) return null;
  if (activeRoster.length !== 1) return null;
  return activeRoster[0] === bindings[0].agentId ? bindings[0] : null;
}

// --- Evidence attribution (whose epoch a tool call's evidence belongs to) ---

/**
 * The identity a tool-call hook payload reports for its CALLER, parsed once
 * at the hook boundary. Claude Code sets `agent_id` on every hook that fires
 * inside a subagent — PreToolUse and PostToolUse alike — and omits it for the
 * main agent; harnesses that predate the field omit it everywhere. Parallel
 * subagents share the parent's `session_id`, so `agent_id` is the ONLY fact
 * that tells their calls apart.
 *
 *   unreported  — no `agent_id` field: main agent, or an older harness
 *   reported    — an id the harness-reported constructor accepts
 *   unparseable — present but refused (path-unsafe, reserved write-grant
 *                 namespace, empty, non-string): it names SOMEONE, so it must
 *                 never fall back to the session-wide sole-active rule
 */
export type CallerIdentity =
  | Readonly<{ kind: "unreported" }>
  | Readonly<{ kind: "reported"; agentId: AgentId }>
  | Readonly<{ kind: "unparseable"; raw: string }>;

export function parseCallerIdentity(raw: unknown): CallerIdentity {
  if (raw === undefined) return Object.freeze({ kind: "unreported" });
  if (typeof raw !== "string") return Object.freeze({ kind: "unparseable", raw: JSON.stringify(raw) ?? String(raw) });
  const agentId = parseReportedAgentId(raw);
  return agentId === null
    ? Object.freeze({ kind: "unparseable", raw })
    : Object.freeze({ kind: "reported", agentId });
}

/**
 * Where one tool call's evidence may be recorded — or why it may not.
 *
 *   caller            — the reporting agent's OWN binding line (exact identity)
 *   sole              — no caller identity; the session-wide sole-active rule
 *                       (resolveSoleActiveBinding) attributed it
 *   ungated           — no live binding at all: nothing to attribute to
 *   corrupt           — persisted binding authority has malformed rows
 *   caller-unparseable / caller-unbound / caller-ambiguous — a caller WAS
 *                       reported but owns no single binding; never another's
 *   contended         — no caller identity and the sole-active rule refused
 */
export type EvidenceAttribution =
  | Readonly<{ kind: "caller"; binding: MachineBinding }>
  | Readonly<{ kind: "sole"; binding: MachineBinding }>
  | Readonly<{ kind: "ungated" }>
  | Readonly<{ kind: "corrupt" }>
  | Readonly<{ kind: "caller-unparseable"; raw: string }>
  | Readonly<{ kind: "caller-unbound"; agentId: AgentId }>
  | Readonly<{ kind: "caller-ambiguous"; agentId: AgentId; bindings: number }>
  | Readonly<{ kind: "contended" }>;

/**
 * Attribute one tool call's evidence. A REPORTED caller is credited only to
 * the binding line carrying its own agent id — so parallel bound agents in one
 * session each record into their own epoch, and an id with no (or more than
 * one) binding records nothing rather than borrowing a sibling's. Only an
 * UNREPORTED caller falls back to the sole-active rule, unchanged.
 */
export function attributeEvidence(
  caller: CallerIdentity,
  authority: MachineBindingAuthority,
  activeRoster: readonly AgentId[],
): EvidenceAttribution {
  if (authority.kind === "corrupt") return Object.freeze({ kind: "corrupt" });
  if (authority.bindings.length === 0) return Object.freeze({ kind: "ungated" });
  return match(caller)
    .returnType<EvidenceAttribution>()
    .with({ kind: "unparseable" }, ({ raw }) => Object.freeze({ kind: "caller-unparseable", raw }))
    .with({ kind: "reported" }, ({ agentId }) => {
      const own = authority.bindings.filter((binding) => binding.agentId === agentId);
      if (own.length === 0) return Object.freeze({ kind: "caller-unbound", agentId });
      if (own.length > 1) return Object.freeze({ kind: "caller-ambiguous", agentId, bindings: own.length });
      return Object.freeze({ kind: "caller", binding: own[0] });
    })
    .with({ kind: "unreported" }, () => {
      const sole = resolveSoleActiveBinding(authority.bindings, activeRoster);
      return sole === null ? Object.freeze({ kind: "contended" }) : Object.freeze({ kind: "sole", binding: sole });
    })
    .exhaustive();
}

/**
 * Why a call's facts are credited to no binding, in the words every reader
 * of the attribution reports it with (the recorder, the red-first guard);
 * null for an ungated session, where nothing was ever bound and nothing is
 * lost.
 */
export function unattributedReason(attribution: Exclude<EvidenceAttribution, { kind: "caller" | "sole" }>): string | null {
  return match(attribution)
    .returnType<string | null>()
    .with({ kind: "ungated" }, () => null)
    .with({ kind: "corrupt" }, () => "machine binding authority has malformed rows")
    .with({ kind: "caller-unparseable" }, ({ raw }) =>
      `caller agent_id ${JSON.stringify(raw)} is reserved or path-unsafe — it cannot own a binding`)
    .with({ kind: "caller-unbound" }, ({ agentId }) =>
      `caller ${agentId} has no machine binding line — evidence is never credited to another agent`)
    .with({ kind: "caller-ambiguous" }, ({ agentId, bindings }) =>
      `caller ${agentId} owns ${bindings} binding lines — its epoch is ambiguous`)
    .with({ kind: "contended" }, () =>
      "call carries no agent_id and attribution is unsound (contended or leaked binding)")
    .exhaustive();
}

/**
 * Which machine, if any, the live PreToolUse gate judges one tool call
 * against — decided from the same attribution the recorder uses, so the gate
 * and the ledger can never disagree about whose call it was.
 *
 *   gate        — the caller's own binding (or the sole-active one for an
 *                 unreported caller): judge the call against that machine
 *   pass        — nothing to gate: no live binding, or a reported caller that
 *                 runs no machine (it is never judged by a sibling's)
 *   stand-down  — an unreported caller in a contended session: no sound
 *                 attribution exists, so the gate steps aside, loudly
 *   fail-closed — a binding exists but the call cannot be attributed safely
 *                 (corrupt authority, an id the harness may not report, or an
 *                 id owning two binding lines); a gate that guesses is no gate
 */
export type PhaseGateTarget =
  | Readonly<{ kind: "gate"; binding: MachineBinding }>
  | Readonly<{ kind: "pass" }>
  | Readonly<{ kind: "stand-down"; reason: string }>
  | Readonly<{ kind: "fail-closed"; reason: string }>;

export function phaseGateTarget(attribution: EvidenceAttribution): PhaseGateTarget {
  return Object.freeze(match(attribution)
    .returnType<PhaseGateTarget>()
    .with({ kind: "caller" }, { kind: "sole" }, ({ binding }) => ({ kind: "gate", binding }))
    .with({ kind: "ungated" }, { kind: "caller-unbound" }, () => ({ kind: "pass" }))
    .with({ kind: "contended" }, () =>
      ({ kind: "stand-down", reason: "call carries no agent_id and the session is contended" }))
    .with({ kind: "corrupt" }, () =>
      ({ kind: "fail-closed", reason: "machine binding authority has malformed rows" }))
    .with({ kind: "caller-unparseable" }, ({ raw }) => ({
      kind: "fail-closed",
      reason: `caller agent_id ${JSON.stringify(raw)} is reserved or path-unsafe — it cannot own a binding`,
    }))
    .with({ kind: "caller-ambiguous" }, ({ agentId, bindings }) => ({
      kind: "fail-closed",
      reason: `caller ${agentId} owns ${bindings} binding lines — its machine is ambiguous`,
    }))
    .exhaustive());
}

// --- SessionRegistry port ---

/** Exact outcome of an attempted machine-binding capability release. */
export type MachineBindingRelease = "released" | "not-owned";

/** Parsed persisted binding authority, including explicit corruption evidence. */
export type MachineBindingAuthority =
  | Readonly<{ kind: "parsed"; bindings: readonly MachineBinding[] }>
  | Readonly<{ kind: "corrupt"; bindings: readonly MachineBinding[] }>;

/**
 * The binding/active-roster/ledger lifecycle as a port, owned by the core.
 * The fs adapter (session-registry.ts) wraps the ledger's fs code; an
 * in-memory fake ships with the tests so the sole-active and
 * snapshot-before-unbind invariants are checkable as properties over
 * interleavings instead of only through tmpdirs. Production handlers depend
 * on this port (fsSessionRegistry is their default dependency), so a handler
 * core can run against the fake without tmpdirs.
 *
 * Every sessionId is the BRANDED SessionId: handlers parse hook input once at
 * their boundary (fail-closed) and thread the brand inward, so no adapter
 * re-validates and the fs path boundary cannot be reached with a raw id.
 */
export interface SessionRegistry {
  readonly bind: (sessionId: SessionId, agentType: AgentType, agentId: AgentId) => Promise<void>;
  readonly unbind: (
    sessionId: SessionId,
    agentType: AgentType,
    agentId: AgentId,
  ) => Promise<MachineBindingRelease>;
  /** Enrol an agent on the roster; `host` names the process serving it, for a harness whose liveness is that process (ADR-0123). */
  readonly markActive: (sessionId: SessionId, agentId: AgentId, host?: HostIdentity) => Promise<void>;
  readonly removeActive: (sessionId: SessionId, agentId: AgentId) => Promise<void>;
  readonly countActiveAgents: (sessionId: SessionId) => number;
  /** The `.active` roster's identity column — the input of the sole-active
   *  fallback (attributeEvidence → resolveSoleActiveBinding). */
  readonly readActiveRoster: (sessionId: SessionId) => readonly AgentId[];
  readonly soleActiveBinding: (sessionId: SessionId) => MachineBinding | null;
  readonly refreshBindingActivity: (sessionId: SessionId) => Promise<void>;
  /** Diagnostic/liveness projection that omits malformed rows. */
  readonly readBindings: (sessionId: SessionId) => readonly MachineBinding[];
  /** Authority projection; callers must not act on bindings when corrupt. */
  readonly readBindingAuthority: (sessionId: SessionId) => MachineBindingAuthority;
  readonly appendEvidence: (
    sessionId: SessionId,
    epoch: Epoch,
    events: readonly Evidence[],
    /** Idempotency stamp (harness tool_use_id) — see EvidenceRecord.callId. */
    callId?: string,
  ) => void;
  readonly readEvidence: (sessionId: SessionId) => readonly EvidenceRecord[];
  /**
   * Persist the call-start stamp for one tool call (PreToolUse). toolUseId
   * is untrusted harness text — implementations store it only inside the JSON
   * payload (a recency-ordered `{ id, startMs }` entry), never in a filesystem
   * path. Retention is bounded (CALL_START_CAP most-recent entries), so a stamp
   * is a short-lived fact, not a ledger.
   */
  readonly recordCallStart: (
    sessionId: SessionId,
    toolUseId: string,
    startMs: number,
  ) => Promise<void>;
  /** The call-start stamp for one tool call, or null when none was recorded
   *  (missing tool_use_id, no PreToolUse stamp hook, pruned, or corrupt file)
   *  — the consumer fails closed on null: disk artifacts cannot vouch. */
  readonly callStartFor: (sessionId: SessionId, toolUseId: string) => number | null;
}
