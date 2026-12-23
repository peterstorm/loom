/**
 * Request-bound capture of an answer-only agy worker result. A security
 * verification request is extraction-only and carries no read obligation, so
 * its agy final answer can fill the reserved slot without inventing Pi tool
 * evidence; the audit run then resumes and verifies the captured ballot.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSISTENT_SUBAGENT_STORES } from "../../src/config";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { openRegisteredRunDirectory } from "../../src/orchestration/run-directory-handle";
import { capturePiSubagentResult } from "../../../pi/review-capture";
import { piSpawnRosterId } from "../../../pi/tool-input";
import {
  SQLI,
  huntedRun,
  isolateSubagentDir,
  removeRuns,
} from "../handlers/security-audit-harness";
import {
  resumeVerification,
  startVerification,
  verificationPlan,
  verifierResult,
  vote,
} from "../handlers/security-verification-harness";

beforeEach(() => {
  isolateSubagentDir();
  vi.stubEnv(RUNS_ROOT_ENV, undefined);
  vi.stubEnv(RUN_DIR_ENV, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeRuns();
});

describe("capturing an agy worker's answer", () => {
  it("captures an extraction-only security verifier final answer into its reserved request slot", async () => {
    const run = await huntedRun({ units: 1 });
    const plan = await verificationPlan(run);
    if (plan === null) throw new Error("the audit owes no verification run");
    const batch = await startVerification(plan);
    const request = batch.requests?.[0];
    if (request === undefined) throw new Error("start printed no verifier request");
    const opened = openRegisteredRunDirectory(plan.runsRoot, join(plan.runsRoot, plan.run));
    if (!opened.ok) throw new Error(opened.error.message);
    const handle = opened.value;
    const issued = handle.readIssuedRequests();
    if (!issued.ok) throw new Error(issued.error.message);
    const authority = issued.value.find(({ requestId }) => requestId === request.authority.requestId);
    if (authority === undefined) throw new Error("the verifier request is not reserved in its run");

    const toolCallId = "agy-verifier-call";
    const recorded = await handle.recordHarnessCorrelator({
      schemaVersion: 1,
      harness: "pi",
      nativeId: piSpawnRosterId(toolCallId, 0, authority.role),
      requestId: authority.requestId,
      role: authority.role,
      attempt: authority.attempt,
    });
    if (!recorded.ok) throw new Error(recorded.error.message);
    const binding = Object.freeze({
      ...handle.identity,
      requestIds: Object.freeze([authority.requestId]),
      resultDigest: null,
    });
    const answer = verifierResult([vote(SQLI)]);
    const captured = await capturePiSubagentResult(
      toolCallId,
      0,
      authority.role,
      [{ role: "assistant", content: [{ type: "text", text: answer }] }],
      binding,
      null,
      "agy-result",
    );

    expect(captured.kind).toBe("captured");
    const transcriptPath = join(plan.runsRoot, plan.run, "transcripts", authority.slotId, `attempt-${authority.attempt}.raw`);
    expect(readFileSync(transcriptPath, "utf8")).toBe(answer);
    const attestations = readdirSync(PERSISTENT_SUBAGENT_STORES.captureAttestations.dir())
      .map((name) => JSON.parse(readFileSync(join(PERSISTENT_SUBAGENT_STORES.captureAttestations.dir(), name), "utf8")));
    expect(attestations).toEqual([
      expect.objectContaining({ harness: "pi", requestId: authority.requestId }),
    ]);

    const done = await resumeVerification(plan);
    expect(done.action?.kind).toBe("done");
  });
});
