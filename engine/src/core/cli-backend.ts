/**
 * The backends of Pi's `subagent` tool that are a program of their own rather
 * than a Pi child: Google's `agy` and Anthropic's `claude`, each signed in to
 * the operator's subscription and run headless (functional core: no I/O, no clock).
 *
 * A routing target names one by its provider (`agy/…`, `claude/…`). A worker
 * whose calls nobody judges returns a final answer and no Pi transcript, so it can
 * do only the work that needs nothing else. The calls of an implementer, of an Agent
 * that writes its phase's document, and of one that runs commands to read, are judged
 * one by one (`core/cli-child-record.ts`). That rule lives here, once: Loom's route gate asks it
 * for the request it is about to issue ({@link issuedCliRefusal}, through
 * `core/cli-machine.ts`), and the launch port asks it for the task about to start
 * (`core/cli-worker-request.ts`), so the launcher holds no copy of it.
 */

import { MAX_OUTAGE_MS } from "./backend-availability";
import { resolveAgentPolicy, type LoomAgentName } from "./model-profiles";

export const CLI_BACKENDS = Object.freeze(["agy", "claude"] as const);
export type CliBackend = (typeof CLI_BACKENDS)[number];

export const isCliBackend = (provider: string): provider is CliBackend =>
  (CLI_BACKENDS as readonly string[]).includes(provider);

/**
 * What a program does whose every call Loom's extension judges, and which so
 * returns a transcript: an implementer's work, that of an Agent that reads and
 * runs commands, or a document written with a write grant, by an Agent that has
 * commands or by one that has only files to go by. An interview is a document whose
 * Agent asks the user first.
 */
export const JUDGED_WORK = Object.freeze(["implement", "read", "document", "document-from-files", "interview"] as const);
export type JudgedWork = (typeof JUDGED_WORK)[number];

/** Something known of each program. */
export type ByCliBackend<T> = Readonly<Record<CliBackend, T>>;
export const byCliBackend = <T>(of: (backend: CliBackend) => T): ByCliBackend<T> => Object.freeze({ agy: of("agy"), claude: of("claude") });

/** What each work may do beside reading files. A work that writes holds a write grant, which is good for one run. */
export const WORK_ALLOWS: Readonly<Record<JudgedWork, Readonly<{ writes: boolean; commands: boolean; asks: boolean }>>> = Object.freeze({
  implement: Object.freeze({ writes: true, commands: true, asks: false }),
  read: Object.freeze({ writes: false, commands: true, asks: false }),
  document: Object.freeze({ writes: true, commands: true, asks: false }),
  "document-from-files": Object.freeze({ writes: true, commands: false, asks: false }),
  interview: Object.freeze({ writes: true, commands: true, asks: true }),
});

/** The roles whose issued request is settled by the final answer alone. */
export const CLI_ANSWER_ROLES = Object.freeze(["review-verifier-agent", "security-verifier-agent", "arch-judge-agent"] as const satisfies readonly LoomAgentName[]);
export type CliAnswerRole = (typeof CLI_ANSWER_ROLES)[number];

export const isCliAnswerRole = (agent: string): agent is CliAnswerRole => (CLI_ANSWER_ROLES as readonly string[]).includes(agent);

/** Why no CLI backend can do a request issued to a role that an answer does not settle. */
const answerIsNotEnough = (role: string): string => `it returns only a final answer, and ${role} must also prove what it read or wrote`;

/** Whether a request issued to `agent` is settled by its answer and by what its commands printed, which a judged run proves. */
function isCliReaderRole(agent: string): boolean {
  const policy = resolveAgentPolicy(agent);
  return policy.ok && (policy.value.kind.kind === "reviewer" || policy.value.kind.kind === "spec-check");
}

/** Why no CLI backend can do a request issued to `agent`, or null when they can. */
export const issuedCliRefusal = (agent: string): string | null => isCliAnswerRole(agent) || isCliReaderRole(agent) ? null : answerIsNotEnough(agent);

/** The thinking levels a routing target may name. */
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Each program's own word for a thinking level: the nearest one it accepts.
 * `agy`'s models take low to xhigh and refuse any other; `claude` has no level
 * below low.
 */
const CLI_EFFORT = Object.freeze({
  agy: Object.freeze({ off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" }),
  claude: Object.freeze({ off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }),
} as const satisfies Record<CliBackend, Readonly<Record<ThinkingLevel, string>>>);

/** The effort for a level that may be unknown wire text; no level is `medium`. */
export function cliEffort(backend: CliBackend, thinking: string | undefined): string {
  const levels: Readonly<Record<string, string>> = CLI_EFFORT[backend];
  return thinking !== undefined && Object.hasOwn(levels, thinking) ? levels[thinking] : levels.medium;
}

/** What an outage or a failure is held against: the whole backend, or the one model that ran, which says nothing of its others. */
export type OutageScope = "backend" | "model";

/**
 * That a backend cannot take work, and until when (epoch milliseconds). The
 * launcher records it for every session, in the shape `backend-availability.ts` reads.
 */
export type CliOutage = Readonly<{ reason: string; until: number; scope: OutageScope }>;

const MINUTE = 60_000;

/** The outages neither program dates itself, and how long each is held. */
export const CLI_OUTAGE_HOLD = Object.freeze({
  "usage limit reached": 15 * MINUTE,
  "rate limited": 2 * MINUTE,
  "login refused": 5 * MINUTE,
  "not answering": 2 * MINUTE,
  "server unavailable": MINUTE,
  "could not start": 5 * MINUTE,
} as const);

export const heldOutage = (reason: Exclude<keyof typeof CLI_OUTAGE_HOLD, "could not start">, now: number): CliOutage =>
  Object.freeze({ reason, until: now + CLI_OUTAGE_HOLD[reason], scope: "backend" });

/** A program that never got to work: with this model, which it may not have, or with any. */
export const couldNotStart = (scope: OutageScope, now: number): CliOutage =>
  Object.freeze({ reason: "could not start", until: now + CLI_OUTAGE_HOLD["could not start"], scope });

/** An outage that ends when the program said its limit resets, or after the usual hold when that is no instant ahead that can be believed. */
export const outageUntil = (reason: string, until: number | null, scope: CliOutage["scope"], now: number): CliOutage =>
  Object.freeze({ reason, scope, until: until !== null && until > now && until <= now + MAX_OUTAGE_MS ? until : now + CLI_OUTAGE_HOLD["usage limit reached"] });

/** One tool call of a running worker, in the words of Pi's own tools so that Pi shows it as one of its own. */
export type CliStep = Readonly<{ name: string; args: Readonly<Record<string, unknown>> }>;
