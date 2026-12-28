/**
 * The spawn-task render's emission projection seam, over real Run Directory
 * handles in temporary runs roots: the ineligible render advertises no tool,
 * and the program-path emission authority is joined against the durable
 * registration before any delivery I/O (AD-7, FR-012). Each handle is the
 * real adapter in a chosen durable state — a registered program, an archived
 * registration, or unreadable registration storage — so the tests pin what the
 * render decides from that state, never which port it happens to read first.
 *
 * Every render reads the run's program (it is the task's standalone
 * classification), so every arm that renders registers the program it renders
 * under, and the fail-closed arms pin the bootstrap refusals that program-less
 * or unreadable runs raise for EVERY request. Which program kind paints the
 * marker is spawn-task-route.test.ts's table.
 * The real facade CLI program paths are emission-program-path.integration.test.ts.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMISSION_DESCRIPTOR_MARKER, renderEmissionDescriptor } from "../../../../src/core/issued-emission-capability";
import { issuedRequestInstruction } from "../../../../src/core/issued-request-task";
import { frameText, refutationRetryAppendixFrame } from "../../../../src/core/reviewer-retry";
import { REVIEWER_PROTOCOL_V2, reviewerEmissionToolContract } from "../../../../src/core/reviewer-contract";
import { type RegisteredWaveGateProgram } from "../../../../src/core/wave-gate-program";
import { renderIssuedRequestBatch, renderIssuedRequestTask } from "../../../../src/handlers/helpers/programs/spawn-task";
import { type RegisteredStandaloneProgram } from "../../../../src/handlers/helpers/programs/registration";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { withEnvOverlaySync } from "../../../fixtures/env-overlay";
import { fixturePiAgentDirectory } from "../../../fixtures/fixture-pi-agent-directory";
import { CONTEXT_DIGEST, emissionRouteFor, EXTRACTION_ROUTE, mintEmissionBinding } from "../../../fixtures/issued-emission";
import { value } from "../../../fixtures/parse-result";
import { catalogAuthority, reviewerAuthority } from "../../../fixtures/reviewer-request";

const runsRoots: string[] = [];
afterEach(() => { for (const root of runsRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A fresh real run directory with no program registered. */
const emptyRun = (): RunDirHandle => {
  const runsRoot = canonicalTempDir("loom-spawn-task-emission-");
  runsRoots.push(runsRoot);
  return value(createRunDirectory(runsRoot, "run.probe"));
};

/** A real run directory whose durable registration is `registration`. */
const registeredRun = async (registration: unknown): Promise<RunDirHandle> => {
  const handle = emptyRun();
  value(await handle.registerProgram(registration));
  return handle;
};

/** A real run directory whose registration storage holds unreadable bytes:
 *  any registration read refuses, so a render that answers anything else
 *  provably decided before reading it. */
const unreadableRegistrationRun = (): RunDirHandle => {
  const handle = emptyRun();
  writeFileSync(join(handle.runDirectory, "program.json"), "{ not json");
  return handle;
};

/** The current wave-gate registration shape, exactly as startWaveGateFacade
 *  freezes it — the program-path emission authority the wave program holds. */
const waveV2Registration: RegisteredWaveGateProgram = Object.freeze({
  schemaVersion: 2,
  reviewerProtocol: REVIEWER_PROTOCOL_V2,
  kind: "wave-gate",
  input: Object.freeze({ wave: 1 }),
  taskIds: Object.freeze(["T1"]),
  authorityDigest: "a".repeat(64),
});

/** A standalone v2 registration for the program-binding refusal arm. */
const standaloneV2Registration: RegisteredStandaloneProgram = Object.freeze({
  schemaVersion: 2,
  reviewerProtocol: REVIEWER_PROTOCOL_V2,
  kind: "standalone-review",
  input: Object.freeze({ kind: "all", files: null, dryRun: false }),
  authority: Object.freeze({}),
});

/** A parseable archived wave-gate v1 registration record (no issued emission
 *  schema): the durable side of the protocol-divergence refusal arm. */
const waveV1StoredRegistration = Object.freeze({
  schemaVersion: 1,
  kind: "wave-gate",
  input: Object.freeze({ wave: 1 }),
  taskIds: Object.freeze(["T1"]),
  authorityDigest: "legacy-digest",
});

