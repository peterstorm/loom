/**
 * The Pi spawn boundary records each child's emission admission with its
 * correlator (`recordPiSpawnCorrelators`, PR #179 review), so capture reads the
 * decision the child was dispatched under (`admittedEmission`) instead of
 * resolving the route again when the result arrives.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { issueEmissionBinding } from "../../src/core/emission-tool";
import { issuedReviewerPayloadClaim } from "../../src/core/issued-emission-capability";
import { DESKTOP_VLLM_ROUTE } from "../../src/core/model-profiles";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { ANSWER_FORMATS } from "../../src/core/answer-formats";
import { issuedRequestInstruction } from "../../src/core/issued-request-task";
import { renderReviewRequestMarker } from "../../src/core/review-request-marker";
import { frameText, specCheckRetryAppendixFrame } from "../../src/core/reviewer-retry";
import { issuedTaskForDispatch } from "../../src/core/spawn-task-text";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import type { AdmittedSpawnItem } from "../../src/core/spawn-admission";
import { RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { createRunDirectory, openRegisteredRunDirectory, parseRunDirectoryReference, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { expandReviewRequest, renderExtractionOnlyTask } from "../../src/handlers/helpers/programs";
import { appendRefutationRejection } from "../../src/handlers/helpers/programs/refutation-requests";
import {
  classifyPiIssuedReviewRequest,
  qualifyPiIssuedReviewRequest,
  recordPiSpawnCorrelators,
  withdrawPiAttemptClaim,
  withdrawPiUndispatchedAttempt,
} from "../../../pi/review-run-authority";
import type { PiAttemptClaim } from "../../../pi/spawn-claims";
import { ok, type SessionRunBinding } from "../../src/orchestration/session-run-bindings";
import { piSpawnRosterId } from "../../../pi/tool-input";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { catalogAuthority } from "../fixtures/reviewer-request";
import { nativeLegacyRepository, startNativeLegacyReviewIn } from "../fixtures/standalone-native-history";
import { withEnvOverlay, withEnvOverlaySync } from "../fixtures/env-overlay";
import { hostileServedRouting } from "../fixtures/hostile-served-routing";

/** These tests judge the correlator, not the spawn ledger that owns attempt claims. */
const IGNORE_ATTEMPT_CLAIMS = async (): Promise<void> => {};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const RUN = "run.spawn-correlator";

/** A minimal parsed registration, as the spawn-task render requires: the
 *  extraction-only arm re-renders through `renderExtractionOnlyTask`, whose
 *  reviewer bootstrap reads the run's program registration. */
const WAVE_REGISTRATION = Object.freeze({
  schemaVersion: 1 as const,
  kind: "wave-gate" as const,
  input: { wave: 1 },
  taskIds: ["T1"],
  authorityDigest: "b".repeat(64),
});

async function stagedRun(request: AgentRequestAuthority): Promise<Readonly<{
  runsRoot: string;
  handle: RunDirHandle;
}>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-spawn-correlator-"));
  cleanups.push(() => rmSync(runsRoot, { recursive: true, force: true }));
  const created = createRunDirectory(runsRoot, RUN);
  if (!created.ok) throw new Error(created.error.message);
  const registered = await created.value.registerProgram(WAVE_REGISTRATION);
  if (!registered.ok) throw new Error(registered.error.message);
  const reserved = await created.value.reserveRequest(request);
  if (!reserved.ok) throw new Error(reserved.error.message);
  return Object.freeze({ runsRoot, handle: created.value });
}

const task = (request: AgentRequestAuthority): string =>
  [`LOOM_REQUEST_ID: ${request.requestId}`, `LOOM_CONTEXT_DIGEST: ${request.contextDigest}`, "Review the issued request"].join("\n");

const MARKER = "LOOM_REVIEW_CONTEXT: standalone";

/** A run whose registration IS a standalone program: a genuine archived
 *  issuance over the fixture repository, so the class its renders carry is the
 *  production preparation's own frozen program rather than a fixture's claim. */
