/**
 * The backend-neutral WorkerResult envelope.
 *
 * Loom can settle a finished child agent from more than one backend. A Pi
 * subagent returns a full message transcript, so its result can be read for
 * tool calls, write targets and structured test evidence. A headless agy
 * worker returns only a normalized terminal answer, usage and denied actions:
 * treating that answer as a transcript would invite settlement to believe it
 * observed evidence the backend never produced.
 *
 * The envelope keeps the common lifecycle facts in one shape and binds the
 * evidence payload to the backend that actually produced it:
 *
 * - `pi` / `pi-transcript` carries the message transcript and nothing else is
 *   claimed.
 * - `agy` / `agy-result` carries the normalized answer (`response`,
 *   `structuredOutput`, `deniedActions`) and no transcript.
 *
 * The evidence marker is the capability, not a quality judgment. A settlement
 * rule that needs Pi transcript evidence must refuse an `agy-result` envelope
 * rather than synthesize messages from it.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import {
  nonEmptyOf,
  type DomainResult,
  type NonEmpty,
} from "./orchestration-contract";
import {
  isPlainRecord,
  parseExactRecord,
  type UnknownRecord,
} from "./plain-record";

export const WORKER_RESULT_SCHEMA_VERSION = 1 as const;
export type WorkerResultSchemaVersion = typeof WORKER_RESULT_SCHEMA_VERSION;

export const WORKER_BACKENDS = Object.freeze(["pi", "agy"] as const);
export type WorkerBackend = (typeof WORKER_BACKENDS)[number];

export const WORKER_EVIDENCE_CAPABILITIES = Object.freeze({
  pi: "pi-transcript",
  agy: "agy-result",
} as const);
export type WorkerEvidenceCapability = (typeof WORKER_EVIDENCE_CAPABILITIES)[WorkerBackend];

/** A finished worker's messages, with what they can prove. Neither means anything without the other. */
export type WorkerMessages = Readonly<{ evidence: WorkerEvidenceCapability; messages: unknown }>;

export const WORKER_OUTCOMES = Object.freeze([
  "success",
  "failed",
  "aborted",
  "timed-out",
  "soft-denied",
] as const);
export type WorkerOutcome = (typeof WORKER_OUTCOMES)[number];

export type WorkerUsage = Readonly<{
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}>;

export const WORKER_USAGE_FIELDS = Object.freeze([
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cost",
  "contextTokens",
  "turns",
] as const);

export const EMPTY_WORKER_USAGE: WorkerUsage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
  turns: 0,
});

type WorkerResultCommon = Readonly<{
  schemaVersion: WorkerResultSchemaVersion;
  agent: string;
  task: string;
  outcome: WorkerOutcome;
  exitCode: number;
  stopReason: string | null;
  errorMessage: string | null;
  model: string | null;
  usage: WorkerUsage;
}>;

/** A completed Pi subagent: the evidence is its message transcript. */
export type PiTranscriptWorkerResult = WorkerResultCommon & Readonly<{
  backend: "pi";
  evidence: "pi-transcript";
  messages: readonly unknown[];
}>;

/** A completed headless agy worker: the evidence is its normalized result. */
export type AgyResultWorkerResult = WorkerResultCommon & Readonly<{
  backend: "agy";
  evidence: "agy-result";
  conversationId: string | null;
  response: string | null;
  structuredOutput: unknown;
  deniedActions: readonly unknown[];
  durationSeconds: number | null;
  numTurns: number | null;
}>;

export type WorkerResult = PiTranscriptWorkerResult | AgyResultWorkerResult;

/** The raw lifecycle outcome a headless agy worker reports before neutral mapping. */
export const AGY_WORKER_OUTCOMES = Object.freeze([
  "success",
  "soft_denied",
  "timeout",
  "error",
] as const);
export type AgyWorkerOutcome = (typeof AGY_WORKER_OUTCOMES)[number];

const AGY_OUTCOME_TO_WORKER_OUTCOME = Object.freeze({
  success: "success",
  soft_denied: "soft-denied",
  timeout: "timed-out",
  error: "failed",
} as const satisfies Record<AgyWorkerOutcome, WorkerOutcome>);

