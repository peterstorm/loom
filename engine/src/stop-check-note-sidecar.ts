/**
 * Claude Code's durable channel for stop-check notes (#121). SubagentStop
 * publishes one sidecar per agent beside the agent's other runtime files, and
 * the orchestrator's next Task/Agent PostToolUse drains every sidecar of its
 * session into the model's context. A foreground spawn's own note is waiting
 * when its call returns. A background spawn's PostToolUse fires at launch,
 * before its stop, so its note arrives with the next Task/Agent result
 * instead. An undelivered sidecar is swept with the other runtime files after
 * `SILENCE_HORIZON_MS`.
 *
 * The channel carries two more notes. A hook the State File refused for an
 * engine-revision mismatch (loom#245) leaves one sidecar per Agent (or one
 * for the orchestrator's own hooks), so the latest refusal of each replaces
 * the earlier one. A phase whose end settled refused (ADR-0202) leaves one
 * per Phase. Every sidecar is one closed union, told apart by its `kind` tag;
 * a sidecar written before the tag existed is a stop-check note.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { subagentDir } from "./config";
import { parseStopCheckNote, STOP_CHECK_NOTE_KIND, type StopCheckNote } from "./core/stop-check-note";
import { parseEngineRevisionRefusalNote, type EngineRevisionRefusalNote } from "./core/engine-revision-refusal-note";
import { parsePhaseRefusalNote, type PhaseRefusalNote } from "./core/phase-end-refusal";
import type { Phase } from "./core/phases";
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

/**
 * Where the refusal note of `agentId` (null: the orchestrator) waits:
 * `<session>.engine-revision.agent-<agent>`, or `.engine-revision.orchestrator`.
 * The "." in its key never occurs in an Agent's key (`sidecarKey`), so no
 * Agent's stop-check note can share its name, and `agent-` keeps an Agent
 * named "orchestrator" apart from the orchestrator.
 */
export function engineRevisionRefusalNotePath(sessionId: string, agentId: string | null, directory: string = subagentDir()): string {
  const holder = agentId === null ? "orchestrator" : `agent-${sidecarKey(agentId)}`;
  return join(directory, `${sessionPrefix(sessionId)}engine-revision.${holder}${STOP_CHECK_NOTE_SUFFIX}`);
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
  const body = JSON.stringify({ kind: STOP_CHECK_NOTE_KIND, taskId: note.taskId, message: note.message });
  return publishSidecar(stopCheckNotePath(sessionId, agentId, directory), directory, body);
}

/** Keep a refusal note for the orchestrator, replacing the same Agent's earlier one. Total. */
export function publishEngineRevisionRefusalNote(
  sessionId: string,
  note: EngineRevisionRefusalNote,
  directory: string = subagentDir(),
): PublishedNote {
  return publishSidecar(engineRevisionRefusalNotePath(sessionId, note.agentId, directory), directory, JSON.stringify(note));
}

/** Where a phase's refused end waits: one per Phase, so the latest refusal replaces the earlier. No Agent's key holds its ".". */
const phaseRefusalNotePath = (sessionId: string, phase: Phase, directory: string): string =>
  join(directory, `${sessionPrefix(sessionId)}phase-refused.${phase}${STOP_CHECK_NOTE_SUFFIX}`);

/** Keep a phase's refused end for the orchestrator (ADR-0202). Total. */
export function publishPhaseRefusalNote(
  sessionId: string,
  note: PhaseRefusalNote,
  directory: string = subagentDir(),
): PublishedNote {
  return publishSidecar(phaseRefusalNotePath(sessionId, note.phase, directory), directory, JSON.stringify(note));
}

/** What one drain delivered: each kind of note, and each sidecar it could not read. */
export type DrainedNotes = Readonly<{
  notes: readonly StopCheckNote[];
  refusals: readonly EngineRevisionRefusalNote[];
  phaseRefusals: readonly PhaseRefusalNote[];
  faults: readonly string[];
}>;

/** What one sidecar holds: a closed union, told apart by the note's `kind` tag. */
export type SidecarNote =
  | Readonly<{ kind: "stop-check"; note: StopCheckNote }>
  | Readonly<{ kind: "engine-revision-refused"; note: EngineRevisionRefusalNote }>
  | Readonly<{ kind: "phase-refused"; note: PhaseRefusalNote }>;

/** The tag of a sidecar's JSON: its `kind`, a missing one being a stop-check note's; null for any other. */
function sidecarTag(raw: unknown): SidecarNote["kind"] | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { kind } = raw as Readonly<{ kind?: unknown }>;
  if (kind === undefined || kind === STOP_CHECK_NOTE_KIND) return "stop-check";
  return kind === "engine-revision-refused" || kind === "phase-refused" ? kind : null;
}

/** One sidecar's JSON as the note it holds, parsed by its tag, or null when it holds none. */
export function parseSidecarNote(raw: unknown): SidecarNote | null {
  const tag = sidecarTag(raw);
  switch (tag) {
    case null:
      return null;
    case "stop-check": {
      const note = parseStopCheckNote(raw);
      return note === null ? null : Object.freeze({ kind: tag, note });
    }
    case "engine-revision-refused": {
      const note = parseEngineRevisionRefusalNote(raw);
      return note === null ? null : Object.freeze({ kind: tag, note });
    }
    case "phase-refused": {
      const note = parsePhaseRefusalNote(raw);
      return note === null ? null : Object.freeze({ kind: tag, note });
    }
    default:
      return assertNever(tag);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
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
      ? { notes: [], refusals: [], phaseRefusals: [], faults: [] }
      : { notes: [], refusals: [], phaseRefusals: [], faults: [`${directory}: ${describe(error)}`] };
  }
  const prefix = sessionPrefix(sessionId);
  const notes: StopCheckNote[] = [];
  const refusals: EngineRevisionRefusalNote[] = [];
  const phaseRefusals: PhaseRefusalNote[] = [];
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
      const sidecar = parseSidecarNote(JSON.parse(readFileSync(claimed, "utf8")) as unknown);
      if (sidecar === null) faults.push(`${path} holds no stop-check note`);
      else if (sidecar.kind === "stop-check") notes.push(sidecar.note);
      else if (sidecar.kind === "phase-refused") phaseRefusals.push(sidecar.note);
      else refusals.push(sidecar.note);
    } catch (error) {
      faults.push(`${path}: ${describe(error)}`);
    } finally {
      rmSync(claimed, { force: true });
    }
  }
  return { notes, refusals, phaseRefusals, faults };
}
