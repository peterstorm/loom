/**
 * Which `.active` roster entries belong to an agent that is not running
 * (loom#198, Cause 5).
 *
 * SubagentStart writes an agent onto its session's roster and SubagentStop
 * takes it off. Three ways leave an entry behind with no agent: the harness
 * refuses or abandons a spawn after SubagentStart has run, so the agent never
 * runs; the agent dies on an API error (a usage limit, say), so it never
 * stops; or the agent stops but its roster line outlives the stop (a removal
 * that failed, or a line damaged so that the removal no longer matched it).
 * Each entry blocks every quiescent operation (`reopen-task`, `rescope-task`,
 * advisory dispositions, adoptions) and makes sole-agent attribution refuse
 * for every later agent, until it is removed by hand.
 *
 * A Claude Code subagent writes its transcript as soon as it starts, an agent
 * aborted by an API error ends it with that error's record, and the harness
 * ends a finished agent's transcript with the record of its SubagentStop
 * hooks. So an entry is dead when the id has Claude Code's opaque agent-id
 * shape (Pi and other harnesses keep transcripts elsewhere, so their entries
 * are never judged here) and one of these holds:
 * - `never-started`: either the roster file is older than
 *   {@link DEAD_ENTRY_GRACE_MS} (an agent that has only just started may not
 *   have written its transcript yet; the roster's mtime is its newest
 *   entry's, so this only ever errs young) and no transcript for it exists
 *   under any project of the configuration directory (session ids are unique,
 *   so this is location-independent); or its transcript exists but holds no
 *   record and has not changed for the grace period (a spawn interrupted
 *   before its first record);
 * - `aborted`: its transcript's last record is an API error and the
 *   transcript has not changed for the grace period (an agent the harness
 *   retries after an error writes again);
 * - `stopped`: its transcript's last record is the harness's record of the
 *   agent's SubagentStop hooks and the transcript has not changed for the
 *   grace period (a stop hook that blocks the stop makes the agent write
 *   again, and so does an agent resumed by a message).
 * An unknown observation is never dead: what cannot be proven dead stays.
 *
 * Pure.
 */

/** How long an entry is given to start, resume or write again before it is judged dead. */
export const DEAD_ENTRY_GRACE_MS = 120_000;

/** Claude Code's opaque subagent id: `a` and sixteen lowercase hex digits. */
export const isClaudeCodeAgentId = (agentId: string): boolean => /^a[0-9a-f]{16}$/u.test(agentId);

/**
 * How a transcript ends: with no record at all, with an API error, with the
 * record of the agent's SubagentStop hooks, or with anything else.
 */
export type TranscriptEnding = "none" | "api-error" | "subagent-stop" | "other";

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

/**
 * How a transcript ends, from whole lines at its end: `none` when no line
 * holds anything, `api-error` when the last non-empty line is a Claude Code
 * API error record (`isApiErrorMessage: true`), `subagent-stop` when it is
 * the attachment record of a SubagentStop hook, and `other` for anything
 * else or an unparseable line (what cannot be proven to have ended is not).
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
  return isSubagentStopRecord(record) ? "subagent-stop" : "other";
}

/** Why a roster entry has no running agent behind it. */
export type DeadEntryReason = "never-started" | "aborted" | "stopped";

/** The reason a transcript that has been quiet for the grace period proves its agent dead, or null. */
const quietEndingReason = (ending: TranscriptEnding): DeadEntryReason | null => {
  switch (ending) {
    case "none":
      return "never-started";
    case "api-error":
      return "aborted";
    case "subagent-stop":
      return "stopped";
    case "other":
      return null;
    default: {
      const unreachable: never = ending;
      return unreachable;
    }
  }
};

/** Why the roster entry `agentId` is dead, or null when it may be running. */
export function deadEntryReason(agentId: string, rosterAgeMs: number, transcript: TranscriptObservation): DeadEntryReason | null {
  if (!isClaudeCodeAgentId(agentId)) return null;
  switch (transcript.kind) {
    case "absent":
      return rosterAgeMs >= DEAD_ENTRY_GRACE_MS ? "never-started" : null;
    case "present":
      return transcript.idleMs >= DEAD_ENTRY_GRACE_MS ? quietEndingReason(transcript.lastRecord) : null;
    case "unknown":
      return null;
    default: {
      const unreachable: never = transcript;
      return unreachable;
    }
  }
}
