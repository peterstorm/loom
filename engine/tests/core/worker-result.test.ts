import { describe, expect, it } from "vitest";
import { CLI_BACKENDS } from "../../src/core/cli-backend";
import {
  cliWorkerResult,
  EMPTY_WORKER_USAGE,
  isAnswerOnly,
  WORKER_BACKENDS,
  WORKER_EVIDENCE_CAPABILITIES,
  WORKER_OUTCOMES,
  type CliWorkerEnd,
} from "../../src/core/worker-result";

describe("evidence", () => {
  it("is a transcript for Pi and only an answer for every CLI backend", () => {
    expect(WORKER_BACKENDS.filter((backend) => isAnswerOnly(WORKER_EVIDENCE_CAPABILITIES[backend]))).toEqual([...CLI_BACKENDS]);
  });
});

describe("the result of a CLI worker", () => {
  it("carries the answer when there is one", () => {
    expect(cliWorkerResult({ backend: "claude", end: { kind: "answered", answer: "done" } })).toEqual({
      backend: "claude", evidence: "claude-result", outcome: "success", exitCode: 0, stopReason: "stop", answer: "done",
      errorMessage: null, model: null, usage: EMPTY_WORKER_USAGE, stderr: "", outage: null, backendFailed: false,
    });
  });

  it("blames the backend only for a run it ended: never for one that answered or that the parent aborted", () => {
    const blamed = (end: CliWorkerEnd) => cliWorkerResult({ backend: "agy", end, backendFailed: true }).backendFailed;
    expect(blamed({ kind: "failed", outcome: "timed-out", error: "why" })).toBe(true);
    expect(blamed({ kind: "failed", outcome: "aborted", error: "why" })).toBe(false);
    expect(blamed({ kind: "answered", answer: "done" })).toBe(false);
  });

  it("never looks finished when the run failed", () => {
    for (const outcome of WORKER_OUTCOMES) {
      if (outcome === "success") continue;
      const result = cliWorkerResult({ backend: "agy", end: { kind: "failed", outcome, error: "why" } });
      expect(result).toMatchObject({ outcome, answer: null, errorMessage: "why", stopReason: outcome === "aborted" ? "aborted" : "error" });
      expect(result.exitCode).toBe(outcome === "timed-out" ? 124 : 1);
    }
  });
});