export type PiWorkerResultInput = Readonly<{
  agent: string;
  task: string;
  exitCode: number;
  stopReason?: string | null;
  errorMessage?: unknown;
  messages: readonly unknown[];
  model?: string | null;
  usage?: WorkerUsage | null;
}>;

export type AgyWorkerResultInput = Readonly<{
  agent: string;
  task: string;
  outcome: AgyWorkerOutcome;
  stopReason?: string | null;
  errorMessage?: string | null;
  model?: string | null;
  usage?: WorkerUsage | null;
  conversationId?: string | null;
  response?: string | null;
  structuredOutput?: unknown;
  deniedActions?: readonly unknown[] | null;
  durationSeconds?: number | null;
  numTurns?: number | null;
}>;

export type WorkerResultParseError = Readonly<{
  kind: "invalid-worker-result";
  issues: NonEmpty<string>;
}>;

const WORKER_RESULT_COMMON_FIELDS = Object.freeze([
  "schemaVersion",
  "backend",
  "evidence",
  "agent",
  "task",
  "outcome",
  "exitCode",
  "stopReason",
  "errorMessage",
  "model",
  "usage",
] as const);

export const PI_WORKER_RESULT_FIELDS = Object.freeze([
  ...WORKER_RESULT_COMMON_FIELDS,
  "messages",
] as const);

export const AGY_WORKER_RESULT_FIELDS = Object.freeze([
  ...WORKER_RESULT_COMMON_FIELDS,
  "conversationId",
  "response",
  "structuredOutput",
  "deniedActions",
  "durationSeconds",
  "numTurns",
] as const);

const accept = <T>(value: T): DomainResult<T, WorkerResultParseError> => ({ ok: true, value });

const refuse = (issue: string): DomainResult<never, WorkerResultParseError> => Object.freeze({
  ok: false as const,
  error: Object.freeze({
    kind: "invalid-worker-result" as const,
    issues: nonEmptyOf(issue),
  }),
});

const refuseAll = (issues: readonly string[]): DomainResult<never, WorkerResultParseError> => Object.freeze({
  ok: false as const,
  error: Object.freeze({
    kind: "invalid-worker-result" as const,
    issues: nonEmptyOf(issues[0] ?? "worker result is invalid", ...issues.slice(1)),
  }),
});

const describeWire = (value: unknown): string => {
  if (value === undefined) return "undefined";
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  return typeof value;
};

const isWorkerOutcome = (value: unknown): value is WorkerOutcome =>
  typeof value === "string" && (WORKER_OUTCOMES as readonly string[]).includes(value);

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isNonNegativeFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isNonNegativeSafeIntegerOrNull = (value: unknown): value is number | null =>
  value === null || isNonNegativeSafeInteger(value);

const isNonNegativeFiniteNumberOrNull = (value: unknown): value is number | null =>
  value === null || isNonNegativeFiniteNumber(value);

const parseUsage = (raw: unknown): DomainResult<WorkerUsage, WorkerResultParseError> => {
  if (!isPlainRecord(raw)) return refuse("usage must be a plain object");
  const exact = parseExactRecord(raw, WORKER_USAGE_FIELDS, "worker result usage");
  if (!exact.ok) {
    if (exact.problem === "not-plain-record") return refuse("usage must be a plain object");
    return refuseAll(exact.errors);
  }
  const record = exact.value;
  const input = record.input;
  if (!isNonNegativeSafeInteger(input)) return refuse("usage.input must be a non-negative safe integer");
  const output = record.output;
  if (!isNonNegativeSafeInteger(output)) return refuse("usage.output must be a non-negative safe integer");
  const cacheRead = record.cacheRead;
  if (!isNonNegativeSafeInteger(cacheRead)) return refuse("usage.cacheRead must be a non-negative safe integer");
  const cacheWrite = record.cacheWrite;
  if (!isNonNegativeSafeInteger(cacheWrite)) return refuse("usage.cacheWrite must be a non-negative safe integer");
  const cost = record.cost;
  if (!isNonNegativeFiniteNumber(cost)) return refuse("usage.cost must be a finite non-negative number");
  const contextTokens = record.contextTokens;
  if (!isNonNegativeSafeInteger(contextTokens)) return refuse("usage.contextTokens must be a non-negative safe integer");
  const turns = record.turns;
  if (!isNonNegativeSafeInteger(turns)) return refuse("usage.turns must be a non-negative safe integer");
  return accept(Object.freeze({ input, output, cacheRead, cacheWrite, cost, contextTokens, turns }));
};

