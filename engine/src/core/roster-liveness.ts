/**
 * Agent Liveness: what the engine can prove about the agent behind one
 * `.active` roster entry (loom#198 Cause 5, loom#227, loom#301; ADR-0123).
 *
 * SubagentStart writes an agent onto its session's roster and SubagentStop
 * takes it off. Several ways leave an entry behind with no agent: the harness
 * refuses or abandons a spawn after SubagentStart, the agent dies on an API
 * error, it is interrupted, it stops but its line outlives the stop, or the
 * process that wrote it exits. Each such entry blocks every quiescent
 * operation and every reservation it may serve until it is judged.
 *
 * Every entry is judged from the evidence its own harness leaves, never from
 * its id shape alone, into exactly one of three answers:
 * - `live`, with the evidence that proves it: the process that wrote the
 *   entry is running (a hosted entry: Pi writes its host process into the
 *   line), or the agent's own transcript was written within the silence
 *   horizon and does not end its run (Claude Code);
 * - `gone`, with the reason that proves it;
 * - `unknown`, with why it cannot be judged.
 *
 * Policy for `unknown`, explicit: an unknown entry holds whatever it may be
 * serving (it is never treated as gone), but only while its heartbeat is
 * fresher than {@link SILENCE_HORIZON_MS}. The heartbeat is the agent's own
 * transcript where one exists, otherwise the newest write of any of its
 * session's tracking files (every tool call of the session writes them). An
 * entry silent past the horizon is `gone` as `silent`, and a process proven
 * running is never judged by silence at all. A heartbeat that cannot be read
 * is not silence: an entry whose session silence is unobservable stays
 * `unknown` until its own evidence decides it or the heartbeat is repaired.
 *
 * Claude Code writes a subagent's transcript as soon as it starts, ends an
 * aborted agent's transcript with its API error record, ends an interrupted
 * one with the interrupt marker, and ends a finished one with the record of
 * its SubagentStop hooks. An ending proves the agent gone only once the
 * transcript has been quiet for {@link DEAD_ENTRY_GRACE_MS}: a stop hook that
 * blocks the stop, an agent resumed by a message, or a harness retry after an
 * error makes it write again. A transcript that is absent proves the agent
 * never started only once its enrolment is older than the same grace.
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { isRecord } from "./plain-record";

/** How long an ending is given to be resumed, or an enrolled agent to start, before it is judged gone. */
export const DEAD_ENTRY_GRACE_MS = 120_000;

/**
 * The one session-idle TTL: how long an agent whose liveness no process or
 * ending proves may stay silent before it is judged gone, how long the
 * SessionStart sweep keeps an idle session's tracking files, and how long a
 * machine binding stays fresh without activity (its bind stamp or binding-file
 * mtime, whichever is later). One constant, so the three can never drift
 * apart: a roster entry is released after exactly the silence that sweeps its
 * session's files.
 */
export const SILENCE_HORIZON_MS = 60 * 60_000;

/** Claude Code's opaque subagent id: `a` and sixteen lowercase hex digits. */
export const isClaudeCodeAgentId = (agentId: string): boolean => /^a[0-9a-f]{16}$/u.test(agentId);

/**
 * How a transcript ends: with no record at all, with an API error, with the
 * record of the agent's SubagentStop hooks, with the harness's interrupt
 * marker, or with anything else.
 */
export type TranscriptEnding = "none" | "api-error" | "subagent-stop" | "interrupted" | "other";

/** An ending that proves its agent gone once the transcript is quiet. */
export type FinalEnding = Exclude<TranscriptEnding, "other">;

/** What the shell observed of one agent's transcript. */
export type TranscriptObservation =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "present"; lastRecord: TranscriptEnding; idleMs: number }>;

/** The SubagentStop hook record Claude Code appends once a subagent has finished. */
const isSubagentStopRecord = (record: Readonly<Record<string, unknown>>): boolean =>
  record.type === "attachment" && isRecord(record.attachment) && record.attachment.hookEvent === "SubagentStop";

