/**
 * Evidence ledger + machine binding — the imperative shell around the
 * pure reducer. Line parsing and epoch attribution are pure and live in
 * evidence.ts; this module owns the files and the locks.
 *
 * Per session under SUBAGENT_DIR (the full suffix vocabulary is
 * SESSION_SUFFIXES in evidence.ts):
 *   <session>.evidence.jsonl  — append-only { epoch, event, callId? } records
 *   <session>.machine         — one "<agent_id>\t<agent_type>\t<bound_at_ms>"
 *                               line per active machine-gated subagent
 *   <session>.active          — active-subagent roster (attribution)
 *   <session>.cleanup         — cleanup lock marker
 *   <session>.task_graph      — per-session task-graph binding (sessionScopedPath)
 *   <session>.callstart.json  — recency-ordered call-start stamps
 *                               (recordCallStart / callStartFor)
 *
 * Epochs make attribution structural: every evidence line is stamped with
 * the binding's epoch (`<agent_id>:<agent_type>`), and readers fold only
 * their own epoch — a stale line from a crashed run or a parallel agent is
 * inert instead of cross-credited. Which epoch a tool call's evidence lands
 * in is the pure attributeEvidence (evidence.ts): Claude Code stamps
 * `agent_id` on every hook fired inside a subagent (PostToolUse included), so
 * a reporting caller is credited to ITS OWN binding line — parallel bound
 * subagents sharing the parent's session_id each record into their own
 * epoch. Only calls with no `agent_id` (the main agent, or a harness that
 * predates the field) fall back to the session-wide rule: exactly one
 * subagent active and exactly one machine bound (soleActiveBinding). The
 * PreToolUse gate (enforce-phase-tools) still uses only that sole-active rule,
 * so it stands down in contended sessions.
 *
 * Binding liveness (SESSION-activity TTL, not per-agent liveness): a
 * binding is normally released by SubagentStop, but a gated subagent that
 * dies without the hook firing must not gate the session forever. Each
 * binding line carries its bind stamp; the binding file's mtime is the
 * activity anchor, refreshed (refreshBindingActivity) on EVERY tool call
 * the gate or recorder sees for the session — the anchor is one per session
 * file, not per agent, so any session activity (including the parent's) keeps every
 * binding fresh. A dead subagent's binding therefore expires only once the
 * whole session has been idle past SILENCE_HORIZON_MS — the same TTL
 * the SessionStart sweep uses — after which readBindings treats it as
 * absent and it is reaped under the binding lock.
 *
 * Bind/unbind are read-modify-write on the binding file and take the same
 * per-session lock the .active cleanup uses — callers must NOT hold that
 * lock when calling them.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { subagentDir } from "../config";
import {
  describeAgentLiveness,
  isClaudeCodeAgentId,
  judgeAgentLiveness,
  lastTranscriptRecord,
  parseHostIdentity,
  renderHostIdentity,
  type AgentEvidence,
  type AgentLiveness,
  SILENCE_HORIZON_MS,
  type GoneReason,
  type HostIdentity,
  type HostProcessObservation,
  type SessionSilence,
  type TranscriptObservation,
} from "../core/roster-liveness";
import type { GraphAgent, UnjudgeableEvidence } from "../core/reservation-liveness";
import { graphActivityOf, type GraphActivity, type GraphRosterObservation } from "../core/graph-activity";
import { describeCause } from "../utils/describe-cause";
import { match } from "ts-pattern";
import { observeHostProcess } from "./host-process";
import { parseSessionId } from "./evidence";
import { claudeConfigDir } from "../utils/claude-config-dir";
import { withLock } from "../utils/lock";
import { parseMachineJson } from "./parse-machine";
import {
  admitMachineDefinition,
  renderMachineRefusal,
  type MachinePinEntry,
  type MachineSource,
} from "../core/machine-integrity";
import { artifactDigestOfBytes } from "../core/digest";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import {
  type AgentId,
  type AgentType,
  type MachineBinding,
  type MachineBindingAuthority,
  type MachineBindingRelease,
  type PersistedBinding,
  type SessionFileSuffix,
  type SessionId,
  type CallStartEntry,
  CALL_START_CAP,
  CALL_START_SUFFIX,
  SESSION_SUFFIXES,
  TASK_GRAPH_POINTER_SUFFIX,
  callStartOf,
  epochOf,
  parseCallStartEntries,
  pruneCallStarts,
  formatBindingLine,
  isBindingFresh,
  parseAgentId,
  parseAgentType,
  parseBindingLine,
  parseReportedAgentId,
  parseEvidenceLine,
  resolveSoleActiveBinding,
} from "./evidence";
import type { Epoch, Evidence, EvidenceRecord, MachineDef } from "./types";
import { parseCanonicalTaskGraphPointer } from "./task-graph-pointer";
import {
  rosterTaskGraphScope,
  type RosterObservation,
  type TaskGraphPointerObservation,
} from "../core/roster-task-graph-scope";

/**
 * The single path-construction boundary for session files. It takes the
 * BRANDED SessionId, whose sole producer (parseSessionId) already refused
 * separators, `..` traversal, and whitespace — so an id that reaches here
 * cannot address files outside SUBAGENT_DIR. The old runtime throw for an
 * unvalidated id is now unreachable-by-type: every caller parses hook input
 * at its own boundary (fail-closed there) and threads SessionId inward.
 */
function sessionFilePath(sessionId: SessionId, suffix: string): string {
  return `${subagentDir()}/${sessionId}${suffix}`;
}

export const ledgerPath = (sessionId: SessionId): string =>
  sessionFilePath(sessionId, ".evidence.jsonl");

export const machineBindingPath = (sessionId: SessionId): string =>
  sessionFilePath(sessionId, ".machine");

const activeFlagPath = (sessionId: SessionId): string => sessionFilePath(sessionId, ".active");

const bindingLock = (sessionId: SessionId): string => sessionFilePath(sessionId, ".cleanup");

/**
 * Session-scoped path for callers OUTSIDE this module (task-graph pointer,
 * active-flag reads). Takes the BRANDED SessionId so raw hook input must go
 * through parseSessionId first — callers fail closed (loudly) on a parse
 * failure instead of interpolating an unvalidated id into SUBAGENT_DIR.
 * Reuses sessionFilePath so the throwing parse boundary stays singular
 * (it cannot throw for a branded id).
 */
export function sessionScopedPath(sessionId: SessionId, suffix: SessionFileSuffix): string {
  return sessionFilePath(sessionId, suffix);
}

