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
 * entry silent past the horizon is `gone` as `silent`, so no entry holds
 * forever, and a process proven running is never judged by silence at all.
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

/** How long an ending is given to be resumed, or an enrolled agent to start, before it is judged gone. */
export const DEAD_ENTRY_GRACE_MS = 120_000;

/**
 * How long an agent whose liveness no process or ending proves may stay
 * silent before it is judged gone. The same hour is the session-idle TTL the
 * SessionStart sweep and machine bindings use (`config.STALE_SUBAGENT_TTL_MS`
 * is defined as this constant), so the three can never drift apart.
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
const isSubagentStopRecord = (record: object): boolean => {
  const attachment: unknown = (record as { attachment?: unknown }).attachment;
  return (
    (record as { type?: unknown }).type === "attachment" &&
    typeof attachment === "object" &&
    attachment !== null &&
    (attachment as { hookEvent?: unknown }).hookEvent === "SubagentStop"
  );
};

/** Claude Code's interrupt marker: a user record whose only text says the request was interrupted. */
const INTERRUPT_MARKER = /^\[Request interrupted by user( for tool use)?\]$/u;

const isInterruptText = (part: unknown): boolean =>
  typeof part === "object" && part !== null &&
  (part as { type?: unknown }).type === "text" &&
  typeof (part as { text?: unknown }).text === "string" &&
  INTERRUPT_MARKER.test((part as { text: string }).text);