async function stagedStandaloneRun(judge: AgentRequestAuthority): Promise<Readonly<{
  runsRoot: string;
  run: string;
  issued: string;
}>> {
  const run = "run.spawn-correlator-standalone";
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-spawn-correlator-standalone-"));
  cleanups.push(() => rmSync(runsRoot, { recursive: true, force: true }));
  const created = createRunDirectory(runsRoot, run);
  if (!created.ok) throw new Error(created.error.message);
  const reserved = await created.value.reserveRequest(judge);
  if (!reserved.ok) throw new Error(reserved.error.message);
  // The preparation freezes the scope's files from the ambient repository.
  const repository = nativeLegacyRepository("spawn-correlator");
  cleanups.push(() => rmSync(repository, { recursive: true, force: true }));
  await startNativeLegacyReviewIn(repository, created.value);
  return Object.freeze({
    runsRoot,
    run,
    issued: renderExtractionOnlyTask({ handle: created.value, authority: judge }).task,
  });
}

describe("recording the admission decision with a Pi spawn correlator", () => {
  it("records an emission-enabled child with the route it was admitted on", async () => {
    const request = agentRequestAuthority(RUN);
    const { runsRoot } = await stagedRun(request);
    const claim = issuedReviewerPayloadClaim({ schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 }, request);
    const binding = issueEmissionBinding({ requestId: claim.requestId, kind: claim.producerKind, version: claim.version, schemaDigest: claim.schemaDigest });
    if (!binding.ok) throw new Error(binding.error.message);
    const admitted: AdmittedSpawnItem = {
      item: { agent: "code-reviewer", task: task(request) },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "emission-enabled", binding: binding.value, contextDigest: request.contextDigest, route: DESKTOP_VLLM_ROUTE },
    };
    const rosterId = piSpawnRosterId("call-enabled", 0, "code-reviewer");
    const rawInput = { agent: "code-reviewer", task: task(request) };

    await withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-enabled", rawInput, IGNORE_ATTEMPT_CLAIMS));

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", rosterId)).toMatchObject({
      ok: true,
      value: {
        requestId: request.requestId,
        admittedEmission: { kind: "enabled", route: { provider: DESKTOP_VLLM_ROUTE.provider, model: DESKTOP_VLLM_ROUTE.model } },
      },
    });
    // The emission-enabled arm never re-renders: the child is dispatched with
    // the exact task text admission authenticated.
    expect(rawInput.task).toBe(task(request));
  });

  it("records a child admitted without the emission tool as not-enabled", async () => {
    // A Refutation Panel verifier is outside the reviewer emission gate and
    // carries no Wave subject, so its canonical re-render reads no packet.
    const request = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:1",
      runId: RUN,
    });
    const { runsRoot, handle } = await stagedRun(request);
    // The issued task is what publication renders and reserves; Pi dispatches
    // those bytes verbatim.
    const issued = renderExtractionOnlyTask({ handle, authority: request }).task;
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: issued },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-not-enabled", 0, "review-verifier-agent");
    const rawInput = { agent: "review-verifier-agent", task: issued };

    await withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-not-enabled", rawInput, IGNORE_ATTEMPT_CLAIMS));

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", rosterId))
      .toMatchObject({ ok: true, value: { requestId: request.requestId, admittedEmission: { kind: "not-enabled" } } });
    // The extraction-only arm dispatches the engine's own bytes VERBATIM once
    // the fresh render reproduces their head; it never re-prompts the child with
    // a render the engine did not issue.
    expect(rawInput.task).toBe(issued);
    expect(rawInput.task).toContain(issuedRequestInstruction(request));
    expect(rawInput.task).not.toContain("Review the issued request");
  });

  it("dispatches an issued attempt-2 extraction-only retry verbatim, appendix included", async () => {
    // The defect C3 closes: the old fallback re-rendered an attempt-2 request
    // with the ATTEMPT-1 instruction and dispatched it, dropping the retry
    // appendix the child needed. The issued retry text is now what is sent, and
    // it is proved against the rejection the run journaled before publication.
    const retry = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:1",
      runId: RUN,
    });
    const attemptTwo = { ...retry, attempt: 2 as const };
    const { runsRoot, handle } = await stagedRun(attemptTwo);
    const diagnostic = "REFUTATION_VERDICT payload could not be parsed";
    await appendRefutationRejection(handle, attemptTwo, diagnostic);
    const issued = renderExtractionOnlyTask({
      handle,
      authority: attemptTwo,
      appendix: { kind: "refutation-retry", diagnostic },
    }).task;
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: issued },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-not-enabled-retry", 0, "review-verifier-agent");
    const rawInput = { agent: "review-verifier-agent", task: issued };

    await withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-not-enabled-retry", rawInput, IGNORE_ATTEMPT_CLAIMS));

    expect(rawInput.task).toBe(issued);
    expect(rawInput.task).toContain(diagnostic);
    expect(rawInput.task).toContain(issuedRequestInstruction(attemptTwo));
  });

  it("refuses an issued attempt-2 retry the run holds no rejection record for", async () => {
    // A retry published by an engine that recorded nothing cannot be proved
    // against the run: dispatching it would prompt the child with text no
    // durable fact justifies, so the boundary refuses instead.
    const attemptTwo = {
      ...catalogAuthority({
        role: "review-verifier-agent",
        program: "refutation-panel",
        requestId: "request:panel-verifier:1",
        runId: RUN,
      }),
      attempt: 2 as const,
    };
    const { runsRoot, handle } = await stagedRun(attemptTwo);
    const issued = renderExtractionOnlyTask({
      handle,
      authority: attemptTwo,
      appendix: { kind: "refutation-retry", diagnostic: "no verdict object" },
    }).task;
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: issued },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-unrecorded-retry", 0, "review-verifier-agent");

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-unrecorded-retry", { agent: "review-verifier-agent", task: issued }, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/has no durable rejection record/);

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", rosterId)).toMatchObject({ ok: true, value: null });
  });

  it("refuses an issued attempt-2 tail that is not the journaled rejection's words", async () => {
    const attemptTwo = {
      ...catalogAuthority({
        role: "review-verifier-agent",
        program: "refutation-panel",
        requestId: "request:panel-verifier:1",
        runId: RUN,
      }),
      attempt: 2 as const,
    };
    const { runsRoot, handle } = await stagedRun(attemptTwo);
    await appendRefutationRejection(handle, attemptTwo, "no verdict object");
    const issued = renderExtractionOnlyTask({
      handle,
      authority: attemptTwo,
      appendix: { kind: "refutation-retry", diagnostic: "its verdict payload could not be parsed" },
    }).task;
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: issued },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-rewritten-tail", 0, "review-verifier-agent");

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-rewritten-tail", { agent: "review-verifier-agent", task: issued }, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/is not the one the request licenses[\s\S]*its verdict payload could not be parsed/);
  });

  it("refuses a caller-authored body for an issued extraction-only request, leaving no correlator", async () => {
    const request = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:1",
      runId: RUN,
    });
    const { runsRoot } = await stagedRun(request);
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: task(request) },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-not-enabled-refused", 0, "review-verifier-agent");
    const rawInput = { agent: "review-verifier-agent", task: task(request) };

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-not-enabled-refused", rawInput, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/does not begin with the fresh render/);

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    // A refused dispatch leaves no correlator behind: admission evidence must
    // never claim a child the engine declined to spawn.
    expect(opened.value.readHarnessCorrelator("pi", rosterId)).toMatchObject({ ok: true, value: null });
  });

  it("a refused batch item leaves no correlator for its admitted sibling either", async () => {
    const first = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:1",
      runId: RUN,
    });
    const second = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:2",
      runId: RUN,
    });
    const { runsRoot, handle } = await stagedRun(first);
    const secondReserved = await handle.reserveRequest(second);
    if (!secondReserved.ok) throw new Error(secondReserved.error.message);
    const firstIssued = renderExtractionOnlyTask({ handle, authority: first }).task;
    const items: AdmittedSpawnItem[] = [
      { item: { agent: "review-verifier-agent", task: firstIssued }, taskExecutionSpawn: { kind: "non-implementation" }, emissionExpectation: { kind: "no-emission-tool" } },
      { item: { agent: "review-verifier-agent", task: task(second) }, taskExecutionSpawn: { kind: "non-implementation" }, emissionExpectation: { kind: "no-emission-tool" } },
    ];
    const rosterIds = [
      piSpawnRosterId("call-batch-refused", 0, "review-verifier-agent"),
      piSpawnRosterId("call-batch-refused", 1, "review-verifier-agent"),
    ];
    const rawInput = { agentScope: "user", tasks: [
      { agent: "review-verifier-agent", task: firstIssued },
      { agent: "review-verifier-agent", task: task(second) },
    ] };

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators(items, rosterIds, "session-batch-refused", rawInput, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/does not begin with the fresh render/);

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    // Dispatch decisions are made for the whole batch before any correlator is
    // written: the sibling the engine WOULD have dispatched carries no admission
    // evidence either, because the tool call that would have spawned it was
    // refused as a whole.
    expect(opened.value.readHarnessCorrelator("pi", rosterIds[0])).toMatchObject({ ok: true, value: null });
    expect(opened.value.readHarnessCorrelator("pi", rosterIds[1])).toMatchObject({ ok: true, value: null });
  });
});

