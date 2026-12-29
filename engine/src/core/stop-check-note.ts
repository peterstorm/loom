/**
 * A stop-check note the orchestrating session must see (#121).
 *
 * The stop checks fail open, and the Pi parent only reports: its child has
 * ended, though it may have been held by the same checks before (ADR-0216).
 * Either way the note names the cause (a timeout, a held lock, an exhausted
 * budget, or a failure the parent reports). It is shown once; what stays
 * unanswered is kept as the attempt's Open Stop Checks, for status (ADR-0171).
 * A SubagentStop `systemMessage` reaches the operator's terminal but never the
 * orchestrating model. So each note travels as this value: Claude Code keeps
 * it in a per-agent sidecar until the orchestrator's next Task/Agent result,
 * and Pi appends it to the subagent tool result. Both render it with
 * `renderStopCheckNotes`.
 *
 * Pure: the value, its parse from a sidecar's bytes, and the rendering.
 */

export type StopCheckNote = Readonly<{ taskId: string; message: string }>;

/**
 * The tag a stop-check note's sidecar carries, among the note kinds the
 * sidecar channel holds (loom#245). A sidecar written before the tag has
 * none, and is a stop-check note.
 */
export const STOP_CHECK_NOTE_KIND = "stop-check";

/** A sidecar's JSON as a note, or null when it is not one: tagged a stop-check note, or untagged. */
export function parseStopCheckNote(raw: unknown): StopCheckNote | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { kind, taskId, message } = raw as Readonly<Record<string, unknown>>;
  if (kind !== undefined && kind !== STOP_CHECK_NOTE_KIND) return null;
  return typeof taskId === "string" && taskId !== "" && typeof message === "string" && message.trim() !== ""
    ? Object.freeze({ taskId, message })
    : null;
}

export const STOP_CHECK_NOTES_HEADING =
  "Loom stop checks did not decide, or reported only, for these Tasks. Each stop proceeded; the Wave Gate still judges the Task:";

/** One block for the orchestrating model: the heading, then each note under
 *  its Task, continuation lines indented; null when there is no note to show. */
export function renderStopCheckNotes(notes: readonly StopCheckNote[]): string | null {
  if (notes.length === 0) return null;
  const items = notes.map(({ taskId, message }) =>
    `- ${taskId}: ${message.trim().split("\n").join("\n  ")}`);
  return [STOP_CHECK_NOTES_HEADING, ...items].join("\n");
}