const isInterruptRecord = (record: object): boolean => {
  if ((record as { type?: unknown }).type !== "user") return false;
  const message: unknown = (record as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return false;
  const content: unknown = (message as { content?: unknown }).content;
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
  if (typeof record !== "object" || record === null) return "other";
  if ((record as { isApiErrorMessage?: unknown }).isApiErrorMessage === true) return "api-error";
  if (isSubagentStopRecord(record)) return "subagent-stop";
  return isInterruptRecord(record) ? "interrupted" : "other";
}

/**
 * The process that wrote a roster entry, as the entry's host column names it:
 * its pid and, where the platform exposes one, the process's start time, so
 * a later process that reuses the pid is not mistaken for it.
 */
export type HostIdentity = Readonly<{ pid: number; start: string | null }>;

const HOST_COLUMN = /^host:([1-9][0-9]{0,9}):([0-9]{1,20}|-)$/u;

/** The host column of a roster line: `host:<pid>:<start>`, `-` for an unknown start. */
export const renderHostIdentity = ({ pid, start }: HostIdentity): string => `host:${pid}:${start ?? "-"}`;

/** Parse a host column, or null for any text the renderer could not have written. */
export function parseHostIdentity(text: string): HostIdentity | null {
  const parsed = HOST_COLUMN.exec(text);
  if (parsed === null) return null;
  const pid = Number(parsed[1]);
  if (!Number.isSafeInteger(pid)) return null;
  return Object.freeze({ pid, start: parsed[2] === "-" ? null : parsed[2] });
}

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
 * harness. `silentMs` is how long the entry's session has written none of its
 * tracking files: the heartbeat of last resort.
 */
export type AgentEvidence =
  | Readonly<{ kind: "hosted"; host: HostIdentity; process: HostProcessObservation; silentMs: number }>
  | Readonly<{ kind: "claude-code"; transcript: TranscriptObservation; enrolledForMs: number; silentMs: number }>
  | Readonly<{ kind: "unrecognised"; silentMs: number }>;

/** Every reason an agent can be gone, closed. */
export const GONE_REASONS = Object.freeze(["never-started", "aborted", "stopped", "interrupted", "host-exited", "silent"] as const);

/** Why an agent is gone. */
export type GoneReason = (typeof GONE_REASONS)[number];

/** What proves an agent live. */
export type LiveEvidence =
  | Readonly<{ kind: "host-running"; pid: number }>
  | Readonly<{ kind: "transcript-active"; idleMs: number }>;

/** Why an agent cannot be judged yet. Each arm turns `gone` once its own clock passes its bound. */
export type UnknownEvidence =
  /** Enrolled moments ago and not yet writing: it may still start. */
  | Readonly<{ kind: "starting"; enrolledForMs: number }>
  /** Its transcript ended moments ago: it may still be resumed. */
  | Readonly<{ kind: "ending"; ending: FinalEnding; idleMs: number }>
  | Readonly<{ kind: "transcript-unreadable"; silentMs: number }>
  | Readonly<{ kind: "host-unobservable"; reason: string; silentMs: number }>
  /** Written by no harness whose evidence the engine reads (a Pi roster from before host columns). */
  | Readonly<{ kind: "unrecognised-harness"; silentMs: number }>;

/** What the engine can prove about the agent behind one roster entry. */
export type AgentLiveness =
  | Readonly<{ kind: "live"; evidence: LiveEvidence }>
  | Readonly<{ kind: "gone"; reason: GoneReason }>
  | Readonly<{ kind: "unknown"; evidence: UnknownEvidence }>;

const live = (evidence: LiveEvidence): AgentLiveness => Object.freeze({ kind: "live", evidence: Object.freeze(evidence) });
const gone = (reason: GoneReason): AgentLiveness => Object.freeze({ kind: "gone", reason });
const unknown = (evidence: UnknownEvidence): AgentLiveness => Object.freeze({ kind: "unknown", evidence: Object.freeze(evidence) });

/** Unknown while the heartbeat is fresher than the horizon, `silent` once it is not. */
const unknownUntilSilent = (silentMs: number, evidence: UnknownEvidence): AgentLiveness =>
  silentMs >= SILENCE_HORIZON_MS ? gone("silent") : unknown(evidence);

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

function judgeTranscript(transcript: TranscriptObservation, enrolledForMs: number, silentMs: number): AgentLiveness {
  return match(transcript)
    .with({ kind: "absent" }, () => enrolledForMs >= DEAD_ENTRY_GRACE_MS
      ? gone("never-started")
      : unknown({ kind: "starting", enrolledForMs }))
    .with({ kind: "unknown" }, () => unknownUntilSilent(silentMs, { kind: "transcript-unreadable", silentMs }))
    .with({ kind: "present" }, ({ lastRecord, idleMs }) => judgePresentTranscript(lastRecord, idleMs))
    .exhaustive();
}

/** Judge one roster entry's agent from the evidence its harness left. Total. */
export function judgeAgentLiveness(evidence: AgentEvidence): AgentLiveness {
  return match(evidence)
    .with({ kind: "hosted" }, ({ host, process, silentMs }) => match(process)
      .with({ kind: "running" }, () => live({ kind: "host-running", pid: host.pid }))
      .with({ kind: "exited" }, () => gone("host-exited"))
      .with({ kind: "unobservable" }, ({ reason }) =>
        unknownUntilSilent(silentMs, { kind: "host-unobservable", reason, silentMs }))
      .exhaustive())
    .with({ kind: "claude-code" }, ({ transcript, enrolledForMs, silentMs }) =>
      judgeTranscript(transcript, enrolledForMs, silentMs))
    .with({ kind: "unrecognised" }, ({ silentMs }) => unknownUntilSilent(silentMs, { kind: "unrecognised-harness", silentMs }))
    .exhaustive();
}

const seconds = (ms: number): string => `${Math.max(0, Math.round(ms / 1000))}s`;

/** One phrase naming a judgment and its evidence, for diagnostics and status. */
export function describeAgentLiveness(liveness: AgentLiveness): string {
  return match(liveness)
    .with({ kind: "live", evidence: { kind: "host-running" } }, ({ evidence }) => `live (host process ${evidence.pid} is running)`)
    .with({ kind: "live", evidence: { kind: "transcript-active" } }, ({ evidence }) =>
      `live (transcript written ${seconds(evidence.idleMs)} ago)`)
    .with({ kind: "gone" }, ({ reason }) => `gone (${reason})`)
    .with({ kind: "unknown", evidence: { kind: "starting" } }, ({ evidence }) =>
      `unknown (enrolled ${seconds(evidence.enrolledForMs)} ago, not started yet)`)
    .with({ kind: "unknown", evidence: { kind: "ending" } }, ({ evidence }) =>
      `unknown (transcript ended ${evidence.ending} ${seconds(evidence.idleMs)} ago)`)
    .with({ kind: "unknown", evidence: { kind: "transcript-unreadable" } }, ({ evidence }) =>
      `unknown (transcript unreadable; session silent ${seconds(evidence.silentMs)})`)
    .with({ kind: "unknown", evidence: { kind: "host-unobservable" } }, ({ evidence }) =>
      `unknown (host process unobservable: ${evidence.reason}; session silent ${seconds(evidence.silentMs)})`)
    .with({ kind: "unknown", evidence: { kind: "unrecognised-harness" } }, ({ evidence }) =>
      `unknown (no harness evidence; session silent ${seconds(evidence.silentMs)})`)
    .exhaustive();
}