const parseCommon = (
  record: UnknownRecord,
  backend: WorkerBackend,
): DomainResult<WorkerResultCommon, WorkerResultParseError> => {
  const version = record.schemaVersion;
  if (version !== WORKER_RESULT_SCHEMA_VERSION) {
    return refuse(`schemaVersion must be ${WORKER_RESULT_SCHEMA_VERSION}, got ${describeWire(version)}`);
  }
  const expectedEvidence = WORKER_EVIDENCE_CAPABILITIES[backend];
  const evidence = record.evidence;
  if (evidence !== expectedEvidence) {
    return refuse(`evidence must be ${JSON.stringify(expectedEvidence)} for backend ${JSON.stringify(backend)}, got ${describeWire(evidence)}`);
  }
  const agent = record.agent;
  if (typeof agent !== "string" || agent.trim() === "") return refuse("agent must be a non-empty string");
  const task = record.task;
  if (typeof task !== "string") return refuse("task must be a string");
  const outcome = record.outcome;
  if (!isWorkerOutcome(outcome)) {
    return refuse(`outcome must be one of ${WORKER_OUTCOMES.join(", ")}, got ${describeWire(outcome)}`);
  }
  const exitCode = record.exitCode;
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) {
    return refuse("exitCode must be a finite safe integer");
  }
  const stopReason = record.stopReason;
  if (!isStringOrNull(stopReason)) return refuse(`stopReason must be a string or null, got ${describeWire(stopReason)}`);
  const errorMessage = record.errorMessage;
  if (!isStringOrNull(errorMessage)) return refuse(`errorMessage must be a string or null, got ${describeWire(errorMessage)}`);
  const model = record.model;
  if (!isStringOrNull(model)) return refuse(`model must be a string or null, got ${describeWire(model)}`);
  const usage = parseUsage(record.usage);
  if (!usage.ok) return usage;
  return accept(Object.freeze({
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    agent,
    task,
    outcome,
    exitCode,
    stopReason,
    errorMessage,
    model,
    usage: usage.value,
  }));
};

const parsePiVariant = (
  record: UnknownRecord,
  common: WorkerResultCommon,
): DomainResult<PiTranscriptWorkerResult, WorkerResultParseError> => {
  const rawMessages = record.messages;
  if (!Array.isArray(rawMessages)) return refuse("messages must be an array for a pi-transcript result");
  const messages: readonly unknown[] = Object.freeze(rawMessages.map((item: unknown) => item));
  return accept(Object.freeze({
    ...common,
    backend: "pi" as const,
    evidence: "pi-transcript" as const,
    messages,
  }));
};

const parseAgyVariant = (
  record: UnknownRecord,
  common: WorkerResultCommon,
): DomainResult<AgyResultWorkerResult, WorkerResultParseError> => {
  const conversationId = record.conversationId;
  if (!isStringOrNull(conversationId)) {
    return refuse(`conversationId must be a string or null, got ${describeWire(conversationId)}`);
  }
  const response = record.response;
  if (!isStringOrNull(response)) return refuse(`response must be a string or null, got ${describeWire(response)}`);
  const structuredOutput = record.structuredOutput;
  if (structuredOutput === undefined) return refuse("structuredOutput must be a JSON value or null");
  const rawDeniedActions = record.deniedActions;
  if (!Array.isArray(rawDeniedActions)) return refuse("deniedActions must be an array");
  const deniedActions: readonly unknown[] = Object.freeze(rawDeniedActions.map((item: unknown) => item));
  const durationSeconds = record.durationSeconds;
  if (!isNonNegativeFiniteNumberOrNull(durationSeconds)) {
    return refuse(`durationSeconds must be a finite non-negative number or null, got ${describeWire(durationSeconds)}`);
  }
  const numTurns = record.numTurns;
  if (!isNonNegativeSafeIntegerOrNull(numTurns)) {
    return refuse(`numTurns must be a non-negative safe integer or null, got ${describeWire(numTurns)}`);
  }
  return accept(Object.freeze({
    ...common,
    backend: "agy" as const,
    evidence: "agy-result" as const,
    conversationId,
    response,
    structuredOutput,
    deniedActions,
    durationSeconds,
    numTurns,
  }));
};