/**
 * Full-file rewrite via temp-file + rename in the SAME directory: readers
 * take no lock, so an in-place writeFileSync could expose a torn (partial)
 * file mid-write. rename(2) is atomic on the same filesystem — a reader
 * sees the old content or the new, never a prefix. Appends preserve the
 * append-only intent through appendFileSync; a torn ledger tail is corruption
 * and readEvidence rejects the complete ledger rather than using a prefix.
 */
function rewriteFileAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/** Read an optional file's bytes without collapsing access/path failures into absence. */
function readOptionalFile(path: string, label: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Read an optional text file without collapsing access/path failures into absence. */
function readOptionalTextFile(path: string, label: string): string | null {
  return readOptionalFile(path, label)?.toString("utf-8") ?? null;
}

// --- Bindings ---

/** Whether this invocation minted the capability or merely observed its exact owner. */
export type CapabilityAcquisition = "created" | "already-owned";

/** One raw binding-file line classified for liveness decisions. */
type ClassifiedLine =
  | { readonly kind: "fresh"; readonly raw: string; readonly persisted: PersistedBinding }
  | { readonly kind: "stale"; readonly raw: string; readonly persisted: PersistedBinding }
  | { readonly kind: "malformed"; readonly raw: string };

/**
 * Read + classify every line of the binding file against the liveness TTL.
 * The activity anchor is the file's mtime (touched by refreshBindingActivity
 * on gate/recorder activity); the bind stamp is the lower bound.
 */
function classifyBindingLines(sessionId: SessionId, nowMs: number): ClassifiedLine[] {
  const path = machineBindingPath(sessionId);
  try {
    const anchorMs = statSync(path).mtimeMs;
    return readFileSync(path, "utf-8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((raw): ClassifiedLine => {
        const persisted = parseBindingLine(raw);
        if (persisted === null) return { kind: "malformed", raw };
        return isBindingFresh({ boundAtMs: persisted.boundAtMs, anchorMs, nowMs, ttlMs: SILENCE_HORIZON_MS })
          ? { kind: "fresh", raw, persisted }
          : { kind: "stale", raw, persisted };
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(
      `cannot read machine binding file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function projectBindingAuthority(sessionId: SessionId, nowMs: number): MachineBindingAuthority {
  const lines = classifyBindingLines(sessionId, nowMs);
  const malformed = lines.filter((line) => line.kind === "malformed").length;
  if (malformed > 0) {
    process.stderr.write(`readBindings: skipped ${malformed} malformed binding line(s) for ${sessionId}\n`);
  }
  const stale = lines.filter((line) => line.kind === "stale").length;
  if (stale > 0) {
    process.stderr.write(`readBindings: ignored ${stale} stale binding(s) for ${sessionId} (no activity within TTL)\n`);
  }
  return Object.freeze({
    kind: malformed > 0 ? "corrupt" : "parsed",
    bindings: Object.freeze(lines.flatMap((line) => line.kind === "fresh" ? [line.persisted.binding] : [])),
  });
}

/**
 * Parse the binding file for diagnostics and liveness maintenance. Malformed
 * rows remain on disk and are omitted from this projection; authority callers
 * use the projection's explicit corruption fact and fail closed.
 *
 * Bindings whose last activity exceeds the TTL are treated as ABSENT (their
 * subagent plausibly died without SubagentStop) — refreshBindingActivity reaps
 * them.
 */
export function readBindings(sessionId: SessionId, nowMs: number = Date.now()): readonly MachineBinding[] {
  return projectBindingAuthority(sessionId, nowMs).bindings;
}

/** Parse persisted binding authority without collapsing malformed rows. */
export function readBindingAuthority(
  sessionId: SessionId,
  nowMs: number = Date.now(),
): MachineBindingAuthority {
  return projectBindingAuthority(sessionId, nowMs);
}

/**
 * One roster entry. A line is `<agentId>`, `<agentId>\t<agentType>` or
 * `<agentId>\t<agentType or empty>\thost:<pid>:<start>`; the type column is
 * optional because not every producer knows the type (Pi's write-grant
 * children mark the roster with a `pi-grant-` id and no type) and because
 * rosters written before the column existed must keep parsing. The host
 * column (ADR-0123) names the process that wrote the entry, for harnesses
 * whose liveness the engine can read only from that process (Pi); readers
 * from before it read column 0, or columns 0 and 1, and are unaffected.
 */
export type ActiveAgent = Readonly<{ agentId: AgentId; agentType: AgentType | null }>;

/** A roster entry with the host its line records, null when it records none. */
type RosterEntry = ActiveAgent & Readonly<{ host: HostIdentity | null }>;

/**
 * The roster's lines as their writers wrote them: NUL bytes dropped, blanks
 * skipped. NUL is never part of a roster line, but a damaged roster has been
 * observed with a run of NULs where an earlier line stood, glued to the front
 * of the next line. Read raw, that line parses as a placeholder id, which no
 * liveness rule judges and no SubagentStop removal ever matches, so it vetoes
 * quiescence forever. Every reader and writer of the roster goes through this
 * one codec, so the damaged line reads, matches and is removed as the line
 * its agent wrote, and the next rewrite persists it clean.
 */
const rosterLines = (content: string): readonly string[] =>
  content
    .split("\n")
    .map((line) => line.replaceAll("\u0000", "").trim())
    .filter((line) => line !== "");

/** Column 0 of a roster line — the identity every existing reader means. */
const rosterLineAgentId = (line: string): AgentId => rosterAgentId(line.split("\t")[0].trim());

function readRosterEntries(sessionId: SessionId): RosterEntry[] {
  const path = activeFlagPath(sessionId);
  const content = readOptionalTextFile(path, "active roster");
  if (content === null) return [];
  return rosterLines(content)
    .map((line) => {
      const [, rawType, rawHost] = line.split("\t");
      const trimmedType = rawType?.trim() ?? "";
      return Object.freeze({
        // Re-parse through the SAME producer that wrote the roster
        // (rosterAgentId), so the read-back carries the AgentId brand instead
        // of a raw string and the sole-active comparison in
        // resolveSoleActiveBinding stays brand-to-brand. Mapping (not
        // dropping) preserves the count: rosterAgentId is total and idempotent
        // on already-written lines, so a corrupt line can never silently
        // shrink the roster into a false 2→1 attribution.
        agentId: rosterLineAgentId(line),
        // An absent or unparseable type is null, never a guess: callers that
        // authorize on type must fall back rather than trust a repaired value.
        agentType: trimmedType === "" ? null : parseAgentType(trimmedType),
        // A host column that does not parse names no process: the entry is
        // judged as if it had none, never by a guessed pid.
        host: rawHost === undefined ? null : parseHostIdentity(rawHost.trim()),
      });
    });
}

function readActiveAgentEntries(sessionId: SessionId): ActiveAgent[] {
  return readRosterEntries(sessionId).map(({ agentId, agentType }) => Object.freeze({ agentId, agentType }));
}

/**
 * Active agents with the role each is serving.
 *
 * The roster's original job was to COUNT agents, so it stored identity alone.
 * Authorization needs the ROLE: on Claude Code `agent_id` is an opaque handle
 * (`a339f6fd51d78b179`), which no set of agent-type names can ever match.
 */
export function readActiveAgentRoles(sessionId: SessionId): readonly ActiveAgent[] {
  return Object.freeze(readActiveAgentEntries(sessionId));
}

/** The roster's identity column — what attribution counts and compares. */
export function readActiveRoster(sessionId: SessionId): readonly AgentId[] {
  return Object.freeze(readActiveAgentEntries(sessionId).map(({ agentId }) => agentId));
}

/** How much of a transcript's end is read to find its last record. */
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/**
 * The whole lines at the end of a transcript: its last `TRANSCRIPT_TAIL_BYTES`,
 * without the partial first line when the read started mid-file.
 */
function transcriptTail(path: string): Readonly<{ wholeLines: string; mtimeMs: number }> {
  const fd = openSync(path, "r");
  try {
    const { size, mtimeMs } = fstatSync(fd);
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString("utf-8");
    return { wholeLines: start === 0 ? text : text.slice(text.indexOf("\n") + 1), mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/**
 * What a Claude Code subagent's transcript shows, looked for under ANY project
 * of the configuration directory: session ids are unique, so the session's
 * directory names it wherever the session started, and a helper running in
 * another checkout (a worktree) cannot misjudge it through the wrong project
 * slug. A present transcript reports its last record's kind and how long it
 * has been unchanged. `unknown` when the projects directory is missing (not a
 * Claude Code configuration) or a read fails: what cannot be proven never is.
 */
function observeAgentTranscript(sessionId: SessionId, agentId: AgentId, nowMs: number): TranscriptObservation {
  const root = resolve(claudeConfigDir(), "projects");
  let projects: readonly string[];
  try {
    projects = readdirSync(root);
  } catch {
    return { kind: "unknown" };
  }
  for (const project of projects) {
    try {
      const { wholeLines, mtimeMs } = transcriptTail(resolve(root, project, sessionId, "subagents", `agent-${agentId}.jsonl`));
      return { kind: "present", lastRecord: lastTranscriptRecord(wholeLines), idleMs: nowMs - mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "unknown" };
    }
  }
  return { kind: "absent" };
}

/** Everything the shell reads to judge one roster entry, injectable for tests. */
export type AgentEvidenceObservers = Readonly<{
  transcript: (session: SessionId, agentId: AgentId, nowMs: number) => TranscriptObservation;
  host: (host: HostIdentity) => HostProcessObservation;
}>;

const LIVE_OBSERVERS: AgentEvidenceObservers = Object.freeze({
  transcript: observeAgentTranscript,
  host: observeHostProcess,
});

/**
 * How long the session has written none of its tracking files: the heartbeat
 * of last resort for an entry whose own harness leaves no evidence the engine
 * can read. Infinite when none exists: only ENOENT proves a file absent. Any
 * other failure to stat one makes the silence `unobservable`, never infinite,
 * so an unreadable heartbeat can never release an entry as silent.
 */
function sessionSilence(session: SessionId, nowMs: number): SessionSilence {
  let newest = Number.NEGATIVE_INFINITY;
  for (const suffix of SESSION_SUFFIXES) {
    const file = sessionFilePath(session, suffix);
    try {
      newest = Math.max(newest, statSync(file).mtimeMs);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        return Object.freeze({ kind: "unobservable", reason: `cannot stat ${file} (${describeCause(cause)})` });
      }
    }
  }
  return Object.freeze({ kind: "silent", ms: nowMs - newest });
}

/** The clocks one roster's entries are judged by. */
type RosterClocks = Readonly<{ enrolledForMs: number; silence: SessionSilence; nowMs: number }>;

/** The evidence for one entry, chosen by the harness its line shows: a host column, a Claude Code id, or neither. */
function agentEvidenceOf(
  session: SessionId,
  entry: RosterEntry,
  clocks: RosterClocks,
  observers: AgentEvidenceObservers,
): AgentEvidence {
  if (entry.host !== null) {
    return { kind: "hosted", host: entry.host, process: observers.host(entry.host), silence: clocks.silence };
  }
  if (isClaudeCodeAgentId(entry.agentId)) {
    return {
      kind: "claude-code",
      transcript: observers.transcript(session, entry.agentId, clocks.nowMs),
      enrolledForMs: clocks.enrolledForMs,
      silence: clocks.silence,
    };
  }
  return { kind: "unrecognised", silence: clocks.silence };
}

/** One roster entry with what the engine can prove about its agent. */
type JudgedRosterEntry = ActiveAgent & Readonly<{ liveness: AgentLiveness }>;

/**
 * One roster, judged: every entry with its Agent Liveness, or why none is.
 * `absent` and `empty` rosters hold nothing; an `unreadable` one (its age or
 * entries cannot be read) may hold anything, and says why.
 */
type RosterJudgment =
  | Readonly<{ kind: "judged"; entries: readonly JudgedRosterEntry[] }>
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

const ROSTER_EMPTY: RosterJudgment = Object.freeze({ kind: "empty" });
const ROSTER_ABSENT: RosterJudgment = Object.freeze({ kind: "absent" });

/** Every entry of `session`'s roster, judged (core/roster-liveness.ts). No side effect: the callers that act on a judgment say so. */
function judgeRoster(session: SessionId, nowMs: number, observers: AgentEvidenceObservers): RosterJudgment {
  let enrolledForMs: number;
  let roster: readonly RosterEntry[];
  try {
    enrolledForMs = nowMs - statSync(activeFlagPath(session)).mtimeMs;
    roster = readRosterEntries(session);
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT"
      ? ROSTER_ABSENT
      : Object.freeze({ kind: "unreadable", reason: describeCause(cause) });
  }
  if (roster.length === 0) return ROSTER_EMPTY;
  const clocks: RosterClocks = { enrolledForMs, silence: sessionSilence(session, nowMs), nowMs };
  return Object.freeze({
    kind: "judged",
    entries: Object.freeze(roster.map((entry) => Object.freeze({
      agentId: entry.agentId,
      agentType: entry.agentType,
      liveness: judgeAgentLiveness(agentEvidenceOf(session, entry, clocks, observers)),
    }))),
  });
}

/**
 * The Agent Liveness of an agent named by its Implementation Binding: its
 * roster entry's judgment while the roster holds it, otherwise its own Claude
 * Code evidence (an agent whose SubagentStop removed its entry is judged by
 * its transcript alone, which then ends it).
 */
export function judgeClaimant(
  session: SessionId,
  agentId: AgentId,
  nowMs: number,
  observers: AgentEvidenceObservers = LIVE_OBSERVERS,
): AgentLiveness {
  const roster = judgeRoster(session, nowMs, observers);
  const onRoster = roster.kind === "judged" ? roster.entries.find((entry) => entry.agentId === agentId) : undefined;
  if (onRoster !== undefined) return onRoster.liveness;
  const silence = sessionSilence(session, nowMs);
  return judgeAgentLiveness(isClaudeCodeAgentId(agentId)
    // Off the roster, its SubagentStart is long past: enrolment is no clock.
    ? { kind: "claude-code", transcript: observers.transcript(session, agentId, nowMs), enrolledForMs: Number.POSITIVE_INFINITY, silence }
    : { kind: "unrecognised", silence });
}

/** A roster entry with no running agent behind it, and why. */
export type DeadRosterEntry = Readonly<{ agentId: AgentId; reason: GoneReason }>;

/**
 * The roster entries of `rawSession` proven gone (core/roster-liveness.ts:
 * never started, aborted, stopped, interrupted, host exited, or silent past
 * the horizon), and whether that is every entry. Null when nothing is
 * judged: the session id does not parse, the roster is empty or absent, or
 * its age or entries cannot be read (named on stderr, since that keeps a dead
 * entry in place). No other side effect: the callers that act on it say so.
 */
export function deadRosterEntries(
  rawSession: string,
  nowMs: number,
  observers: Partial<AgentEvidenceObservers> = {},
): Readonly<{ entries: readonly DeadRosterEntry[]; all: boolean }> | null {
  const session = parseSessionId(rawSession);
  if (session === null) return null;
  const roster = judgeRoster(session, nowMs, { ...LIVE_OBSERVERS, ...observers });
  if (roster.kind === "unreadable") process.stderr.write(`loom: cannot judge the roster of ${session}: ${roster.reason}\n`);
  if (roster.kind !== "judged") return null;
  const dead = roster.entries.flatMap(({ agentId, liveness }): DeadRosterEntry[] =>
    liveness.kind === "gone" ? [Object.freeze({ agentId, reason: liveness.reason })] : []);
  return Object.freeze({ entries: Object.freeze(dead), all: dead.length === roster.entries.length });
}

/** `a1 (never-started), a2 (aborted)`: dead entries as stderr names them. */
const describeDeadEntries = (entries: readonly DeadRosterEntry[]): string =>
  entries.map(({ agentId, reason }) => `${agentId} (${reason})`).join(", ");

/** Number of agents currently on the session's `.active` roster. */
export function countActiveAgents(sessionId: SessionId): number {
  return readActiveRoster(sessionId).length;
}

/**
 * Which agents serve THIS TASK GRAPH, each judged?
 *
 * SUBAGENT_DIR is global and shared by every project on the machine, while a
 * reservation belongs to one task graph. A project-blind answer therefore lets
 * a live agent in project A veto reservation recovery in project B — and lets
 * any stray `.active` file veto it everywhere, forever. Scope the question with
 * the `<session>.task_graph` pointer mark-subagent-active already writes.
 *
 * Per roster, by the pointer beside it (`rosterTaskGraphScope`, the pure rule):
 *   - resolves to THIS graph  → its entries serve this graph
 *   - resolves elsewhere      → not ours
 *   - absent (ENOENT)         → not ours; "bound to no graph" is a real answer,
 *                               which is what stops stray rosters vetoing
 *   - malformed or unreadable → typed `unavailable` observation
 *
 * An empty roster is idle and needs no pointer. A roster that cannot be
 * stat'ed is set aside only when its pointer names another graph, so a broken
 * roster of another project never degrades this one's answer; with no pointer
 * or with this graph's, it may be serving this graph and is `unavailable`.
 *
 * The ENOENT-vs-error split is load-bearing: absence is evidence, failure is
 * not. Every entry of a roster serving this graph is reported with its Agent
 * Liveness, so a dead entry of any harness (loom#227) is reported `gone`
 * instead of counted, and a bound roster that cannot be judged (its session
 * id does not parse, or its age or entries cannot be read) is reported as
 * `UnjudgeableEvidence` naming the file and the failure, never dropped and
 * never dressed as an agent.
 */

const OCCUPIED: RosterObservation = Object.freeze({ kind: "occupied" });
const NO_POINTER: TaskGraphPointerObservation = Object.freeze({ kind: "absent" });

/** A non-empty roster's stat, or null for an empty or vanished one: idle whatever graph it serves. */
function observeRoster(name: string): RosterObservation | null {
  try {
    return statSync(`${subagentDir()}/${name}`).size === 0 ? null : OCCUPIED;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : Object.freeze({ kind: "unstatable", reason: describeCause(cause) });
  }
}

/** The session's `<session>.task_graph` pointer, read and parsed. */
function observeTaskGraphPointer(session: string): TaskGraphPointerObservation {
  let text: string;
  try {
    text = readFileSync(`${subagentDir()}/${session}${TASK_GRAPH_POINTER_SUFFIX}`, "utf-8");
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT"
      ? NO_POINTER
      : Object.freeze({ kind: "unreadable", reason: describeCause(cause) });
  }
  const parsed = parseCanonicalTaskGraphPointer(text);
  return parsed.ok
    ? Object.freeze({ kind: "names", path: parsed.value })
    : Object.freeze({ kind: "malformed", error: parsed.error });
}

/** The file of a session's roster, as diagnostics name it. */
const rosterFileOf = (session: string): string => `${subagentDir()}/${session}.active`;

type GraphRoster = Readonly<{ agents: readonly GraphAgent[]; unjudgeable: readonly UnjudgeableEvidence[] }>;

const unjudgeableRoster = (session: string, reason: string): GraphRoster =>
  Object.freeze({ agents: [], unjudgeable: [Object.freeze({ kind: "roster", path: rosterFileOf(session), reason })] });

/** The judged entries of a non-empty roster bound to the graph, or the roster as unjudgeable evidence. */
function judgeGraphRoster(rawSession: string, nowMs: number, observers: AgentEvidenceObservers): GraphRoster {
  const session = parseSessionId(rawSession);
  if (session === null) return unjudgeableRoster(rawSession, "its session id does not parse");
  const roster = judgeRoster(session, nowMs, observers);
  return match(roster)
    .with({ kind: "judged" }, ({ entries }): GraphRoster => Object.freeze({
      agents: entries.map(({ agentId, agentType, liveness }) => Object.freeze({ sessionId: session, agentId, agentType, liveness })),
      unjudgeable: [],
    }))
    .with({ kind: "empty" }, { kind: "absent" }, (): GraphRoster => Object.freeze({ agents: [], unjudgeable: [] }))
    .with({ kind: "unreadable" }, ({ reason }) => unjudgeableRoster(session, reason))
    .exhaustive();
}

/** Every agent on a roster bound to `taskGraphPath`, judged. */
export function observeGraphRosterAgents(
  taskGraphPath: string,
  nowMs: number = Date.now(),
  observers: AgentEvidenceObservers = LIVE_OBSERVERS,
): GraphRosterObservation {
  const wanted = resolve(taskGraphPath);
  let entries: readonly string[];
  try {
    entries = readdirSync(subagentDir());
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return Object.freeze({ kind: "observed", agents: Object.freeze([]), unjudgeable: Object.freeze([]) });
    }
    return Object.freeze({ kind: "unavailable", reason: `cannot read ${subagentDir()} (${describeCause(cause)})` });
  }
  const agents: GraphAgent[] = [];
  const unjudgeable: UnjudgeableEvidence[] = [];
  for (const name of entries.filter((entry) => entry.endsWith(".active"))) {
    const session = name.slice(0, -".active".length);
    const roster = observeRoster(name);
    if (roster === null) continue;
    const scope = rosterTaskGraphScope(session, name, roster, observeTaskGraphPointer(session), wanted);
    if (scope.kind === "unavailable") return scope;
    if (scope.kind === "this-task-graph") {
      const judged = judgeGraphRoster(session, nowMs, observers);
      agents.push(...judged.agents);
      unjudgeable.push(...judged.unjudgeable);
    }
  }
  return Object.freeze({ kind: "observed", agents: Object.freeze(agents), unjudgeable: Object.freeze(unjudgeable) });
}

/** `a1 of s: gone (aborted); a2 of s: live (...)`: judged agents as diagnostics name them. */
const describeGraphAgents = (agents: readonly GraphAgent[]): string =>
  agents.map(({ sessionId, agentId, liveness }) => `${agentId} of ${sessionId}: ${describeAgentLiveness(liveness)}`).join("; ");

/**
 * Whether this graph is quiescent, or what holds it, from ONE observation of
 * its rosters (core/graph-activity.ts): the one quiescence probe, so a refusal
 * and the holders it names never come from two different looks. Entries
 * proven gone are named on stderr and ignored; rosters that cannot be
 * observed hold the graph (fail closed), also said on stderr.
 */
export function observeGraphActivity(
  taskGraphPath: string,
  nowMs: number = Date.now(),
  observers: AgentEvidenceObservers = LIVE_OBSERVERS,
): GraphActivity {
  const observed = observeGraphRosterAgents(taskGraphPath, nowMs, observers);
  if (observed.kind === "unavailable") {
    const assumption = observed.reason.startsWith("malformed task-graph pointer")
      ? "assuming it serves this graph"
      : "assuming a subagent is active";
    process.stderr.write(`loom: ${observed.reason} — ${assumption} (fail closed)\n`);
  } else {
    const gone = observed.agents.filter(({ liveness }) => liveness.kind === "gone");
    if (gone.length > 0) process.stderr.write(`loom: ignoring dead roster entries: ${describeGraphAgents(gone)}\n`);
  }
  return graphActivityOf(observed, rosterFileOf);
}

/**
 * The binding evidence may be attributed to, or null when valid evidence
 * proves attribution impossible. The decision itself is the pure
 * resolveSoleActiveBinding (evidence.ts) — exactly one fresh binding AND a
 * roster of exactly the bound agent; contention or a leaked binding over an
 * empty/foreign roster stands down. Corrupt persisted authority is neither
 * case and throws so gate boundaries fail closed instead of treating it as
 * benign contention. This adapter only supplies the files.
 */
export function soleActiveBinding(sessionId: SessionId, nowMs: number = Date.now()): MachineBinding | null {
  const authority = projectBindingAuthority(sessionId, nowMs);
  if (authority.kind === "corrupt") {
    throw new Error(`machine binding authority for ${sessionId} contains malformed rows`);
  }
  return resolveSoleActiveBinding(authority.bindings, readActiveRoster(sessionId));
}

/**
 * Settle binding liveness for a session (locked): reap stale binding lines
 * — deleting the file when nothing else remains — and, when fresh bindings
 * survive, touch the file's mtime so their activity anchor advances. The
 * gate and the recorder call this on every tool call they see for the
 * session; the anchor is one mtime per session file, so this is SESSION-activity
 * liveness: any activity (the parent's included) keeps every binding
 * fresh, and a dead subagent's binding expires only after the whole
 * session idles past SILENCE_HORIZON_MS. Malformed lines are preserved:
 * they are the fail-closed evidence of a corrupt binding file, never
 * silently laundered away by a reap.
 */
export async function refreshBindingActivity(sessionId: SessionId, nowMs: number = Date.now()): Promise<void> {
  const path = machineBindingPath(sessionId);
  try {
    statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(
      `cannot inspect machine binding file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await withLock(bindingLock(sessionId), () => {
    const lines = classifyBindingLines(sessionId, nowMs);
    const stale = lines.filter((l) => l.kind === "stale");
    const kept = lines.filter((l) => l.kind !== "stale");
    if (stale.length > 0) {
      process.stderr.write(
        `refreshBindingActivity: reaped ${stale.length} stale binding(s) for ${sessionId}\n`,
      );
      if (kept.length === 0) {
        unlinkSync(path);
        return;
      }
      rewriteFileAtomic(path, kept.map((l) => l.raw).join("\n") + "\n");
    }
    if (kept.some((l) => l.kind === "fresh")) {
      const anchor = new Date(nowMs);
      utimesSync(path, anchor, anchor);
    }
  });
}

/**
 * Roster identity for a raw agent_id, INCLUDING ids the bind boundary
 * rejects. The machine binding must refuse an id with reserved characters —
 * but the `.active` roster exists to COUNT agents (soleActiveBinding), and
 * an agent missing from it runs invisibly: alongside one validly-bound
 * agent the roster still counts 1, so the rogue agent's tool calls
 * (including trusted TestRun evidence) get cross-credited into the bound
 * epoch. Valid ids pass through unchanged; a rejected id maps to a
 * deterministic `unparseable-<hex digest>` placeholder that itself
 * satisfies the roster line format, keeping markAgentActive /
 * removeActiveAgent symmetric for the agent's start and stop hooks.
 *
 * This is the roster LINE codec — total, idempotent on already-written lines,
 * and deliberately namespace-preserving, because it also reads back the
 * `pi-grant-` identities the write-grant flow legitimately wrote. Untrusted,
 * harness-reported ids must go through `reportedRosterAgentId` instead.
 */
export function rosterAgentId(raw: string): AgentId {
  return placeholderOnNull(raw, parseAgentId(raw));
}

/**
 * Roster identity for a HARNESS-REPORTED `agent_id` — one that arrives as hook
 * input from SubagentStart/SubagentStop and was never proved to carry anything.
 *
 * Identical to `rosterAgentId` except that the reserved write-grant namespace
 * is refused along with binding-unsafe ids. The write gate authorizes on the
 * roster's identity column, so a reported id merely SHAPED like a grant
 * identity landing there verbatim would hand out Edit/Write with no grant ever
 * consumed. The placeholder absorbs it: the agent is still COUNTED — all the
 * roster owes attribution — under an id that authorizes nothing. Start and stop
 * derive the same placeholder from the same raw id, so removal stays symmetric.
 */
export function reportedRosterAgentId(raw: string): AgentId {
  return placeholderOnNull(raw, parseReportedAgentId(raw));
}

/** Deterministic, binding-safe stand-in for an id its constructor refused. */
function placeholderOnNull(raw: string, parsed: AgentId | null): AgentId {
  if (parsed !== null) return parsed;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const placeholder = parseReportedAgentId(`unparseable-${digest}`);
  if (placeholder === null) {
    throw new Error("unreachable: hex placeholder is binding-safe by construction");
  }
  return placeholder;
}

/**
 * Append an agent to the session's `.active` roster under the SAME lock
 * cleanup takes to rewrite it — an unlocked append racing a cleanup rewrite
 * could be lost, leaving attribution counting a ghost (or missing) agent.
 * SET semantics keyed by agentId (idempotent): a duplicated SubagentStart
 * delivery must not put the same agent on the roster twice — a double entry
 * makes soleActiveBinding stand down for the rest of the run (roster count
 * 2 ≠ 1), silently disarming the recorder and the gate's evidence fold.
 */
export async function markAgentActive(
  sessionId: SessionId,
  agentId: AgentId,
  agentType: AgentType | null = null,
  host: HostIdentity | null = null,
): Promise<CapabilityAcquisition> {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  return withLock(bindingLock(sessionId), () => {
    const path = activeFlagPath(sessionId);
    const roster = readOptionalTextFile(path, "active roster");
    if (roster !== null) {
      // Identity is column 0: a re-marked agent must be recognised as a
      // duplicate whether or not the earlier line recorded a type.
      const already = rosterLines(roster).some((l) => rosterLineAgentId(l) === agentId);
      if (already) {
        process.stderr.write(
          `markAgentActive: ${agentId} already on the roster for ${sessionId} — duplicate SubagentStart ignored\n`,
        );
        return "already-owned";
      }
    }
    // Dead entries (core/roster-liveness.ts: never started, aborted, stopped,
    // interrupted, host exited, or silent past the horizon) leave first: each
    // would otherwise veto quiescence and sole-agent attribution forever.
    const dead = roster === null ? null : deadRosterEntries(sessionId, Date.now());
    for (const entry of dead?.entries ?? []) {
      removeActiveRosterEntry(path, entry.agentId);
      process.stderr.write(`markAgentActive: removed dead roster entry ${describeDeadEntries([entry])} for ${sessionId}\n`);
    }
    appendFileSync(path, `${rosterLine(agentId, agentType, host)}\n`);
    return "created";
  });
}

/**
 * One roster line. The type column is what lets PreToolUse authorize by ROLE.
 * Omitting it (unknown type) is safe but downgrades the agent to identity-only
 * authorization, which only the `pi-grant-` prefix satisfies. The host column
 * is written only by a harness whose liveness is its process (ADR-0123); its
 * type column is then present, empty when unknown.
 */
function rosterLine(agentId: AgentId, agentType: AgentType | null, host: HostIdentity | null): string {
  if (host !== null) return `${agentId}\t${agentType ?? ""}\t${renderHostIdentity(host)}`;
  return agentType === null ? agentId : `${agentId}\t${agentType}`;
}

function removeActiveRosterEntry(path: string, agentId: AgentId): void {
  // Match on column 0 so an entry that recorded a type is still removed by
  // its id alone — markAgentActive/removeActiveAgent must stay symmetric
  // across the agent's start and stop hooks. The survivors are written back
  // through the codec, so a damaged roster is persisted clean.
  const remaining = rosterLines(readFileSync(path, "utf-8")).filter((line) => rosterLineAgentId(line) !== agentId);
  if (remaining.length === 0) unlinkSync(path);
  else rewriteFileAtomic(path, remaining.join("\n") + "\n");
}

/**
 * Remove one agent from the session's `.active` roster and propagate failure.
 * Spawn admission uses this strict form when a denied Agent's role-bearing row
 * must be proven absent before the Hook returns.
 */
export async function removeActiveAgentStrict(sessionId: SessionId, agentId: AgentId): Promise<void> {
  const path = activeFlagPath(sessionId);
  await withLock(bindingLock(sessionId), () => {
    try {
      removeActiveRosterEntry(path, agentId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  });
}

/** Completion cleanup is strict so the caller can aggregate every failed capability release. */
export async function removeActiveAgent(sessionId: SessionId, agentId: AgentId): Promise<void> {
  return removeActiveAgentStrict(sessionId, agentId);
}

/**
 * Bind a machine-gated agent to the session (locked read-modify-write).
 * Takes BRANDED identity — callers must go through parseAgentId /
 * parseAgentType at the boundary, so a reserved character can never be
 * appended into the `\t`-separated binding line. Stale lines are reaped in
 * the same write.
 *
 * This bind deliberately does NOT truncate the evidence ledger. It used to,
 * whenever no fresh binding was active — but `appendEvidence` writes WITHOUT
 * the binding lock this function holds, so that delete raced every concurrent
 * writer: a parallel batch of subagents could have a sibling's already-written
 * TestRun records unlinked out from under it, and the sibling's SubagentStop
 * then judged its own epoch as having no trusted evidence. The observable
 * symptom was a task whose tests demonstrably passed being recorded
 * `untrusted-regression-pass` and blocked at the Wave Gate, while re-running
 * the SAME agent alone succeeded.
 *
 * Truncation was only ever a growth optimization, never a correctness
 * requirement: `eventsForEpoch` already makes another epoch's lines inert, and
 * the SessionStart stale sweep deletes `.evidence.jsonl` with the rest of its
 * session group (it is a `SESSION_SUFFIXES` member), so the file stays bounded
 * without a mid-session delete. Growth is therefore bounded by session
 * lifetime rather than by racing live writers.
 */
export async function bindMachineAgent(
  sessionId: SessionId,
  agentType: AgentType,
  agentId: AgentId,
  nowMs: number = Date.now(),
): Promise<CapabilityAcquisition> {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  return withLock(bindingLock(sessionId), () => {
    const lines = classifyBindingLines(sessionId, nowMs);
    const kept = lines.filter((l) => l.kind !== "stale");
    // Idempotent on (agentId, agentType): a duplicated SubagentStart must
    // not write a second binding line — two bindings make soleActiveBinding
    // stand down (contended shape), disarming the gate fail-open. The stale
    // reap and activity anchor were already settled by the classify above;
    // re-appending would ALSO re-truncate nothing (a fresh twin exists), so
    // skipping is the entire fix.
    const duplicate = kept.some(
      (l) =>
        l.kind === "fresh" &&
        l.persisted.binding.agentId === agentId &&
        l.persisted.binding.agentType === agentType,
    );
    if (duplicate) {
      process.stderr.write(
        `bindMachineAgent: ${agentId}/${agentType} already bound for ${sessionId} — duplicate SubagentStart ignored\n`,
      );
      return "already-owned";
    }
    const binding: MachineBinding = { agentId, agentType, epoch: epochOf(agentId, agentType) };
    const content =
      [...kept.map((l) => l.raw), formatBindingLine(binding, nowMs)].join("\n") + "\n";
    rewriteFileAtomic(machineBindingPath(sessionId), content);
    return "created";
  });
}

/** Remove one binding (locked). Takes BRANDED identity to match
 *  bindMachineAgent — the two adjacent id params were a compiler-invisible
 *  argument-swap hazard as raw strings. unbind only COMPARES against
 *  already-parsed bindings and rewrites from them; an unparseable id could
 *  never have been bound, so the caller (cleanup-subagent-flag) simply skips
 *  the call when parseAgentId/parseAgentType return null — preserving the
 *  original harmless no-op. Stale lines are reaped in the same rewrite;
 *  MALFORMED lines are preserved (mirroring refreshBindingActivity and
 *  bindMachineAgent) — they are the fail-closed evidence of a corrupt binding
 *  file, and while any remain the file must survive so the gate's
 *  file-present-but-zero-bindings check still fires. Non-ENOENT failures are
 *  thrown so the cleanup caller can surface a leaked binding. */
export async function unbindMachineAgent(
  sessionId: SessionId,
  agentType: AgentType,
  agentId: AgentId,
  nowMs: number = Date.now(),
): Promise<MachineBindingRelease> {
  const path = machineBindingPath(sessionId);
  return withLock(bindingLock(sessionId), () => {
    try {
      const lines = classifyBindingLines(sessionId, nowMs);
      const released = lines.some(
        (line) => line.kind === "fresh" &&
          line.persisted.binding.agentId === agentId &&
          line.persisted.binding.agentType === agentType,
      );
      const remaining = lines.filter(
        (line) =>
          line.kind === "malformed" ||
          (line.kind === "fresh" &&
            !(line.persisted.binding.agentId === agentId && line.persisted.binding.agentType === agentType)),
      );
      if (remaining.length === 0) {
        unlinkSync(path);
      } else {
        rewriteFileAtomic(path, remaining.map((line) => line.raw).join("\n") + "\n");
      }
      return released ? "released" : "not-owned";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "not-owned";
      throw new Error(
        `unbindMachineAgent failed for ${agentId}/${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  });
}

// --- Ledger IO ---

export function appendEvidence(
  sessionId: SessionId,
  epoch: Epoch,
  events: readonly Evidence[],
  callId?: string,
): void {
  if (events.length === 0) return;
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  const lines =
    events
      .map((event) =>
        JSON.stringify(callId !== undefined ? { epoch, event, callId } : { epoch, event }),
      )
      .join("\n") + "\n";
  appendFileSync(ledgerPath(sessionId), lines);
}

// --- Call-start stamps ---

const callStartPath = (sessionId: SessionId): string =>
  sessionFilePath(sessionId, CALL_START_SUFFIX);

/**
 * Stamp the START of one tool call (PreToolUse), locked read-modify-write
 * under the session's binding lock (concurrent PreToolUse deliveries would
 * otherwise lose stamps to a torn rewrite). The wire format is an explicit
 * recency-ordered ARRAY (oldest first): any prior entry for the id is
 * removed and the new stamp appended, and pruneCallStarts keeps only the
 * CALL_START_CAP most-recent entries by slicing. A corrupt stamp file —
 * including the pre-array Record shape — is replaced (loudly); its stale
 * contents could only ever REJECT artifacts, so starting fresh is the
 * honest recovery.
 */
export async function recordCallStart(
  sessionId: SessionId,
  toolUseId: string,
  startMs: number,
): Promise<void> {
  mkdirSync(subagentDir(), { recursive: true, mode: 0o700 });
  await withLock(bindingLock(sessionId), () => {
    const path = callStartPath(sessionId);
    let current: readonly CallStartEntry[] = [];
    const raw = readOptionalTextFile(path, "call-start file");
    if (raw !== null) {
      const parsed = parseCallStartEntries(raw);
      if (parsed === null) {
        process.stderr.write(
          `recordCallStart: corrupt call-start file for ${sessionId} — starting a fresh stamp list\n`,
        );
      } else {
        current = parsed;
      }
    }
    const reinserted: CallStartEntry[] = [
      ...current.filter((e) => e.id !== toolUseId),
      { id: toolUseId, startMs },
    ];
    rewriteFileAtomic(path, JSON.stringify(pruneCallStarts(reinserted, CALL_START_CAP)));
  });
}

/**
 * The call-start stamp for one tool call, or null when none exists (no
 * stamp file, unknown/pruned toolUseId, or a corrupt file — logged). The
 * consumer (report freshness) fails CLOSED on null: disk artifacts cannot
 * vouch without proof they postdate the call.
 */
export function callStartFor(sessionId: SessionId, toolUseId: string): number | null {
  const path = callStartPath(sessionId);
  try {
    const entries = parseCallStartEntries(readFileSync(path, "utf-8"));
    if (entries === null) {
      process.stderr.write(
        `callStartFor: corrupt call-start file for ${sessionId} — treating as unstamped (fail closed)\n`,
      );
      return null;
    }
    return callStartOf(entries, toolUseId);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    process.stderr.write(
      `callStartFor: cannot read call-start file ${path}: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return null;
  }
}

/**
 * One read of a session's evidence ledger. An absent ledger is its own
 * outcome, not an empty one: a reader that must refuse a missing ledger
 * cannot tell the two apart from records alone. `refused` covers an
 * unreadable path and any corrupt line — the whole ledger is refused rather
 * than read as a prefix.
 */
export type EvidenceLedgerRead =
  | { readonly kind: "absent"; readonly path: string }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "records"; readonly records: readonly EvidenceRecord[] };

export function readEvidenceLedger(sessionId: SessionId): EvidenceLedgerRead {
  const path = ledgerPath(sessionId);
  let content: string | null;
  try {
    content = readOptionalTextFile(path, "evidence ledger");
  } catch (error) {
    return { kind: "refused", message: error instanceof Error ? error.message : String(error) };
  }
  if (content === null) return { kind: "absent", path };
  const parsed = content
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map(parseEvidenceLine);
  const corrupt = parsed.flatMap((result, index) =>
    result.ok ? [] : [`line ${index + 1}: ${result.error}`]);
  if (corrupt.length > 0) {
    return { kind: "refused", message: `evidence ledger ${path} is corrupt; refusing partial evidence: ${corrupt.join("; ")}` };
  }
  return { kind: "records", records: parsed.flatMap((result) => (result.ok ? [result.value] : [])) };
}

/** The ledger's records, an absent ledger reading as none; a refused ledger throws. */
export function readEvidence(sessionId: SessionId): readonly EvidenceRecord[] {
  const read = readEvidenceLedger(sessionId);
  switch (read.kind) {
    case "absent":
      return [];
    case "refused":
      throw new Error(read.message);
    case "records":
      return read.records;
  }
}

// --- Machine registry (definitions shipped with the plugin) ---

/**
 * Path of an agent type's machine definition. Takes the BRANDED AgentType:
 * parseAgentType refuses `/`, `\`, whitespace, and `..`, so an unvalidated
 * agent_type from hook input can never address a machine file outside
 * machinesDir (a traversal-substituted permissive machine would defeat the
 * gate).
 */
export function machineDefPath(machinesDir: string, agentType: AgentType): string {
  return `${machinesDir}/${agentType}${MACHINE_DEFINITION_SUFFIX}`;
}

/** The file-name suffix of a machine definition: `<agent-type>.machine.json`. */
const MACHINE_DEFINITION_SUFFIX = ".machine.json";

export type LoadedMachine =
  | { readonly kind: "none" }
  | { readonly kind: "machine"; readonly machine: MachineDef }
  | { readonly kind: "invalid"; readonly error: string };

/**
 * Load the machine for an agent type (branded — parse at the boundary, see
 * machineDefPath). Returns "none" when the agent has no machine (gating is
 * opt-in per agent). A machine file that exists but fails to parse is an
 * error the caller must surface — never ignore.
 *
 * From the shipped directory the pins decide (ADR-0076, `admitMachineDefinition`):
 * a definition whose bytes differ from its pin, a file with no pin, and a
 * pinned agent whose file is gone all load as `invalid`, so the agent still
 * binds and its gate fails closed. The bytes the pins admitted are the bytes
 * parsed; the file is read once.
 */
export function loadMachine(source: MachineSource, agentType: AgentType): LoadedMachine {
  const path = machineDefPath(source.directory, agentType);
  let bytes: Buffer | null;
  try {
    bytes = readOptionalFile(path, "machine definition");
  } catch (error) {
    return { kind: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
  const admission = admitMachineDefinition(source.trust, agentType, bytes);
  if (admission.kind === "ungated") return { kind: "none" };
  if (admission.kind === "refused") return { kind: "invalid", error: `${path}: ${renderMachineRefusal(admission.refusal)}` };
  return parseMachineDefinition(path, agentType, admission.bytes);
}

/** Decodes like `Buffer#toString("utf-8")`: a byte-order mark is kept, so it reaches the parser as written. */
const MACHINE_TEXT = new TextDecoder("utf-8", { ignoreBOM: true });

/** A definition's bytes as a machine for `agentType`, or why they are not one. */
function parseMachineDefinition(
  path: string,
  agentType: AgentType,
  bytes: Uint8Array,
): Exclude<LoadedMachine, { kind: "none" }> {
  const parsed = parseMachineJson(MACHINE_TEXT.decode(bytes));
  if (!parsed.ok) return { kind: "invalid", error: `${path}: ${parsed.error}` };
  if (parsed.value.agent !== agentType) {
    return { kind: "invalid", error: `${path}: machine.agent "${parsed.value.agent}" does not match file name agent "${agentType}"` };
  }
  return { kind: "machine", machine: parsed.value };
}

/**
 * One pin per machine definition in `directory` (ADR-0076), for
 * `npm run pin-machines` and its drift test. A file whose name is not an agent
 * type, or whose bytes the loader would not accept as a machine for that agent
 * type, is refused: only a definition the loader would load is pinned. Each
 * file is read once, so the bytes judged are the bytes digested.
 */
export function observeMachinePins(directory: string): DomainResult<readonly MachinePinEntry[], string> {
  const entries: MachinePinEntry[] = [];
  const names = readdirSync(directory).filter((name) => name.endsWith(MACHINE_DEFINITION_SUFFIX)).sort();
  for (const name of names) {
    const agentType = parseAgentType(name.slice(0, -MACHINE_DEFINITION_SUFFIX.length));
    if (agentType === null) return failure(`${name}: the file name is not an agent type`);
    const path = machineDefPath(directory, agentType);
    const bytes = readFileSync(path);
    const definition = parseMachineDefinition(path, agentType, bytes);
    if (definition.kind === "invalid") return failure(definition.error);
    entries.push(Object.freeze({ agentType, digest: artifactDigestOfBytes(bytes) }));
  }
  return success(Object.freeze(entries));
}