/** Claude Code's interrupt marker: a user record whose only text says the request was interrupted. */
const INTERRUPT_MARKER = /^\[Request interrupted by user( for tool use)?\]$/u;

const isInterruptText = (part: unknown): boolean =>
  isRecord(part) && part.type === "text" && typeof part.text === "string" && INTERRUPT_MARKER.test(part.text);

const isInterruptRecord = (record: Readonly<Record<string, unknown>>): boolean => {
  if (record.type !== "user" || !isRecord(record.message)) return false;
  const content = record.message.content;
  if (typeof content === "string") return INTERRUPT_MARKER.test(content);
  return Array.isArray(content) && content.length === 1 && isInterruptText(content[0]);
};

/**
 * How a transcript ends, from whole lines at its end: `none` when no line
 * holds anything, `api-error` when the last non-empty line is a Claude Code
 * API error record (`isApiErrorMessage: true`), `subagent-stop` when it is
 * the attachment record of a SubagentStop hook, `interrupted` when it is the
 * interrupt marker, and `other` for anything else or an unparseable line
 * (what cannot be proven to have ended is not).
 */
export function lastTranscriptRecord(wholeLines: string): TranscriptEnding {
  const last = wholeLines.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1);
  if (last === undefined) return "none";
  let record: unknown;
  try {
    record = JSON.parse(last);
  } catch {
    return "other";
  }
  if (!isRecord(record)) return "other";
  if (record.isApiErrorMessage === true) return "api-error";
  if (isSubagentStopRecord(record)) return "subagent-stop";
  return isInterruptRecord(record) ? "interrupted" : "other";
}

/**
 * A host process's kernel start time, or why none was recorded: the platform
 * exposes none (`platform`), or it does and reading it failed (`unreadable`).
 * Without one, a later process that reuses the pid cannot be told apart.
 */
export type HostStart =
  | Readonly<{ kind: "recorded"; ticks: string }>
  | Readonly<{ kind: "unrecorded"; why: "platform" | "unreadable" }>;

/**
 * The process that wrote a roster entry, as the entry's host column names it:
 * its pid and its start time, so a later process that reuses the pid is not
 * mistaken for it.
 */
export type HostIdentity = Readonly<{ pid: number; start: HostStart }>;

const HOST_COLUMN = /^host:([1-9][0-9]{0,9}):([0-9]{1,20}|-|\?)$/u;

const UNRECORDED_MARKER = Object.freeze({ platform: "-", unreadable: "?" } as const);

const renderHostStart = (start: HostStart): string => match(start)
  .with({ kind: "recorded" }, ({ ticks }) => ticks)
  .with({ kind: "unrecorded" }, ({ why }) => UNRECORDED_MARKER[why])
  .exhaustive();

const parseHostStart = (column: string): HostStart => match(column)
  .with("-", (): HostStart => Object.freeze({ kind: "unrecorded", why: "platform" }))
  .with("?", (): HostStart => Object.freeze({ kind: "unrecorded", why: "unreadable" }))
  .otherwise((ticks): HostStart => Object.freeze({ kind: "recorded", ticks }));

/**
 * The host column of a roster line: `host:<pid>:<start>`, where the start is
 * the kernel start time, `-` on a platform without one, or `?` when it could
 * not be read.
 */
export const renderHostIdentity = ({ pid, start }: HostIdentity): string => `host:${pid}:${renderHostStart(start)}`;

/** Parse a host column, or null for any text the renderer could not have written. */
export function parseHostIdentity(text: string): HostIdentity | null {
  const [, rawPid, rawStart] = HOST_COLUMN.exec(text) ?? [];
  if (rawPid === undefined || rawStart === undefined) return null;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid)) return null;
  return Object.freeze({ pid, start: parseHostStart(rawStart) });
}

/**
 * How long an entry's session has written none of its tracking files, or why
 * that cannot be read. `ms` is infinite when the session has no tracking file
 * at all: nothing of it was ever written.
 */
export type SessionSilence =
  | Readonly<{ kind: "silent"; ms: number }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/** What the shell observed of a host process. */