/**
 * Parse an untrusted wire envelope into a WorkerResult.
 *
 * Backend and evidence must agree: an agy answer cannot be advertised as a
 * Pi transcript (or vice versa). Variant field sets are exact, so a Pi
 * transcript cannot carry agy-only fields and an agy result cannot smuggle a
 * `messages` transcript.
 */
export function parseWorkerResult(raw: unknown): DomainResult<WorkerResult, WorkerResultParseError> {
  if (!isPlainRecord(raw)) return refuse("worker result must be a plain object");
  const backend = raw.backend;
  if (backend !== "pi" && backend !== "agy") {
    return refuse(`backend must be one of ${WORKER_BACKENDS.join(", ")}, got ${describeWire(backend)}`);
  }
  const fields = backend === "pi" ? PI_WORKER_RESULT_FIELDS : AGY_WORKER_RESULT_FIELDS;
  const exact = parseExactRecord(raw, fields, "worker result");
  if (!exact.ok) {
    if (exact.problem === "not-plain-record") return refuse("worker result must be a plain object");
    return refuseAll(exact.errors);
  }
  const common = parseCommon(exact.value, backend);
  if (!common.ok) return common;
  return backend === "pi"
    ? parsePiVariant(exact.value, common.value)
    : parseAgyVariant(exact.value, common.value);
}

/** Map a Pi subagent result into the transitive envelope: transcript evidence only. */
export function piWorkerResultOf(input: PiWorkerResultInput): PiTranscriptWorkerResult {
  const stopReason = input.stopReason ?? null;
  const errorMessage = typeof input.errorMessage === "string" ? input.errorMessage : null;
  return Object.freeze({
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    backend: "pi" as const,
    evidence: "pi-transcript" as const,
    agent: input.agent,
    task: input.task,
    outcome: piWorkerOutcome({ exitCode: input.exitCode, stopReason }),
    exitCode: input.exitCode,
    stopReason,
    errorMessage,
    model: input.model ?? null,
    usage: input.usage ?? EMPTY_WORKER_USAGE,
    messages: Object.freeze([...input.messages]),
  });
}

/** Map a normalized agy worker result into the envelope: answer evidence only. */
export function agyWorkerResultOf(input: AgyWorkerResultInput): AgyResultWorkerResult {
  const outcome = AGY_OUTCOME_TO_WORKER_OUTCOME[input.outcome];
  const deniedActions: readonly unknown[] = input.deniedActions === null || input.deniedActions === undefined
    ? Object.freeze([])
    : Object.freeze([...input.deniedActions]);
  return Object.freeze({
    schemaVersion: WORKER_RESULT_SCHEMA_VERSION,
    backend: "agy" as const,
    evidence: "agy-result" as const,
    agent: input.agent,
    task: input.task,
    outcome,
    exitCode: agyWorkerExitCode(outcome),
    stopReason: input.stopReason ?? (outcome === "success" ? "stop" : "error"),
    errorMessage: input.errorMessage ?? null,
    model: input.model ?? null,
    usage: input.usage ?? EMPTY_WORKER_USAGE,
    conversationId: input.conversationId ?? null,
    response: input.response ?? null,
    structuredOutput: input.structuredOutput ?? null,
    deniedActions,
    durationSeconds: input.durationSeconds ?? null,
    numTurns: input.numTurns ?? null,
  });
}

const agyWorkerExitCode = (outcome: WorkerOutcome): number => {
  if (outcome === "success") return 0;
  if (outcome === "timed-out") return 124;
  return 1;
};

/** Only `success` settles evidence; soft-denial, timeout and abort all fail closed. */
export function workerResultFailed(result: WorkerResult): boolean {
  return result.outcome !== "success";
}

/** Map Pi's exit/stop lifecycle signals into the backend-neutral outcome. */
export function piWorkerOutcome(signals: Readonly<{ exitCode: number; stopReason?: string | null }>): WorkerOutcome {
  if (signals.stopReason === "aborted") return "aborted";
  if (signals.exitCode === 124) return "timed-out";
  if (signals.exitCode !== 0 || signals.stopReason === "error") return "failed";
  return "success";
}
