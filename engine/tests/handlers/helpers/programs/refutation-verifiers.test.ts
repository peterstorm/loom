import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { buildContextPacket, encodeByteSection } from "../../../../src/core/context-packets";
import { CURRENT_PI_CATALOG, currentProfileBindings, type PiBinding } from "../../../../src/core/model-profiles";
import { parseAgentRosterSlot, type AgentRequestAuthority, type AgentRosterSlot, type SpawnRequest } from "../../../../src/core/orchestration-contract";
import { parseRefutationPanelAuthority, type RefutationPanelAuthority } from "../../../../src/core/panel-authority";
import { decideRefutationVerifiers, type RefutationVerifierPlan } from "../../../../src/core/refutation-verifiers";
import { parseWaveFindingId, type BriefFinding, type ReviewLens } from "../../../../src/core/review-panel";
import { publicationFile, publicationResolver, refutationBatchEffectId } from "../../../../src/handlers/helpers/programs/durable-requests";
import { appendRefutationRejection, executableRefutationRequests, observedRefutationRetryDiagnostics, recoverOrPublishRefutationRetry } from "../../../../src/handlers/helpers/programs/refutation-requests";
import { frameText, refutationRetryAppendixFrame } from "../../../../src/core/reviewer-retry";
import { STANDALONE_REVIEW_CONTEXT_MARKER } from "../../../../src/core/review-output";
import { prepareRefutationVerifiers } from "../../../../src/handlers/helpers/programs/refutation-verifiers";
import { publishLegacyInitialBatch } from "../../../../src/handlers/helpers/programs/request-publication";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { RETIRED_REFUTATION_PI_BINDING as RETIRED } from "../../../fixtures/local-pi-binding";
import { EXTRACTION_ROUTE } from "../../../fixtures/issued-emission";
import { value } from "../../../fixtures/parse-result";
import { nativeLegacyRepository, startNativeLegacyReviewIn } from "../../../fixtures/standalone-native-history";

/**
 * The shell step reads the panel's record — the checkpoint the caller holds,
 * else the published attempt-1 receipt — and hands it to the pure decision
 * (tests/core/refutation-verifiers.test.ts covers the decision itself).
 */

const LABEL = "fixture-refutation";
const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function runDirectory(): RunDirHandle {
  const runsRoot = canonicalTempDir("loom-refutation-verifiers-");
  cleanup.push(runsRoot);
  const runDir = join(runsRoot, "run.refutation-verifiers");
  mkdirSync(runDir);
  const handle = createRunDirectory(runsRoot, runDir);
  if (!handle.ok) throw new Error(handle.error.message);
  return handle.value;
}

/** A run whose durable program is the Wave Gate program a Refutation Panel is a
 *  child of: every render reads the run's registration, so a program-less run
 *  publishes nothing (spawn-task.ts). */
async function registeredRunDirectory(): Promise<RunDirHandle> {
  const handle = runDirectory();
  const registered = await handle.registerProgram({
    schemaVersion: 1, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "c".repeat(64),
  });
  if (!registered.ok) throw new Error(registered.error.message);
  return handle;
}

const findingId = parseWaveFindingId("T1:finding-1");
if (findingId === null) throw new Error("fixture finding id must parse");
const FINDINGS: readonly [BriefFinding] = [Object.freeze({
  id: findingId, taskId: "T1", agent: "code-reviewer", severity: "critical", file: null, line: null, claim: "a claim",
})];
const LENSES: readonly [ReviewLens, ReviewLens] = ["reproduction", "intent"];

const PANEL: Omit<RefutationVerifierPlan, "runId"> = {
  catalog: CURRENT_PI_CATALOG,
  findings: FINDINGS,
  lenses: LENSES,
  packet: (lens, requestId, attempt) => {
    const section = encodeByteSection("fixture-refutation-authority", JSON.stringify({ lens, attempt }));
    return section.ok
      ? buildContextPacket({
          requestId, role: "review-verifier-agent", requiredSkill: "none",
          outputContract: `Adjudicate through lens '${lens}'.`, fixedContext: [section.value], variableContext: [],
        })
      : section;
  },
};

