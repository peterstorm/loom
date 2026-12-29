/**
 * The real reviewer v2 request-to-ingestion vertical slice (T7; FR-032's
 * runtime half, AD-8/AD-9/AD-10, AS-022): ONE issued reviewer request travels
 * the whole production path —
 *
 *   authenticated issuance (the frozen registry, certified against the
 *     registered wave-gate v2 protocol)
 *   → the REAL Pi child loop running the PRODUCTION emission tool definition
 *     (`pi/emission-tool.ts`'s `emissionToolDefinition`, terminating execute)
 *   → the REAL request-bound transcript observations (`pi/transcript-adapter`'s
 *     `piEmissionCallFrames` scan and `piResultFinalPayloadCandidates` fallback
 *     projection over the loop's actual messages)
 *   → the engine capture seam's ONE canonical selection
 *     (`captureHarnessResult`'s emission arm, against the ISSUED authority the
 *     run directory itself certifies)
 *   → the existing issued admission (bind/context/receipt) and the bounded
 *     accepted-source record published BEFORE acceptance is declared.
 *
 * Nothing here is a test twin of production: the child runs the real
 * registration surface (with the shared observation record,
 * `observedEmissionTool`, wrapping the PRODUCTION execute — the same wrapper
 * the Pi runtime loop suite registers), the transcript is scanned by the
 * production adapters, and the capture crosses the same runtime the Pi and
 * Claude adapters call. The model transport is scripted through the shared
 * `fixtures/pi-scripted-loop` harness the runtime loop suite also runs, so
 * "real" means the real harness surfaces and real run directory, never a real
 * provider dial.
 *
 * The discriminating controls (AD-10/AS-022) run against the SAME production
 * path: a bypassed selection (candidates-only arm) fails the tool-only
 * acceptance; an always-accept seam would ingest what the binding check
 * refuses; an always-reject posture terminalises what production accepts.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { validJudgeArguments, validReviewerArgumentsV2, whitespaceOnlyArguments } from "../fixtures/emission-arguments";
import {
  acknowledgedEmissionCall,
  assistantFinalTextMessage,
  assistantToolCallMessage,
  observedEmissionTool,
  runScriptedLoop,
  scriptTurns,
} from "../fixtures/pi-scripted-loop";
import {
  admitIssuedEmissionArguments,
  EMISSION_TOOL_SPECS,
  issueEmissionBinding,
} from "../../src/core/emission-tool";
import {
  issuedReviewerPayloadClaim,
} from "../../src/core/issued-emission-capability";
import { REVIEWER_PAYLOAD_SCHEMA_V2, REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { sha256Hex } from "../../src/core/digest";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { buildContextPacket, encodeByteSection } from "../../src/orchestration/context-packets";
import { createRunDirectory, openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { captureEmissionObservation, captureHarnessResult } from "../../src/orchestration/harness-capture-runtime";
import { storedCaptureSource } from "../fixtures/stored-capture-source";
import { piEmissionCallFrames, piResultFinalPayloadCandidates } from "../../../pi/transcript-adapter";
import type { EmissionCallFrame } from "../../src/core/emission-observation";
import type { IssuedEmissionBinding } from "../../src/core/emission-tool";
import { LOCAL_PI_BINDING } from "../fixtures/local-pi-binding";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The issued request and its durable wave-gate v2 authority
// ---------------------------------------------------------------------------

const V2_SPEC = EMISSION_TOOL_SPECS["reviewer-payload"];
const V2_DIGEST = sha256Hex(V2_SPEC.schemaVersions["v2"]!.schemaBytes);

interface StagedRun {
  readonly runsRoot: string;
  readonly directory: string;
  readonly nativeId: string;
  readonly request: AgentRequestAuthority;
  readonly handle: RunDirHandle;
  /** The child's binding, minted from the ISSUED claim the registration
   *  carries — the same identity the capture runtime independently
   *  certifies from the same durable authority. */
  readonly issued: IssuedEmissionBinding;
}