describe("renderIssuedRequestTask emission projection wiring", () => {
  const panelAuthority = catalogAuthority({
    role: "arch-judge-agent", program: "refutation-panel",
    requestId: "request:probe-1", runId: "run-probe", slotId: "slot-probe-1",
  });

  it("renders no descriptor and the request's own instruction outside the reviewer emission gate (FR-001/FR-020)", async () => {
    const handle = await registeredRun(waveV2Registration);
    const task = renderIssuedRequestTask({ handle, authority: panelAuthority, emissionAuthority: null }).task;
    expect(task).toBe(
      `LOOM_REQUEST_ID: ${panelAuthority.requestId}\n` +
      `LOOM_CONTEXT_DIGEST: ${CONTEXT_DIGEST}\n` +
      `LOOM_CONTEXT_PATH: ${handle.runDirectory}/contexts/${CONTEXT_DIGEST}.json\n` +
      issuedRequestInstruction(panelAuthority),
    );
    expect(task).not.toContain(EMISSION_DESCRIPTOR_MARKER);
    // `none` is the absence of a retry tail, not an empty block to be appended.
    expect(renderIssuedRequestTask({ handle, authority: panelAuthority, emissionAuthority: null, appendix: { kind: "none" } }).task)
      .toBe(task);
  });

  it("appends a retry appendix's own words after the task, from facts alone", async () => {
    const handle = await registeredRun(waveV2Registration);
    const base = renderIssuedRequestTask({ handle, authority: panelAuthority, emissionAuthority: null }).task;
    // A retry appendix is an attempt-2 fact: the render refuses one on a first spawn.
    const retryAuthority = { ...panelAuthority, attempt: 2 as const };
    const { task } = renderIssuedRequestTask({
      handle,
      authority: retryAuthority,
      emissionAuthority: null,
      appendix: { kind: "refutation-retry", diagnostic: "no verdict object" },
    });
    expect(task).toBe(`${base}\n${frameText(refutationRetryAppendixFrame(EXTRACTION_ROUTE), "no verdict object")}`);
    expect(task).toContain("no verdict object");
  });
});

describe("a refutation verifier's emission tool (ADR-0212)", () => {
  const verifier = catalogAuthority({
    role: "review-verifier-agent", program: "refutation-panel", requestId: "request:verifier-1", slotId: "slot-verifier-1",
  });
  const binding = mintEmissionBinding({ requestId: verifier.requestId, kind: "refutation-verdict", version: "v1" });
  const renderUnder = (handle: RunDirHandle, parent: string | undefined, attempt: 1 | 2 = 1) => withEnvOverlaySync(
    { PI_CODING_AGENT: parent, PI_CODING_AGENT_DIR: fixturePiAgentDirectory() },
    () => renderIssuedRequestTask({
      handle, authority: { ...verifier, attempt }, emissionAuthority: null,
      ...(attempt === 1 ? {} : { appendix: { kind: "refutation-retry" as const, diagnostic: "no verdict object" } }),
    }));

  it("names the verdict's own tool under a Pi parent, whatever reviewer protocol the review registered", async () => {
    for (const registration of [waveV2Registration, waveV1StoredRegistration]) {
      const { task, route } = renderUnder(await registeredRun(registration), "true");
      expect(route).toEqual({ kind: "emission", binding, contextDigest: CONTEXT_DIGEST });
      expect(task).toContain(renderEmissionDescriptor(binding, CONTEXT_DIGEST));
      expect(task).toContain(reviewerEmissionToolContract(binding.toolName));
      expect(task).toContain(issuedRequestInstruction(verifier));
      expect(task).not.toMatch(/your final message (?:is|must be)/i);
    }
  });

  it("closes a retry on the tool its first task named", async () => {
    const { task } = renderUnder(await registeredRun(waveV2Registration), "true", 2);
    expect(task.endsWith(frameText(refutationRetryAppendixFrame(emissionRouteFor(binding)), "no verdict object"))).toBe(true);
  });

  it("names no tool without a Pi parent: only a Pi child has one", async () => {
    const { task, route } = renderUnder(await registeredRun(waveV2Registration), undefined);
    expect(route.kind).toBe("extraction-only");
    expect(task).not.toContain(EMISSION_DESCRIPTOR_MARKER);
    expect(task).not.toContain(binding.toolName);
    expect(task.endsWith(issuedRequestInstruction(verifier))).toBe(true);
  });
});

