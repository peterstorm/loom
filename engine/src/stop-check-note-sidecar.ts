/**
 * Claude Code's durable channel for stop-check notes (#121). SubagentStop
 * publishes one sidecar per agent beside the agent's other runtime files, and
 * the orchestrator's next Task/Agent PostToolUse drains every sidecar of its
 * session into the model's context. A foreground spawn's own note is waiting
 * when its call returns. A background spawn's PostToolUse fires at launch,
 * before its stop, so its note arrives with the next Task/Agent result
 * instead. An undelivered sidecar is swept with the other runtime files after
 * `STALE_SUBAGENT_TTL_MS`.
 *
 * The channel carries one more note: a hook the State File refused for an
 * engine-revision mismatch (loom#245) leaves one sidecar per Agent (or one
 * for the orchestrator's own hooks), so the latest refusal of each replaces
 * the earlier one.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { subagentDir } from "./config";
import { parseStopCheckNote, type StopCheckNote } from "./core/stop-check-note";
import { parseEngineRevisionRefusalNote, type EngineRevisionRefusalNote } from "./core/engine-revision-refusal-note";
import { STOP_CHECK_NOTE_SUFFIX, sidecarKey } from "./machine/evidence";

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/** The session's prefix: every sidecar of the session, and only of it, starts with it. */
const sessionPrefix = (sessionId: string): string => `${sidecarKey(sessionId)}.`;

/** Where one agent's note waits: `<session>.<agent>` with this suffix, beside the agent's other runtime files. */
export function stopCheckNotePath(sessionId: string, agentId: string, directory: string = subagentDir()): string {
  return join(directory, `${sessionPrefix(sessionId)}${sidecarKey(agentId)}${STOP_CHECK_NOTE_SUFFIX}`);
}

/** The sidecar key of a refusal note: one per Agent, and one for the orchestrator's own hooks. */
const refusalKey = (agentId: string | null): string => `engine-revision-${agentId ?? "orchestrator"}`;

/** Where the refusal note of `agentId` (null: the orchestrator) waits. */
export function engineRevisionRefusalNotePath(sessionId: string, agentId: string | null, directory: string = subagentDir()): string {
  return stopCheckNotePath(sessionId, refusalKey(agentId), directory);
}

export type PublishedNote = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;

/** Atomically place `body` at `path`: a drain never reads half a file. Total. */
function publishSidecar(path: string, directory: string, body: string): PublishedNote {
  const staged = `${path}.${process.pid}.${randomUUID()}.staged`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(staged, body, { flag: "wx", mode: 0o600 });
    renameSync(staged, path);
    return { ok: true };
  } catch (error) {
    rmSync(staged, { force: true });
    return { ok: false, reason: `${path}: ${describe(error)}` };
  }
}

/** Keep the note for the orchestrator. Atomic: a drain never reads half a file. Total. */
export function publishStopCheckNote(
  sessionId: string,
  agentId: string,
  note: StopCheckNote,
  directory: string = subagentDir(),
): PublishedNote {
  return publishSidecar(stopCheckNotePath(sessionId, agentId, directory), directory, JSON.stringify(note));
}

/** Keep a refusal note for the orchestrator, replacing the same Agent's earlier one. Total. */
export function publishEngineRevisionRefusalNote(
  sessionId: string,
  note: EngineRevisionRefusalNote,
  directory: string = subagentDir(),
): PublishedNote {
  return publishSidecar(engineRevisionRefusalNotePath(sessionId, note.agentId, directory), directory, JSON.stringify(note));
}

/** What one drain delivered: the stop-check notes, the refusal notes, and each sidecar it could not read. */
export type DrainedNotes = Readonly<{
  notes: readonly StopCheckNote[];
  refusals: readonly EngineRevisionRefusalNote[];
  faults: readonly string[];
}>;

/** One sidecar's JSON as the note it holds: a refusal names its kind, a stop-check note has none. */
function parseSidecar(raw: unknown): StopCheckNote | EngineRevisionRefusalNote | null {
  const kind = typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
  return kind === undefined ? parseStopCheckNote(raw) : parseEngineRevisionRefusalNote(raw);
}

/**
 * Take every note the session's agents left, in name order, deleting each
 * one. A sidecar is claimed by an atomic rename before it is read, so two
 * concurrent drains never deliver the same note twice. Total: an unreadable
 * sidecar becomes a fault, and is removed so it is reported once.
 */
export function drainStopCheckNotes(sessionId: string, directory: string = subagentDir()): DrainedNotes {
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? { notes: [], refusals: [], faults: [] }
      : { notes: [], refusals: [], faults: [`${directory}: ${describe(error)}`] };
  }
  const prefix = sessionPrefix(sessionId);
  const notes: StopCheckNote[] = [];
  const refusals: EngineRevisionRefusalNote[] = [];
  const faults: string[] = [];
  for (const name of [...names].filter((entry) => entry.startsWith(prefix) && entry.endsWith(STOP_CHECK_NOTE_SUFFIX)).sort()) {
    const path = join(directory, name);
    const claimed = `${path}.${process.pid}.${randomUUID()}.claimed`;
    try {
      renameSync(path, claimed);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") faults.push(`${path}: ${describe(error)}`);
      continue; // ENOENT: a concurrent drain took it
    }
    try {
      const note = parseSidecar(JSON.parse(readFileSync(claimed, "utf8")) as unknown);
      if (note === null) faults.push(`${path} holds no stop-check note`);
      else if ("kind" in note) refusals.push(note);
      else notes.push(note);
    } catch (error) {
      faults.push(`${path}: ${describe(error)}`);
    } finally {
      rmSync(claimed, { force: true });
    }
  }
  return { notes, refusals, faults };
}
