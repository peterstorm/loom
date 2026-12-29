/**
 * What a finished worker hands back, whichever backend ran it.
 *
 * A Pi subagent returns a full message transcript, so its result can be read for
 * tool calls, write targets and test evidence. A CLI backend
 * (`core/cli-backend.ts`) returns only its final answer: treating that answer
 * as a transcript would invite settlement to believe it observed evidence the
 * backend never produced. So a result names its evidence capability, and a
 * settlement rule that needs a transcript refuses one that is only an answer.
 * A CLI program whose every call Loom's extension judged returns a transcript
 * (ADR-0184, ADR-0186), and says so by a capability of its own.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";
import type { CliBackend, CliOutage, OutageScope } from "./cli-backend";

export const WORKER_BACKENDS = Object.freeze(["pi", "agy", "claude"] as const);
export type WorkerBackend = (typeof WORKER_BACKENDS)[number];

/** What a result of each backend proves when it says nothing more. */
export const WORKER_EVIDENCE_CAPABILITIES = Object.freeze({
  pi: "pi-transcript",
  agy: "agy-result",
  claude: "claude-result",
} as const);
/** The messages of a CLI program whose calls were judged as a Pi child's are (`core/cli-child-record.ts`). */
export const CLI_TRANSCRIPTS = Object.freeze({ agy: "agy-transcript", claude: "claude-transcript" } as const satisfies Record<CliBackend, string>);
type CliTranscript = (typeof CLI_TRANSCRIPTS)[CliBackend];
export type WorkerEvidenceCapability = (typeof WORKER_EVIDENCE_CAPABILITIES)[WorkerBackend] | CliTranscript;

export const WORKER_EVIDENCE: readonly WorkerEvidenceCapability[] = Object.freeze([...Object.values(WORKER_EVIDENCE_CAPABILITIES), ...Object.values(CLI_TRANSCRIPTS)]);

/** Whether a result of `backend` can carry this evidence. */
export const isEvidenceOf = (backend: WorkerBackend, evidence: WorkerEvidenceCapability): boolean =>
  evidence === WORKER_EVIDENCE_CAPABILITIES[backend] || (backend !== "pi" && evidence === CLI_TRANSCRIPTS[backend]);

/** Whether a result with this evidence is a final answer and nothing more. */
export const isAnswerOnly = (evidence: WorkerEvidenceCapability): boolean =>
  evidence === WORKER_EVIDENCE_CAPABILITIES.agy || evidence === WORKER_EVIDENCE_CAPABILITIES.claude;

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

/** How a CLI worker's run ended: with an answer, with work done and the transcript of it, or without either. */
export type CliWorkerEnd =
  | Readonly<{ kind: "answered"; answer: string }>
  | Readonly<{ kind: "worked"; answer: string; messages: readonly unknown[] }>
  | Readonly<{ kind: "failed"; outcome: Exclude<WorkerOutcome, "success">; error: string }>;

/** What the launch port hands the launcher for one finished CLI worker. */
export type CliWorkerResult = Readonly<{
  backend: CliBackend;
  evidence: Exclude<WorkerEvidenceCapability, typeof WORKER_EVIDENCE_CAPABILITIES.pi>;
  outcome: WorkerOutcome;
  exitCode: number;
  stopReason: "stop" | "error" | "aborted";
  answer: string | null;
  /** The transcript in Pi's messages, which `evidence` then names; null for a run that has only its answer. */
  messages: readonly unknown[] | null;
  errorMessage: string | null;
  model: string | null;
  usage: WorkerUsage;
  stderr: string;
  /** Why the backend should get no more work for now, however this run ended. */
  outage: CliOutage | null;
  /** What of the backend ended this run, and not the task or the parent: the task may then go to its next model, or only past all of them. */
  backendFailed: OutageScope | false;
}>;

export type CliWorkerRun = Readonly<{
  backend: CliBackend;
  end: CliWorkerEnd;
  model?: string | null;
  usage?: WorkerUsage;
  stderr?: string;
  outage?: CliOutage | null;
  /** What of the backend was why there is no answer; nothing for a run that has one, or that the parent aborted. */
  backendFailed?: OutageScope | false;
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
    backendFailed: end.kind === "failed" && end.outcome !== "aborted" ? backendFailed : false,
  };
  const succeeded = { ...common, outcome: "success", exitCode: 0, stopReason: "stop", errorMessage: null } as const;
  return match(end)
    .returnType<CliWorkerResult>()
    .with({ kind: "answered" }, ({ answer }) => Object.freeze({ ...succeeded, answer, messages: null }))
    .with({ kind: "worked" }, ({ answer, messages }) => Object.freeze({ ...succeeded, evidence: CLI_TRANSCRIPTS[backend], answer, messages }))
    .with({ kind: "failed" }, ({ outcome, error }) => Object.freeze({
      ...common,
      outcome,
      exitCode: FAILED_EXIT[outcome],
      stopReason: outcome === "aborted" ? "aborted" : "error",
      answer: null,
      messages: null,
      errorMessage: error,
    }))
    .exhaustive();
}

/** The result of a run the parent gave up on, also when its program never started. */
export const abortedCliWorkerResult = (backend: CliBackend, model: string): CliWorkerResult =>
  cliWorkerResult({ backend, end: { kind: "failed", outcome: "aborted", error: `${backend} was aborted` }, model });