/** `panel` as it would have been recorded with every verifier request on `pi`. */
function recordedOn(panel: RefutationPanelAuthority, pi: PiBinding): RefutationPanelAuthority {
  const rebind = (authority: AgentRequestAuthority) => ({ ...authority, harnessBinding: { ...authority.harnessBinding, pi } });
  const verifierSlots = panel.verifierRoster.orderedSlots.map(({ attempts }) => {
    const slot = parseAgentRosterSlot(rebind(attempts[0]), rebind(attempts[1]));
    if (!slot.ok) throw new Error(JSON.stringify(slot.error));
    return slot.value;
  });
  const parsed = parseRefutationPanelAuthority({
    runId: panel.runId, identityRunId: panel.identityRunId, findings: panel.findings, lenses: panel.lenses, verifierSlots,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

const bindings = (slots: readonly AgentRosterSlot[]) =>
  slots.flatMap(({ attempts }) => attempts.map(({ harnessBinding }) => harnessBinding.pi));

/** Publish `panel`'s attempt-1 batch under the fixture label, as a program's
 *  first emission does, returning the requests it published. */
async function publishAttemptOne(handle: RunDirHandle, panel: RefutationPanelAuthority): Promise<readonly SpawnRequest[]> {
  const prepared = decideRefutationVerifiers({ ...PANEL, runId: handle.runId }, { kind: "checkpointed-panel", panel });
  if (!prepared.ok) throw new Error(prepared.error.message);
  const published = await publishLegacyInitialBatch(handle, prepared.value.inputs, prepared.value.packets, LABEL);
  if (!published.ok) throw new Error(published.message);
  return published.requests;
}

describe("prepareRefutationVerifiers: the record the shell reads", () => {
  it("mints the panel when it has neither a checkpoint nor a published receipt", () => {
    const prepared = prepareRefutationVerifiers({ handle: runDirectory(), label: LABEL, checkpointed: null }, PANEL);
    expect(bindings(prepared.refutationAuthority.verifierRoster.orderedSlots))
      .toEqual(Array(4).fill(currentProfileBindings("refutation").pi));
  });

  it("reads a published attempt-1 receipt as the panel's record when no checkpoint is held", async () => {
    const handle = await registeredRunDirectory();
    const minted = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL);
    const recorded = recordedOn(minted.refutationAuthority, RETIRED);
    await publishAttemptOne(handle, recorded);

    const prepared = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL);

    expect(prepared.refutationAuthority).toEqual(recorded);
    expect(bindings(prepared.refutationAuthority.verifierRoster.orderedSlots)).toEqual(Array(4).fill(RETIRED));
  });

  it("prefers the checkpointed panel to the receipt: the checkpoint is the earliest record of issuance", async () => {
    const handle = await registeredRunDirectory();
    const minted = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL).refutationAuthority;
    await publishAttemptOne(handle, minted);
    const checkpoint = recordedOn(minted, RETIRED);

    const prepared = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: checkpoint }, PANEL);

    expect(prepared.refutationAuthority).toEqual(checkpoint);
  });

  it("refuses to mint over a receipt it cannot read", () => {
    const handle = runDirectory();
    const ids = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL).inputs
      .map(({ authority }) => authority.requestId);
    const effectId = refutationBatchEffectId(LABEL, ids);
    if (!effectId.ok) throw new Error(effectId.error.message);
    const path = join(handle.runDirectory, "artifacts", publicationFile(effectId.value));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{not json");

    expect(() => prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL))
      .toThrow(/durable publication receipt is invalid JSON/);
  });

  it("throws the decision's refusal at the shell boundary", () => {
    const handle = runDirectory();
    expect(() => prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, {
      ...PANEL, packet: () => ({ ok: false, error: { message: "no packet today" } }),
    })).toThrow("no packet today");
  });
});

/**
 * A re-issued refutation retry's words are the rejection the discovering pass
 * journaled, never a notice. The record is appended BEFORE the retry it
 * licenses is published, so a drive that only finds the published retry still
 * has the fact — this is the ordering that made the panel's in-memory event
 * prefix enough for the discovering pass and for no later one.
 */