/**
 * ADR-0212 changed what an issued request says. A run may have printed one
 * before the engine that says it was in use, and dispatch it after.
 */
describe("a request printed before the engine stated its answer format", () => {
  async function dispatch(runsRoot: string, request: AgentRequestAuthority, call: string, text: string) {
    const rosterId = piSpawnRosterId(call, 0, request.role);
    const item = { agent: request.role, task: text };
    await withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () => recordPiSpawnCorrelators(
      [{ item, taskExecutionSpawn: { kind: "non-implementation" }, emissionExpectation: { kind: "no-emission-tool" } }],
      [rosterId], `session-${call}`, item, IGNORE_ATTEMPT_CLAIMS));
  }
  const issuedFormat = (request: AgentRequestAuthority): string => {
    const answer = ANSWER_FORMATS[request.role];
    if (answer.kind !== "issued") throw new Error(`${request.role} is not told in its request`);
    return answer.format;
  };
  const correlated = (handle: RunDirHandle, request: AgentRequestAuthority, call: string) =>
    handle.readHarnessCorrelator("pi", piSpawnRosterId(call, 0, request.role));

  it("dispatches a marker as the running engine composes it: the marker names the request, not its words", async () => {
    const request = catalogAuthority({ role: "review-verifier-agent", program: "refutation-panel", requestId: "request:panel-verifier:1", runId: RUN });
    const { runsRoot, handle } = await stagedRun(request);
    const expansion = await expandReviewRequest({
      task: renderReviewRequestMarker(request.requestId), agent: request.role, harness: "pi",
      explicit: ok({ runsRoot, runDirectory: join(runsRoot, RUN) }), bindings: () => ok([]),
    });
    if (expansion.kind !== "expanded") throw new Error(`expected an expansion, got ${JSON.stringify(expansion)}`);
    expect(expansion.task).toContain(issuedFormat(request));
    await dispatch(runsRoot, request, "call-marker", expansion.task);
    expect(correlated(handle, request, "call-marker")).toMatchObject({ ok: true, value: { requestId: request.requestId } });
  });

  it("refuses a security verifier's retry in the earlier words, spends nothing, and takes the text a resume prints", async () => {
    const request: AgentRequestAuthority = { ...catalogAuthority({
      role: "security-verifier-agent", program: "security-verification", requestId: "request:security-verifier:1", runId: RUN,
    }), attempt: 2 };
    const { runsRoot, handle } = await stagedRun(request);
    const printed = renderExtractionOnlyTask({ handle, authority: request, appendix: { kind: "security-verifier-retry", diagnostic: "no verdict object" } }).task;
    const earlier = printed.replace(`\n${issuedFormat(request)}`, "");
    expect(earlier).not.toBe(printed);

    await expect(dispatch(runsRoot, request, "call-earlier", earlier)).rejects.toThrow(
      /cannot dispatch issued request request:security-verifier:1 \(security-verifier-agent, attempt 2\): the issued task does not begin with the fresh render \(line \d+: fresh "Your final message is exactly one JSON object/);
    expect(correlated(handle, request, "call-earlier")).toEqual({ ok: true, value: null });
    expect(handle.readRequestAttempt(request)).toMatchObject({ ok: true, value: { kind: "unspawned" } });

    await dispatch(runsRoot, request, "call-reprinted", printed);
    expect(correlated(handle, request, "call-reprinted")).toMatchObject({ ok: true, value: { requestId: request.requestId, attempt: 2 } });
  });

  it("refuses a spec-check retry whose footer has the earlier words", () => {
    const frame = specCheckRetryAppendixFrame();
    const rendered = "LOOM_REQUEST_ID: request:spec-check:1";
    const verdictRule = /\nSPEC_CHECK_VERDICT is .*/;
    expect(frame.after).toMatch(verdictRule);
    const printed = `${rendered}\n${frameText(frame, "the counts do not match")}`;
    const licensed = { kind: "frame-only" as const, frame };
    expect(issuedTaskForDispatch({ rendered, issuedTask: printed, licensed })).toEqual({ kind: "issued", task: printed });
    expect(issuedTaskForDispatch({ rendered, issuedTask: printed.replace(verdictRule, ""), licensed }))
      .toMatchObject({ kind: "refused", reason: expect.stringContaining("is not the licensed frame") });
  });
});

describe("the issued task's standalone class is the registration's, never the text's", () => {
  const judge = catalogAuthority({
    role: "review-verifier-agent",
    program: "refutation-panel",
    requestId: "request:standalone-judge:1",
    runId: "run.spawn-correlator-standalone",
  });

  it("refuses a standalone task whose marker was removed in flight", async () => {
    // Removing the marker does not make the child somebody else's: the run's
    // registration still renders the class, so the issued bytes no longer begin
    // with the fresh render.
    const { runsRoot, run, issued } = await stagedStandaloneRun(judge);
    expect(issued.startsWith(`${MARKER}\n`)).toBe(true);
    const stripped = issued.slice(`${MARKER}\n`.length);
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: stripped },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-standalone-stripped", 0, "review-verifier-agent");

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, run) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-standalone-stripped", { agent: "review-verifier-agent", task: stripped }, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/does not begin with the fresh render/);

    const opened = openRegisteredRunDirectory(runsRoot, run);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", rosterId)).toMatchObject({ ok: true, value: null });
  });

  it("dispatches that same task verbatim while its marker stands", async () => {
    // The control: the refusal above is about the divergence, not about the
    // program. The registered class dispatches exactly as issued.
    const { runsRoot, run, issued } = await stagedStandaloneRun(judge);
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: issued },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-standalone-kept", 0, "review-verifier-agent");
    const rawInput = { agent: "review-verifier-agent", task: issued };

    await withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, run) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-standalone-kept", rawInput, IGNORE_ATTEMPT_CLAIMS));

    expect(rawInput.task).toBe(issued);
  });

  it("refuses a Wave task whose standalone marker was added in flight", async () => {
    // The symmetric attack: the marker is a claim at harness boundaries, so a
    // caller can add it — but the run's registration grants no such class, and
    // the render it is proved against never carries the line.
    const request = catalogAuthority({
      role: "review-verifier-agent",
      program: "refutation-panel",
      requestId: "request:panel-verifier:1",
      runId: RUN,
    });
    const { runsRoot, handle } = await stagedRun(request);
    const issued = renderExtractionOnlyTask({ handle, authority: request }).task;
    expect(issued).not.toContain(MARKER);
    const injected = `${MARKER}\n${issued}`;
    const admitted: AdmittedSpawnItem = {
      item: { agent: "review-verifier-agent", task: injected },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "no-emission-tool" },
    };
    const rosterId = piSpawnRosterId("call-marker-injected", 0, "review-verifier-agent");

    await expect(withEnvOverlay({ [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) }, () =>
      recordPiSpawnCorrelators([admitted], [rosterId], "session-marker-injected", { agent: "review-verifier-agent", task: injected }, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(/does not begin with the fresh render/);

    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", rosterId)).toMatchObject({ ok: true, value: null });
  });
});