/** The render throws are bounded (Error with a message), never silent. */
const mustThrow = (render: () => string): string => {
  try {
    render();
  } catch (error) {
    if (!(error instanceof Error)) throw new Error(`render refused with a non-Error: ${String(error)}`);
    return error.message;
  }
  throw new Error("render was expected to fail closed but returned a task");
};

describe("program-path emission authority join (T6)", () => {
  const waveReviewer = reviewerAuthority("wave-gate", "request:wave-wiring-1");
  const standaloneReviewer = reviewerAuthority("standalone-review", "request:standalone-wiring-1");

  it("refuses a supplied authority naming another program before any registration read (AD-7)", () => {
    // The registration storage is unreadable, so a render that read it first
    // would refuse with the bootstrap refusal instead of the program binding.
    const standaloneMessage = mustThrow(() => renderIssuedRequestTask({
      handle: unreadableRegistrationRun(), authority: standaloneReviewer, emissionAuthority: waveV2Registration,
    }).task);
    expect(standaloneMessage).toContain("not the request's standalone-review program");
    expect(standaloneMessage).toContain("a descriptor binds only its own program's issued contract");
    const waveMessage = mustThrow(() => renderIssuedRequestTask({
      handle: unreadableRegistrationRun(), authority: waveReviewer, emissionAuthority: standaloneV2Registration,
    }).task);
    expect(waveMessage).toContain("not the request's wave-gate program");
  });

  it("refuses a foreign supplied authority anywhere in a batch before the batch's one registration read (AD-7)", () => {
    // The batch's first request is valid, so a batch that read the registration
    // before guarding its second request would refuse with the bootstrap words.
    const judge = catalogAuthority({
      role: "arch-judge-agent", program: "refutation-panel", requestId: "request:batch-judge", slotId: "slot:batch-judge",
    });
    const message = mustThrow(() => renderIssuedRequestBatch(unreadableRegistrationRun(), [
      { authority: judge, emissionAuthority: null },
      { authority: standaloneReviewer, emissionAuthority: waveV2Registration },
    ]).map(({ task }) => task).join("\n"));
    expect(message).toContain("not the request's standalone-review program");
  });

  it("refuses a supplied authority whose issued protocol diverges from the durable registration (FR-012)", async () => {
    const handle = await registeredRun(waveV1StoredRegistration);
    const message = mustThrow(() => renderIssuedRequestTask({
      handle, authority: waveReviewer, emissionAuthority: waveV2Registration,
    }).task);
    expect(message).toContain("schema version 2 with issued digest");
    expect(message).toContain("not the durable registration's the archived schema-1 contract");
    expect(message).toContain("a descriptor names only the joined issued contract");
  });

  it("keeps the durable-only fallback and its exact bootstrap refusal when no authority is supplied", () => {
    const handle = unreadableRegistrationRun();
    const storage = handle.readProgramRegistration();
    if (storage.ok) throw new Error("fixture registration storage must be unreadable");
    const message = mustThrow(() => renderIssuedRequestTask({
      handle, authority: waveReviewer, emissionAuthority: null,
    }).task);
    expect(message).toBe(`reviewer bootstrap registration is unavailable: ${storage.error.message}`);
  });

  it("ignores a supplied authority on an ineligible render: extraction-only requests advertise no tool (FR-001)", async () => {
    const panelJudge = catalogAuthority({
      role: "arch-judge-agent", program: "refutation-panel",
      requestId: "request:panel-wiring-1", slotId: "slot:panel-wiring-1",
    });
    // An ineligible render consults no emission authority, so the registered
    // wave program's descriptor never reaches a refutation judge — and a judge
    // of that program is not painted with the standalone marker.
    const { task, route } = renderIssuedRequestTask({
      handle: await registeredRun(waveV2Registration), authority: panelJudge, emissionAuthority: waveV2Registration,
    });
    expect(task).not.toContain(EMISSION_DESCRIPTOR_MARKER);
    expect(task).not.toContain("LOOM_REVIEW_CONTEXT: standalone");
    expect(task.endsWith(issuedRequestInstruction(panelJudge))).toBe(true);
    // The render hands its route over as data: an ineligible request is
    // extraction-only by construction, so its retry closes with extraction.
    expect(route).toMatchObject({ kind: "extraction-only", reason: expect.stringContaining("not emission-eligible") });
  });
});