describe("a re-issued refutation retry names its journaled rejection", () => {
  const PANEL_REJECTION = "refutation verdict is not valid JSON: unexpected token at position 1";

  async function publishedRetry() {
    const handle = await registeredRunDirectory();
    const prepared = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL);
    await publishAttemptOne(handle, prepared.refutationAuthority);
    const retry = await recoverOrPublishRefutationRetry(
      handle, prepared.retryInputs[0].input.authority, prepared.retryInputs, publicationResolver(handle), LABEL,
    );
    if (!retry.ok) throw new Error(retry.message);
    return { handle, retry: retry.request };
  }

  it("renders the recorded diagnostic and refuses when the record is absent", async () => {
    const { handle, retry } = await publishedRetry();
    expect(retry.authority.attempt).toBe(2);

    // Before the record exists the drive cannot name the defect, so it refuses.
    const absent = await observedRefutationRetryDiagnostics(handle, [retry]);
    expect(absent.ok).toBe(false);
    if (absent.ok) return;
    expect(absent.error).toContain("no refutation-result-rejected journal event");

    await appendRefutationRejection(handle, retry.authority, PANEL_REJECTION);
    const observed = await observedRefutationRetryDiagnostics(handle, [retry]);
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;
    const [task] = executableRefutationRequests(handle, [retry], observed.value);
    expect(task?.task.endsWith(`\n${frameText(refutationRetryAppendixFrame(EXTRACTION_ROUTE), PANEL_REJECTION)}`)).toBe(true);
    expect(task?.task).toContain(PANEL_REJECTION);
    expect(task?.task).not.toContain("its verdict payload could not be parsed");
  });

  it("refuses to render a retry whose diagnostic the caller never observed", async () => {
    const { handle, retry } = await publishedRetry();
    expect(() => executableRefutationRequests(handle, [retry], new Map()))
      .toThrow(/no observed rejection diagnostic/);
  });

  it("re-recording the same rejection is a no-op: one dedup key per retry", async () => {
    // The dedup key is the retry's own request, so a replayed discovery (the
    // append→checkpoint crash window the drives recover through) cannot mint a
    // second record — which would make the next drive refuse "exactly one
    // rejection is expected" and block the run it was supposed to heal.
    const { handle, retry } = await publishedRetry();
    await appendRefutationRejection(handle, retry.authority, PANEL_REJECTION);
    await appendRefutationRejection(handle, retry.authority, PANEL_REJECTION);
    const observed = await observedRefutationRetryDiagnostics(handle, [retry]);
    expect(observed).toEqual({ ok: true, value: new Map([[retry.authority.requestId, PANEL_REJECTION]]) });
  });
});

/**
 * A drive hands its panel's reissued attempt-1 requests and its retries to
 * `executableRefutationRequests`, whose render reads the run's registration:
 * on a genuine standalone run every such task carries the standalone marker,
 * and on a Wave run none does. The drive passes no class of its own.
 */
describe("a panel's reissued and retried verifier tasks carry their run's class", () => {
  const PANEL_REJECTION = "refutation verdict is not valid JSON: unexpected token at position 1";

  /** A genuine archived standalone review: the production preparation's own
   *  frozen standalone program, registered over a fresh Git project. */
  async function standaloneRunDirectory(): Promise<RunDirHandle> {
    const project = nativeLegacyRepository("refutation-panel-class");
    cleanup.push(project);
    const runsRoot = canonicalTempDir("loom-refutation-standalone-");
    cleanup.push(runsRoot);
    const handle = value(createRunDirectory(runsRoot, "run.refutation-standalone"));
    await startNativeLegacyReviewIn(project, handle);
    return handle;
  }

  /** The panel's attempt-1 requests, as a resume reissues them, followed by
   *  one verifier's journaled attempt-2 retry, rendered as one batch. */
  async function panelTasks(handle: RunDirHandle): Promise<readonly Readonly<SpawnRequest & { task: string }>[]> {
    const prepared = prepareRefutationVerifiers({ handle, label: LABEL, checkpointed: null }, PANEL);
    const reissues = await publishAttemptOne(handle, prepared.refutationAuthority);
    const retry = await recoverOrPublishRefutationRetry(
      handle, prepared.retryInputs[0].input.authority, prepared.retryInputs, publicationResolver(handle), LABEL,
    );
    if (!retry.ok) throw new Error(retry.message);
    await appendRefutationRejection(handle, retry.request.authority, PANEL_REJECTION);
    const diagnostics = value(await observedRefutationRetryDiagnostics(handle, [retry.request]));
    const tasks = executableRefutationRequests(handle, [...reissues, retry.request], diagnostics);
    expect(tasks.map(({ authority }) => authority.attempt)).toEqual([...reissues.map(() => 1), 2]);
    return tasks;
  }

  it("standalone panel reissue and retry tasks carry the marker", async () => {
    const tasks = await panelTasks(await standaloneRunDirectory());
    for (const { task } of tasks) expect(task.startsWith(`${STANDALONE_REVIEW_CONTEXT_MARKER}\n`)).toBe(true);
  }, 60_000);

  it("a Wave run's panel reissue and retry tasks do not", async () => {
    const tasks = await panelTasks(await registeredRunDirectory());
    for (const { task } of tasks) expect(task).not.toContain(STANDALONE_REVIEW_CONTEXT_MARKER);
  });
});
