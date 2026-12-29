import { describe, expect, it } from "vitest";
import { CLI_BACKENDS } from "../../src/core/cli-backend";
import {
  cliWorkerResult,
  EMPTY_WORKER_USAGE,
  CLI_TRANSCRIPTS,
  isAnswerOnly,
  isEvidenceOf,
  WORKER_BACKENDS,
  WORKER_EVIDENCE,
  WORKER_EVIDENCE_CAPABILITIES,
  WORKER_OUTCOMES,
  type CliWorkerEnd,
} from "../../src/core/worker-result";

describe("evidence", () => {
  it("is a transcript for Pi and only an answer for every CLI backend", () => {
    expect(WORKER_BACKENDS.filter((backend) => isAnswerOnly(WORKER_EVIDENCE_CAPABILITIES[backend]))).toEqual([...CLI_BACKENDS]);
  });

  it("is a transcript for a program whose calls were judged, and none can say so for another", () => {
    expect(WORKER_EVIDENCE.filter((evidence) => !isAnswerOnly(evidence))).toEqual(["pi-transcript", "agy-transcript", "claude-transcript"]);
    expect(WORKER_BACKENDS.map((backend) => WORKER_EVIDENCE.filter((evidence) => isEvidenceOf(backend, evidence))))
      .toEqual([["pi-transcript"], ["agy-result", "agy-transcript"], ["claude-result", "claude-transcript"]]);
  });
});

describe("the result of a CLI worker", () => {
  it("carries the answer when there is one", () => {
    expect(cliWorkerResult({ backend: "claude", end: { kind: "answered", answer: "done" } })).toEqual({
      backend: "claude", evidence: "claude-result", outcome: "success", exitCode: 0, stopReason: "stop", answer: "done", messages: null,
      errorMessage: null, model: null, usage: EMPTY_WORKER_USAGE, stderr: "", outage: null, backendFailed: false,
    });
  });

  it.each(CLI_BACKENDS)("carries the transcript of work %s did, under the evidence that names it", (backend) => {
    const messages = [{ role: "assistant", content: [] }];
    expect(cliWorkerResult({ backend, end: { kind: "worked", answer: "done", messages } }))
      .toMatchObject({ evidence: CLI_TRANSCRIPTS[backend], outcome: "success", exitCode: 0, answer: "done", messages });
  });

  it("blames the backend, or the one model of it, only for a run it ended: never for one that answered or that the parent aborted", () => {
    for (const scope of ["backend", "model"] as const) {
      const blamed = (end: CliWorkerEnd) => cliWorkerResult({ backend: "agy", end, backendFailed: scope }).backendFailed;
      expect(blamed({ kind: "failed", outcome: "timed-out", error: "why" })).toBe(scope);
      expect(blamed({ kind: "failed", outcome: "aborted", error: "why" })).toBe(false);
      expect(blamed({ kind: "answered", answer: "done" })).toBe(false);
    }
  });

  it("never looks finished when the run failed", () => {
    for (const outcome of WORKER_OUTCOMES) {
      if (outcome === "success") continue;
      const result = cliWorkerResult({ backend: "agy", end: { kind: "failed", outcome, error: "why" } });
      expect(result).toMatchObject({ outcome, answer: null, messages: null, evidence: "agy-result", errorMessage: "why", stopReason: outcome === "aborted" ? "aborted" : "error" });
      expect(result.exitCode).toBe(outcome === "timed-out" ? 124 : 1);
    }
  });
});