export type HostProcessObservation =
  | Readonly<{ kind: "running" }>
  | Readonly<{ kind: "exited" }>
  | Readonly<{ kind: "unobservable"; reason: string }>;

/**
 * The evidence the shell gathered about one roster entry's agent, chosen by
 * the harness that wrote the entry: a hosted entry (its line names the process
 * that wrote it, as Pi's do), a Claude Code entry (its id has Claude Code's
 * shape; its transcript is the evidence), or an entry of no recognised
 * harness. `silence` is the entry's session silence: the heartbeat of last
 * resort.
 */
export type AgentEvidence =
  | Readonly<{ kind: "hosted"; host: HostIdentity; process: HostProcessObservation; silence: SessionSilence }>
  | Readonly<{ kind: "claude-code"; transcript: TranscriptObservation; enrolledForMs: number; silence: SessionSilence }>
  | Readonly<{ kind: "unrecognised"; silence: SessionSilence }>;

/** Every reason an agent can be gone, closed. */
export const GONE_REASONS = Object.freeze(["never-started", "aborted", "stopped", "interrupted", "host-exited", "silent"] as const);

/** Why an agent is gone. */
export type GoneReason = (typeof GONE_REASONS)[number];

/**
 * What proves an agent live. A running host whose start time was never
 * recorded is not `reuseGuarded`: the process found may have reused its pid.
 */
export type LiveEvidence =
  | Readonly<{ kind: "host-running"; pid: number; reuseGuarded: boolean }>
  | Readonly<{ kind: "transcript-active"; idleMs: number }>;

/**
 * Why an agent cannot be judged yet. Each arm turns `gone` once its own clock
 * passes its bound; an arm judged by session silence stays unknown while that
 * silence cannot be read.
 */
export type UnknownEvidence =
  /** Enrolled moments ago and not yet writing: it may still start. */
  | Readonly<{ kind: "starting"; enrolledForMs: number }>
  /** Its transcript ended moments ago: it may still be resumed. */
  | Readonly<{ kind: "ending"; ending: FinalEnding; idleMs: number }>
  | Readonly<{ kind: "transcript-unreadable"; silence: SessionSilence }>
  | Readonly<{ kind: "host-unobservable"; reason: string; silence: SessionSilence }>
  /** Written by no harness whose evidence the engine reads (a Pi roster from before host columns). */
  | Readonly<{ kind: "unrecognised-harness"; silence: SessionSilence }>;

/** What the engine can prove about the agent behind one roster entry. */
export type AgentLiveness =
  | Readonly<{ kind: "live"; evidence: LiveEvidence }>
  | Readonly<{ kind: "gone"; reason: GoneReason }>
  | Readonly<{ kind: "unknown"; evidence: UnknownEvidence }>;

const live = (evidence: LiveEvidence): AgentLiveness => Object.freeze({ kind: "live", evidence: Object.freeze(evidence) });
const gone = (reason: GoneReason): AgentLiveness => Object.freeze({ kind: "gone", reason });
const unknown = (evidence: UnknownEvidence): AgentLiveness => Object.freeze({ kind: "unknown", evidence: Object.freeze(evidence) });

/** Unknown while the heartbeat is fresher than the horizon or cannot be read, `silent` once it is measured past it. */
const unknownUntilSilent = (silence: SessionSilence, evidence: UnknownEvidence): AgentLiveness =>
  silence.kind === "silent" && silence.ms >= SILENCE_HORIZON_MS ? gone("silent") : unknown(evidence);

/** The reason each final ending proves its agent gone. */
const ENDING_REASON = Object.freeze({
  none: "never-started",
  "api-error": "aborted",
  "subagent-stop": "stopped",
  interrupted: "interrupted",
} as const satisfies Record<FinalEnding, GoneReason>);

const isFinalEnding = (ending: TranscriptEnding): ending is FinalEnding => ending !== "other";

function judgePresentTranscript(lastRecord: TranscriptEnding, idleMs: number): AgentLiveness {
  if (!isFinalEnding(lastRecord)) {
    return idleMs >= SILENCE_HORIZON_MS ? gone("silent") : live({ kind: "transcript-active", idleMs });
  }
  return idleMs >= DEAD_ENTRY_GRACE_MS
    ? gone(ENDING_REASON[lastRecord])
    : unknown({ kind: "ending", ending: lastRecord, idleMs });
}