describe("admission when the child's route cannot be resolved", () => {
  it("refuses the issued review request as a typed failure naming the served target, never a throw", async () => {
    const routing = await hostileServedRouting();
    cleanups.push(routing.remove);
    const request = agentRequestAuthority(RUN);
    const classified = classifyPiIssuedReviewRequest(RUN, { kind: "wave-gate", schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 }, request);
    if (!classified.ok) throw new Error(classified.error.message);
    const qualified = withEnvOverlaySync({ PI_CODING_AGENT_DIR: routing.dir, ...routing.parentEnv }, () =>
      qualifyPiIssuedReviewRequest(classified.value, { role: "code-reviewer", harnessBinding: { pi: DESKTOP_VLLM_ROUTE } }));
    expect(qualified).toEqual({
      ok: false,
      error: { message: expect.stringMatching(/^cannot resolve the routed launch route for agent 'code-reviewer': routing rule everything-to-the-down-server selects target "down", served by provider 'down-vllm', whose model is unknown: cannot reach provider 'down-vllm'/) },
    });
  });
});

/**
 * The duplicate-spawn refusal under Pi (loom#258): a second tool call spawning
 * an issued request that a live child already holds is refused before any
 * correlator is written, and every claim a batch takes is handed to its spawn
 * ledger so a rolled-back admission can withdraw it.
 */