async function stagedReviewerRequest(nativeId: string): Promise<StagedRun> {
  const runsRoot = canonicalTempDir("loom-emission-vertical-");
  cleanup.push(runsRoot);
  const directory = join(runsRoot, "run.emission-vertical");
  const created = createRunDirectory(runsRoot, "run.emission-vertical");
  if (!created.ok) throw new Error(created.error.message);
  const registered = {
    schemaVersion: 2 as const,
    kind: "wave-gate" as const,
    input: { wave: 1 },
    taskIds: ["T1"],
    authorityDigest: "c".repeat(64),
    reviewerProtocol: REVIEWER_PROTOCOL_V2,
  };
  const program = await created.value.registerProgram(registered);
  if (!program.ok) throw new Error(program.error.message);
  const base = {
    runId: "run.emission-vertical" as AgentRequestAuthority["runId"],
    requestId: "request:reviewer:1" as AgentRequestAuthority["requestId"],
    slotId: "slot-1",
    program: "wave-gate" as const,
    role: "code-reviewer" as const,
    attempt: 1 as const,
    modelProfile: "general-review" as const,
    harnessBinding: {
      pi: LOCAL_PI_BINDING,
      claude: { harness: "claude-code" as const, model: "sonnet" as const },
    },
    requiredSkill: null,
    contextDigest: "a".repeat(64),
    outputSlot: { kind: "fixed-artifact-slot" as const, path: "transcripts/slot-1/attempt-1.raw" },
  } as unknown as AgentRequestAuthority;
  const section = encodeByteSection("test", "emission vertical slice context");
  if (!section.ok) throw new Error(section.error.message);
  const packet = buildContextPacket({
    requestId: base.requestId,
    role: base.role,
    requiredSkill: "none",
    outputContract: "test output",
    fixedContext: [section.value],
    variableContext: [],
  });
  if (!packet.ok) throw new Error(packet.error.message);
  if (!(await created.value.publishContext(packet.value)).ok) throw new Error("context publication failed");
  const request = { ...base, contextDigest: packet.value.digest } as AgentRequestAuthority;
  const reserved = await created.value.reserveRequest(request);
  if (!reserved.ok) throw new Error(reserved.error.message);
  const correlated = await created.value.recordHarnessCorrelator({
    schemaVersion: 1,
    harness: "pi",
    nativeId,
    requestId: request.requestId,
    role: request.role,
    attempt: request.attempt,
  });
  if (!correlated.ok) throw new Error(correlated.error.message);
  // The child's binding is minted from the ISSUED producer claim —
  // `issuedReviewerPayloadClaim` over the registration's own protocol
  // projection — never from defaults or task text.
  const claim = issuedReviewerPayloadClaim(
    { schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 },
    request,
  );
  const issued = issueEmissionBinding({
    requestId: claim.requestId,
    kind: claim.producerKind,
    version: claim.version,
    schemaDigest: claim.schemaDigest,
  });
  if (!issued.ok) throw new Error(`${issued.error.code}: ${issued.error.message}`);
  const reopened = openRunDirectory(runsRoot, directory);
  if (!reopened.ok) throw new Error(reopened.error.message);
  return { runsRoot, directory, nativeId, request, handle: reopened.value, issued: issued.value };
}

// ---------------------------------------------------------------------------
// Canonical fixtures (the shared emission-argument fixtures) and the
// production transcript projection
// ---------------------------------------------------------------------------

const reviewerV2Arguments = (): unknown => validReviewerArgumentsV2("the vertical slice carried the frozen schema");

/** The judge-verdict v1 arguments the misbound-kind cases emit. */
const JUDGE_ARGUMENTS = validJudgeArguments("extensibility");

type ProductionObservation = Readonly<{
  frames: readonly EmissionCallFrame[];
  candidates: readonly Readonly<{ origin: string; text: string }>[];
}>;

/** The production transcript projection over a settled child transcript: the
 *  REAL `piEmissionCallFrames` scan (request-bound, successful-execution-only)
 *  beside the REAL `piResultFinalPayloadCandidates` fallback projection. */
function productionObservation(messages: readonly unknown[], issued: IssuedEmissionBinding): ProductionObservation {
  const scanned = piEmissionCallFrames(messages, issued);
  if (!scanned.ok) throw new Error(scanned.errors.join("; "));
  const candidates = piResultFinalPayloadCandidates(messages);
  return {
    frames: scanned.value,
    candidates: candidates.ok ? candidates.value : [],
  };
}

const captureThroughSeam = (
  staged: StagedRun,
  observation: ProductionObservation,
) =>
  captureHarnessResult({
    harness: "pi",
    runsRoot: staged.runsRoot,
    runDirectory: staged.directory,
    nativeId: staged.nativeId,
    observe: () => captureEmissionObservation(observation.frames, observation.candidates),
  });

const sourceRecord = (staged: StagedRun): Record<string, unknown> | null =>
  storedCaptureSource(staged.handle, staged.request.requestId) as Record<string, unknown> | null;