function judgeTranscript(transcript: TranscriptObservation, enrolledForMs: number, silence: SessionSilence): AgentLiveness {
  return match(transcript)
    .with({ kind: "absent" }, () => enrolledForMs >= DEAD_ENTRY_GRACE_MS
      ? gone("never-started")
      : unknown({ kind: "starting", enrolledForMs }))
    .with({ kind: "unknown" }, () => unknownUntilSilent(silence, { kind: "transcript-unreadable", silence }))
    .with({ kind: "present" }, ({ lastRecord, idleMs }) => judgePresentTranscript(lastRecord, idleMs))
    .exhaustive();
}

/** Judge one roster entry's agent from the evidence its harness left. Total. */
export function judgeAgentLiveness(evidence: AgentEvidence): AgentLiveness {
  return match(evidence)
    .with({ kind: "hosted" }, ({ host, process, silence }) => match(process)
      .with({ kind: "running" }, () => live({ kind: "host-running", pid: host.pid, reuseGuarded: host.start.kind === "recorded" }))
      .with({ kind: "exited" }, () => gone("host-exited"))
      .with({ kind: "unobservable" }, ({ reason }) =>
        unknownUntilSilent(silence, { kind: "host-unobservable", reason, silence }))
      .exhaustive())
    .with({ kind: "claude-code" }, ({ transcript, enrolledForMs, silence }) =>
      judgeTranscript(transcript, enrolledForMs, silence))
    .with({ kind: "unrecognised" }, ({ silence }) => unknownUntilSilent(silence, { kind: "unrecognised-harness", silence }))
    .exhaustive();
}

const seconds = (ms: number): string => `${Math.max(0, Math.round(ms / 1000))}s`;

const describeSilence = (silence: SessionSilence): string => match(silence)
  .with({ kind: "silent" }, ({ ms }) => Number.isFinite(ms) ? `session silent ${seconds(ms)}` : "session never written")
  .with({ kind: "unobservable" }, ({ reason }) => `session heartbeat unreadable: ${reason}`)
  .exhaustive();

const REUSE_UNGUARDED = "; its start time was not recorded, so a process that reused the pid cannot be told apart";

/** One phrase naming a judgment and its evidence, for diagnostics and status. */
export function describeAgentLiveness(liveness: AgentLiveness): string {
  return match(liveness)
    .with({ kind: "live", evidence: { kind: "host-running" } }, ({ evidence }) =>
      `live (host process ${evidence.pid} is running${evidence.reuseGuarded ? "" : REUSE_UNGUARDED})`)
    .with({ kind: "live", evidence: { kind: "transcript-active" } }, ({ evidence }) =>
      `live (transcript written ${seconds(evidence.idleMs)} ago)`)
    .with({ kind: "gone" }, ({ reason }) => `gone (${reason})`)
    .with({ kind: "unknown", evidence: { kind: "starting" } }, ({ evidence }) =>
      `unknown (enrolled ${seconds(evidence.enrolledForMs)} ago, not started yet)`)
    .with({ kind: "unknown", evidence: { kind: "ending" } }, ({ evidence }) =>
      `unknown (transcript ended ${evidence.ending} ${seconds(evidence.idleMs)} ago)`)
    .with({ kind: "unknown", evidence: { kind: "transcript-unreadable" } }, ({ evidence }) =>
      `unknown (transcript unreadable; ${describeSilence(evidence.silence)})`)
    .with({ kind: "unknown", evidence: { kind: "host-unobservable" } }, ({ evidence }) =>
      `unknown (host process unobservable: ${evidence.reason}; ${describeSilence(evidence.silence)})`)
    .with({ kind: "unknown", evidence: { kind: "unrecognised-harness" } }, ({ evidence }) =>
      `unknown (no harness evidence; ${describeSilence(evidence.silence)})`)
    .exhaustive();
}