describe("a Pi spawn of an already spawned request", () => {
  const enabledAdmission = (request: AgentRequestAuthority): AdmittedSpawnItem => {
    const claim = issuedReviewerPayloadClaim({ schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 }, request);
    const binding = issueEmissionBinding({ requestId: claim.requestId, kind: claim.producerKind, version: claim.version, schemaDigest: claim.schemaDigest });
    if (!binding.ok) throw new Error(binding.error.message);
    return {
      item: { agent: "code-reviewer", task: task(request) },
      taskExecutionSpawn: { kind: "non-implementation" },
      emissionExpectation: { kind: "emission-enabled", binding: binding.value, contextDigest: request.contextDigest, route: DESKTOP_VLLM_ROUTE },
    };
  };

  it("hands each claim to the ledger, refuses a second tool call's child, and re-observes the first", async () => {
    const request = agentRequestAuthority(RUN);
    const { runsRoot } = await stagedRun(request);
    const env = { [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) };
    const admitted = enabledAdmission(request);
    const firstChild = piSpawnRosterId("call-first", 0, "code-reviewer");
    const secondChild = piSpawnRosterId("call-second", 0, "code-reviewer");
    const claimed: PiAttemptClaim[] = [];
    const ledger = async (claim: PiAttemptClaim): Promise<void> => { claimed.push(claim); };

    await withEnvOverlay(env, () =>
      recordPiSpawnCorrelators([admitted], [firstChild], "session-duplicate", { agent: "code-reviewer", task: task(request) }, ledger));
    expect(claimed).toEqual([expect.objectContaining({ request, spawn: { harness: "pi", nativeId: firstChild } })]);

    await expect(withEnvOverlay(env, () =>
      recordPiSpawnCorrelators([admitted], [secondChild], "session-duplicate", { agent: "code-reviewer", task: task(request) }, ledger)))
      .rejects.toThrow(`duplicate spawn refused: issued request ${request.requestId} attempt 1 already has a live attempt (Pi child ${firstChild})`);
    expect(claimed).toHaveLength(1);
    const opened = openRegisteredRunDirectory(runsRoot, RUN);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.readHarnessCorrelator("pi", secondChild)).toEqual({ ok: true, value: null });

    // The ledger's withdrawal (an admission that rolled back before dispatch)
    // makes the request spawnable again.
    await withdrawPiAttemptClaim(claimed[0]!);
    await withEnvOverlay(env, () =>
      recordPiSpawnCorrelators([admitted], [secondChild], "session-duplicate", { agent: "code-reviewer", task: task(request) }, ledger));
    expect(claimed.map(({ spawn }) => spawn.nativeId)).toEqual([firstChild, secondChild]);
  });

  it("refuses the spawn when the attempt cannot be read: whether it is spawned is unknown", async () => {
    const request = agentRequestAuthority(RUN);
    const { runsRoot, handle } = await stagedRun(request);
    const env = { [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) };
    writeFileSync(join(handle.runDirectory, "transcripts", request.slotId, "attempt-1.spawned"), "{not json");

    await expect(withEnvOverlay(env, () => recordPiSpawnCorrelators([enabledAdmission(request)],
      [piSpawnRosterId("call-unreadable", 0, "code-reviewer")], "session-unreadable",
      { agent: "code-reviewer", task: task(request) }, IGNORE_ATTEMPT_CLAIMS)))
      .rejects.toThrow(`cannot tell whether issued request ${request.requestId} attempt 1 is already spawned: ` +
        `attempt claim for request ${request.requestId} cannot be read`);
  });

  /**
   * A launcher that proves its child refused before the Task prompt hands the
   * attempt back (`pi/subagent-stop.ts`, the retain-authority branch): the
   * child's claim is kept as withdrawn, a new tool call may spawn the request,
   * and every way the withdrawal fails is returned as the operator text
   * `processingErrors` reports, never dropped.
   */
  describe("withdrawPiUndispatchedAttempt", () => {
    async function spawnedOnce(call: string) {
      const request = agentRequestAuthority(RUN);
      const { runsRoot, handle } = await stagedRun(request);
      const env = { [RUNS_ROOT_ENV]: runsRoot, [RUN_DIR_ENV]: join(runsRoot, RUN) };
      // The binding names the run as production registers it: the handle's own
      // (real) run directory and its parent, parsed rather than cast, so on a
      // host whose tmpdir is a symlink the two never disagree in spelling.
      const reference = parseRunDirectoryReference(dirname(handle.runDirectory), handle.runDirectory);
      if (!reference.ok) throw new Error(reference.error.message);
      const binding: SessionRunBinding = { ...reference.value, requestIds: [request.requestId], resultDigest: null };
      const spawn = (toolCallId: string) => withEnvOverlay(env, () => recordPiSpawnCorrelators([enabledAdmission(request)],
        [piSpawnRosterId(toolCallId, 0, "code-reviewer")], `session-${toolCallId}`,
        { agent: "code-reviewer", task: task(request) }, IGNORE_ATTEMPT_CLAIMS));
      await spawn(call);
      return { request, handle, binding, spawn };
    }

    it("keeps the undispatched child's claim as withdrawn, and lets a new tool call spawn the request", async () => {
      const { request, handle, binding, spawn } = await spawnedOnce("call-refused");

      expect(await withdrawPiUndispatchedAttempt(binding, "call-refused", 0, "code-reviewer")).toBeNull();

      expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "withdrawn",
        spawn: { harness: "pi", nativeId: piSpawnRosterId("call-refused", 0, "code-reviewer") } } });
      await spawn("call-retry");
      expect(handle.readRequestAttempt(request)).toEqual({ ok: true, value: { kind: "live",
        spawn: { harness: "pi", nativeId: piSpawnRosterId("call-retry", 0, "code-reviewer") } } });
      // A late report of the same refusal finds nothing it may withdraw: the
      // refused child no longer holds the attempt.
      expect(await withdrawPiUndispatchedAttempt(binding, "call-refused", 0, "code-reviewer"))
        .toMatch(/^cannot withdraw the attempt claim of code-reviewer\[0\]: .*no longer answers issued request/);
    });

    it("is idempotent for a child whose claim is already withdrawn", async () => {
      const { binding } = await spawnedOnce("call-twice");

      expect(await withdrawPiUndispatchedAttempt(binding, "call-twice", 0, "code-reviewer")).toBeNull();
      expect(await withdrawPiUndispatchedAttempt(binding, "call-twice", 0, "code-reviewer")).toBeNull();
    });

    it("names a child the run never correlated", async () => {
      const { binding } = await spawnedOnce("call-known");

      expect(await withdrawPiUndispatchedAttempt(binding, "call-unknown", 0, "code-reviewer"))
        .toMatch(/^cannot withdraw the attempt claim of code-reviewer\[0\]: /);
    });

    it("reports a withdrawal the run cannot write, leaving the claim live", async () => {
      const { request, handle, binding } = await spawnedOnce("call-stuck");
      const slot = join(handle.runDirectory, "transcripts", request.slotId);
      chmodSync(slot, 0o555);
      try {
        expect(await withdrawPiUndispatchedAttempt(binding, "call-stuck", 0, "code-reviewer"))
          .toMatch(new RegExp(`^code-reviewer\\[0\\] cannot withdraw request ${request.requestId} attempt 1 claim safely: `));
      } finally {
        chmodSync(slot, 0o755);
      }
      expect(handle.readRequestAttempt(request)).toMatchObject({ ok: true, value: { kind: "live" } });
    });
  });
});