const capturedBytes = (staged: StagedRun): string =>
  readFileSync(join(staged.directory, "transcripts", staged.request.slotId, `attempt-${staged.request.attempt}.raw`), "utf-8");

// ---------------------------------------------------------------------------
// The vertical slice
// ---------------------------------------------------------------------------

describe("the real reviewer v2 request-to-ingestion vertical slice", () => {
  it("carries a successful tool-only completion from the real child loop through selection to published ingestion", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-emission");
    expect(staged.issued.schemaDigest).toBe(V2_DIGEST);
    expect(staged.issued.toolName).toBe(V2_SPEC.toolName);

    // The REAL child: the production emission tool executes the canonical
    // payload and returns the minimal terminating acknowledgment, so the loop
    // settles with NO follow-up model request and NO final text.
    const observed: unknown[] = [];
    const canonical = reviewerV2Arguments();
    const script = scriptTurns([
      assistantToolCallMessage([{ type: "toolCall", id: "call-vertical-1", name: V2_SPEC.toolName, arguments: canonical }]),
    ]);
    const { events, messages } = await runScriptedLoop([observedEmissionTool(staged.issued, observed)], script);
    expect(script.callCount()).toBe(1);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toEqual(canonical);
    const endEvents = events.filter((event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
      event.type === "tool_execution_end");
    expect(endEvents).toHaveLength(1);
    expect(endEvents[0]!.isError).toBe(false);

    // The REAL production observation over the settled transcript, then the
    // engine capture seam's ONE selection.
    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("captured");
    if (outcome.kind !== "captured") return;

    // The accepted bytes are the canonical emission payload, encoded ONCE.
    expect(capturedBytes(staged)).toBe(JSON.stringify(canonical, null, 2));
    expect(outcome.receipt.digest).toBe(createHash("sha256").update(capturedBytes(staged)).digest("hex"));
    expect(outcome.receipt.harness).toBe("pi");
    expect(outcome.receipt.requestId).toBe(staged.request.requestId);

    // The accepted source is durable BEFORE acceptance is declared, carrying
    // the accepted call identity, the ISSUED schema digest and the payload
    // identity — never reconstructed from the transcript later.
    expect(sourceRecord(staged)).toMatchObject({
      schemaVersion: 1,
      kind: "capture-source",
      requestId: staged.request.requestId,
      slotId: staged.request.slotId,
      attempt: staged.request.attempt,
      harness: "pi",
      source: "emission-tool",
      toolCallId: "call-vertical-1",
      producerKind: "reviewer-payload",
      emissionSchemaVersion: "v2",
      schemaDigest: staged.issued.schemaDigest,
      payloadDigest: outcome.receipt.digest,
    });
  });

  it("captures the final-message fallback when the model never calls the tool, recording the extraction source", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-fallback");
    const finalPayload = validReviewerArgumentsV2("fallback extraction");
    const script = scriptTurns([assistantFinalTextMessage(JSON.stringify(finalPayload, null, 2))]);
    const { messages } = await runScriptedLoop([observedEmissionTool(staged.issued, [])], script);

    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("captured");
    if (outcome.kind !== "captured") return;
    // The extraction baseline is unchanged: exactly the final-message bytes.
    expect(capturedBytes(staged)).toBe(JSON.stringify(finalPayload, null, 2));
    const record = sourceRecord(staged);
    expect(record).toMatchObject({ source: "extraction" });
    expect(record).not.toHaveProperty("toolCallId");
    expect(record).not.toHaveProperty("emissionRefusal");
  });

  it("captures the corrected call of a real child, and records beside it why the first one was refused", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-corrected");
    const canonical = reviewerV2Arguments();
    const script = scriptTurns([
      assistantToolCallMessage([{ type: "toolCall", id: "call-refused", name: V2_SPEC.toolName, arguments: whitespaceOnlyArguments("reviewer-payload") }]),
      assistantToolCallMessage([{ type: "toolCall", id: "call-corrected", name: V2_SPEC.toolName, arguments: canonical }]),
    ]);
    const { messages } = await runScriptedLoop([observedEmissionTool(staged.issued, [])], script);

    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("captured");
    expect(capturedBytes(staged)).toBe(JSON.stringify(canonical, null, 2));
    expect(sourceRecord(staged)).toMatchObject({
      source: "emission-tool", toolCallId: "call-corrected",
      emissionRefusal: { code: "failed-call", message: expect.stringContaining("call-refused failed") },
    });
  });

  it("refuses a semantic duplicate-emission ambiguity through the production scan and selection", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-duplicate");
    // Two DISTINCT successfully executed calls in one settled transcript (the
    // ambiguity the retained duplicate policy forbids), projected through the
    // production transcript scan.
    const args = reviewerV2Arguments();
    const messages: readonly unknown[] = [
      ...acknowledgedEmissionCall("call-a", V2_SPEC.toolName, args),
      ...acknowledgedEmissionCall("call-b", V2_SPEC.toolName, args),
      assistantFinalTextMessage(JSON.stringify(reviewerV2Arguments(), null, 2)),
    ];
    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("terminal-rejection");
    if (outcome.kind !== "terminal-rejection") return;
    expect(outcome.reason).toBe("ambiguous-emission-call");
    expect(outcome.message).toContain("call-a");
    expect(outcome.message).toContain("call-b");
    // Valid final text cannot rescue the ambiguity: nothing landed, and the
    // attempt is durably rejected.
    expect(() => capturedBytes(staged)).toThrow();
    const rejected = staged.handle.readCaptureRejection(staged.request);
    expect(rejected.ok).toBe(true);
    if (rejected.ok) expect(rejected.value).toContain("ambiguous-emission-call");
  });

  it("refuses an emission call bound to the wrong producer kind before schema selection", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-misbound");
    const judgeSpec = EMISSION_TOOL_SPECS["judge-verdict"];
    const messages: readonly unknown[] = [
      ...acknowledgedEmissionCall("call-judge", judgeSpec.toolName, JUDGE_ARGUMENTS),
    ];
    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("terminal-rejection");
    if (outcome.kind !== "terminal-rejection") return;
    expect(outcome.reason).toBe("unexpected-kind");
    expect(outcome.message).toContain("judge-verdict");
  });

  it("refuses an exact replayed capture as duplicate while the published source record stays byte-identical", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-replay");
    const canonical = reviewerV2Arguments();
    const messages: readonly unknown[] = [
      ...acknowledgedEmissionCall("call-replay", V2_SPEC.toolName, canonical),
    ];
    const observation = productionObservation(messages, staged.issued);
    const first = await captureThroughSeam(staged, observation);
    expect(first.kind).toBe("captured");
    const published = sourceRecord(staged);
    expect(published).not.toBeNull();

    const replay = await captureThroughSeam(staged, observation);
    expect(replay.kind).toBe("terminal-rejection");
    if (replay.kind !== "terminal-rejection") return;
    expect(replay.reason).toBe("duplicate-capture");
    expect(sourceRecord(staged)).toEqual(published);
  });

  it("reports an unavailable capture seam as retriable infrastructure that preserves the attempt", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-infra");
    mkdirSync(staged.directory, { recursive: true });
    writeFileSync(join(staged.directory, "program.json"), "{corrupt");
    const canonical = reviewerV2Arguments();
    const messages: readonly unknown[] = [
      ...acknowledgedEmissionCall("call-infra", V2_SPEC.toolName, canonical),
    ];
    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("retriable-failure");
    if (outcome.kind !== "retriable-failure") return;
    // Infrastructure, never a consumed attempt: the reservation is unfilled
    // and untombstoned, so environment repair may safely retry it.
    expect(["registration", "emission-authority"]).toContain(outcome.reason);
    const rejected = staged.handle.readCaptureRejection(staged.request);
    expect(rejected.ok).toBe(true);
    if (rejected.ok) expect(rejected.value).toBeNull();
  });

  it("captures the final message a real child writes after the engine refused its call, with the refusal in the source record", async () => {
    const staged = await stagedReviewerRequest("pi-vertical-refusal");
    // The production tool throws the refusal and Pi records a failed result.
    // The child then answers in its final message: that is accepted, no retry
    // is consumed, and the refusal is published beside the source (FR-006/AD-9).
    const refusalArgs = whitespaceOnlyArguments("reviewer-payload");
    const finalPayload = validReviewerArgumentsV2("settled after the refusal");
    const { messages } = await runScriptedLoop([observedEmissionTool(staged.issued, [])], scriptTurns([
      assistantToolCallMessage([{ type: "toolCall", id: "call-refused", name: V2_SPEC.toolName, arguments: refusalArgs }]),
      assistantFinalTextMessage(JSON.stringify(finalPayload, null, 2)),
    ]));
    const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
    expect(outcome.kind).toBe("captured");
    if (outcome.kind !== "captured") return;
    expect(capturedBytes(staged)).toBe(JSON.stringify(finalPayload, null, 2));
    const expected = admitIssuedEmissionArguments(staged.issued, refusalArgs);
    if (expected.kind !== "refused") throw new Error("fixture must be engine-refused");
    const record = sourceRecord(staged);
    expect(record).toMatchObject({
      source: "extraction",
      emissionRefusal: { code: "failed-call", message: expect.stringContaining(`${expected.code}: ${expected.message}`) },
    });
    const rejected = staged.handle.readCaptureRejection(staged.request);
    expect(rejected.ok).toBe(true);
    if (rejected.ok) expect(rejected.value).toBeNull();
  });

  describe("the AD-10 controls against the production slice path", () => {
    it("the bypassed-selection control fails the tool-only acceptance through the production candidates arm", async () => {
      const staged = await stagedReviewerRequest("pi-vertical-bypass");
      const canonical = reviewerV2Arguments();
      const messages: readonly unknown[] = [
        ...acknowledgedEmissionCall("call-bypass", V2_SPEC.toolName, canonical),
      ];
      // Selection bypassed: the runtime sees the candidates projection only,
      // and a tool-only transcript has no final payload — the acceptance
      // criterion the selection seam satisfies above fails without it.
      const candidates = piResultFinalPayloadCandidates(messages);
      expect(candidates.ok).toBe(true);
      const bypassed = await captureHarnessResult({
        harness: "pi",
        runsRoot: staged.runsRoot,
        runDirectory: staged.directory,
        nativeId: staged.nativeId,
        candidates: candidates.ok ? candidates.value : [],
      });
      expect(bypassed.kind).toBe("terminal-rejection");
      if (bypassed.kind !== "terminal-rejection") return;
      expect(bypassed.reason).toBe("no-final-payload");
    });

    it("the always-accept control would ingest exactly what the binding check refuses", async () => {
      const staged = await stagedReviewerRequest("pi-vertical-accept-control");
      // An always-accept seam (registry admission without the issued binding
      // check) would ingest these schema-valid arguments: they admit under a
      // judge binding for the same request. Production refuses the misbound
      // kind before any schema selection.
      const judgeSpec = EMISSION_TOOL_SPECS["judge-verdict"];
      const judgeBinding = issueEmissionBinding({ requestId: staged.request.requestId, kind: "judge-verdict", version: "v1" });
      if (!judgeBinding.ok) throw new Error(judgeBinding.error.message);
      const admitted = admitIssuedEmissionArguments(judgeBinding.value, JUDGE_ARGUMENTS);
      expect(admitted.kind).toBe("valid");
      const messages: readonly unknown[] = [
        ...acknowledgedEmissionCall("call-judge-control", judgeSpec.toolName, JUDGE_ARGUMENTS),
      ];
      const outcome = await captureThroughSeam(staged, productionObservation(messages, staged.issued));
      expect(outcome.kind).toBe("terminal-rejection");
      if (outcome.kind !== "terminal-rejection") return;
      expect(outcome.reason).toBe("unexpected-kind");
    });

    it("the always-reject posture terminalises what production accepts", async () => {
      const staged = await stagedReviewerRequest("pi-vertical-reject-control");
      // Always-reject posture: every emission observation is reported unusable.
      // Through the production seam that posture terminalises the attempt with
      // the unusable-observation refusal — detectably different from the valid
      // observation's capture above.
      const alwaysReject = await captureHarnessResult({
        harness: "pi",
        runsRoot: staged.runsRoot,
        runDirectory: staged.directory,
        nativeId: staged.nativeId,
        observe: () => captureEmissionObservation(
          [{ kind: "incomplete", toolCallId: "call-reject-control", reason: "always-reject control: the observation is refused unconditionally" }],
          [],
        ),
      });
      expect(alwaysReject.kind).toBe("terminal-rejection");
      if (alwaysReject.kind !== "terminal-rejection") return;
      expect(alwaysReject.reason).toBe("unusable-observation");
    });
  });

  // Guard the schema identity the slice is defined against: the frozen v2
  // bytes the child registered are the bytes the issuance certified.
  it("binds the whole slice to ONE frozen schema identity", () => {
    expect(REVIEWER_PROTOCOL_V2.schemaDigest).toBe(V2_DIGEST);
    expect(sha256Hex(REVIEWER_PAYLOAD_SCHEMA_V2)).toBe(V2_DIGEST);
  });
});
