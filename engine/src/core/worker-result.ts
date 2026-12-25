/**
 * What a finished worker hands back, whichever backend ran it.
 *
 * A Pi subagent returns a full message transcript, so its result can be read for
 * tool calls, write targets and test evidence. A CLI backend
 * (`core/cli-backend.ts`) returns only its final answer: treating that answer
 * as a transcript would invite settlement to believe it observed evidence the
 * backend never produced. So a result names its evidence capability, and a
 * settlement rule that needs a transcript refuses one that is only an answer.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import type { CliBackend, CliOutage } from "./cli-backend";

export const WORKER_BACKENDS = Object.freeze(["pi", "agy", "claude"] as const);
export type WorkerBackend = (typeof WORKER_BACKENDS)[number];

export const WORKER_EVIDENCE_CAPABILITIES = Object.freeze({
  pi: "pi-transcript",
  agy: "agy-result",
  claude: "claude-result",
} as const);
export type WorkerEvidenceCapability = (typeof WORKER_EVIDENCE_CAPABILITIES)[WorkerBackend];

/** Whether a result with this evidence is a final answer and nothing more. */
export const isAnswerOnly = (evidence: WorkerEvidenceCapability): boolean => evidence !== WORKER_EVIDENCE_CAPABILITIES.pi;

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

export const EMPTY_WORKER_USAGE: WorkerUsage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
  turns: 0,
});

/** How a CLI worker's run ended: with an answer, or without one. */
export type CliWorkerEnd =
  | Readonly<{ kind: "answered"; answer: string }>
  | Readonly<{ kind: "failed"; outcome: Exclude<WorkerOutcome, "success">; error: string }>;

/** What the launch port hands the launcher for one finished CLI worker. */
export type CliWorkerResult = Readonly<{
  backend: CliBackend;
  evidence: (typeof WORKER_EVIDENCE_CAPABILITIES)[CliBackend];
  outcome: WorkerOutcome;
  exitCode: number;
  stopReason: "stop" | "error" | "aborted";
  answer: string | null;
  errorMessage: string | null;
  model: string | null;
  usage: WorkerUsage;
  stderr: string;
  /** Why the backend should get no more work for now, however this run ended. */
  outage: CliOutage | null;
  /** Whether the backend ended this run, and not the task or the parent: the task may then go to the next backend. */
  backendFailed: boolean;
}>;

export type CliWorkerRun = Readonly<{
  backend: CliBackend;
  end: CliWorkerEnd;
  model?: string | null;
  usage?: WorkerUsage;
  stderr?: string;
  outage?: CliOutage | null;
  /** Whether the backend was why there is no answer; nothing for a run that has one, or that the parent aborted. */
  backendFailed?: boolean;
}>;

const FAILED_EXIT: Readonly<Record<Exclude<WorkerOutcome, "success">, number>> = Object.freeze({
  failed: 1,
  aborted: 1,
  "timed-out": 124,
  "soft-denied": 1,
});

export function cliWorkerResult({ backend, end, model = null, usage = EMPTY_WORKER_USAGE, stderr = "", outage = null, backendFailed = false }: CliWorkerRun): CliWorkerResult {
  const common = {
    backend, evidence: WORKER_EVIDENCE_CAPABILITIES[backend], model, usage, stderr, outage,
    backendFailed: backendFailed && end.kind === "failed" && end.outcome !== "aborted",
  };
  return Object.freeze(end.kind === "answered"
    ? { ...common, outcome: "success", exitCode: 0, stopReason: "stop", answer: end.answer, errorMessage: null }
    : {
        ...common,
        outcome: end.outcome,
        exitCode: FAILED_EXIT[end.outcome],
        stopReason: end.outcome === "aborted" ? "aborted" : "error",
        answer: null,
        errorMessage: end.error,
      });
}

/** The result of a run the parent gave up on, also when its program never started. */
export const abortedCliWorkerResult = (backend: CliBackend, model: string): CliWorkerResult =>
  cliWorkerResult({ backend, end: { kind: "failed", outcome: "aborted", error: `${backend} was aborted` }, model });
