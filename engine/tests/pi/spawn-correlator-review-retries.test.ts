/**
 * The Pi extraction-only dispatch of a reviewer RETRY proves the issued task's
 * tail against the run's own durable rejection record (`licensedDispatchAppendix`).
 * The Refutation Panel arm is in spawn-correlator-admission.test.ts; this file
 * guards the other two words arms: a standalone reviewer retry, whose words come
 * from the run journal's `standalone-result-rejected` event, and a Wave reviewer
 * retry, whose words come from its frozen `wave-review-attempt-1-rejection`
 * section. A regression in either arm would strand every retry of that program.
 *
 * Each arm has the refutation mirror's three cases: the issued retry dispatches
 * verbatim; a retry the run holds no rejection record for is refused with no
 * correlator left behind; a retry whose appendix was rewritten by one byte is
 * refused. Every run is staged through the production issuance path — the
 * standalone retry by the facade's own start, capture and resume; the Wave
 * retry by `waveRequests` and `deriveWaveAttemptTwo` — so the bytes under test
 * are the bytes the engine publishes.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import type { AdmittedSpawnItem } from "../../src/core/spawn-admission";
import { REVIEWER_PROTOCOL_V6 } from "../../src/core/reviewer-contract";
import { waveGateAuthorityDigest } from "../../src/core/wave-review-authority";
import { parsedAuthority, parseRegistration } from "../../src/handlers/helpers/programs/registration";
import { publicationResolver } from "../../src/handlers/helpers/programs/durable-requests";
import { publishLegacyInitialBatch } from "../../src/handlers/helpers/programs/request-publication";
import { observeWaveReviewerRetry } from "../../src/handlers/helpers/programs/retry-appendix-observation";
import { renderIssuedRequestTask } from "../../src/handlers/helpers/programs/spawn-task";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../src/handlers/helpers/programs/standalone";
import { recoverOrPublishStandaloneRetry } from "../../src/handlers/helpers/programs/standalone-requests";
import { waveRequests } from "../../src/handlers/helpers/programs/wave-review-requests";
import { deriveWaveAttemptTwo } from "../../src/handlers/helpers/programs/wave-review-retries";
import { captureHarnessResult, RUN_DIR_ENV, RUNS_ROOT_ENV } from "../../src/orchestration/harness-capture-runtime";
import { createRunDirectory, openRegisteredRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { parseTaskGraph } from "../../src/state-manager";
import { expandPiReviewRequest, recordPiSpawnCorrelators } from "../../../pi/review-run-authority";
import { renderReviewRequestMarker } from "../../src/core/review-request-marker";
import { piSpawnRosterId } from "../../../pi/tool-input";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { standalonePayload } from "../fixtures/cited-review";
import { withEnvOverlay } from "../fixtures/env-overlay";
import { FIXTURE_CLAUDE_CODE_SESSION_ID, parentAnnouncement } from "../fixtures/facade-parent";
import { committedRepository } from "../fixtures/git-repository";
import { value } from "../fixtures/parse-result";
import { graphFixture, taskFixture } from "../fixtures/task-lifecycle";

/** These tests judge the correlator, not the spawn ledger that owns attempt claims. */
const IGNORE_ATTEMPT_CLAIMS = async (): Promise<void> => {};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** The issued request and the task publication issued for it. */
type IssuedRetry = Readonly<{ handle: RunDirHandle; request: AgentRequestAuthority; task: string }>;

/** A Claude Code parent, so every reviewer is issued (and re-rendered at
 *  dispatch) on the extraction-only route this boundary proves. */
const CLAUDE_PARENT = parentAnnouncement("claude-code", FIXTURE_CLAUDE_CODE_SESSION_ID);

/** Run `operation` with `repository` as the ambient project: a preparation
 *  freezes the scope from the repository it is in. */
async function inRepository<T>(repository: string, operation: () => Promise<T>): Promise<T> {
  const previousCwd = process.cwd();
  try {
    process.chdir(repository);
    return await withEnvOverlay(CLAUDE_PARENT, operation);
  } finally {
    process.chdir(previousCwd);
  }
}

/** A committed repository whose `src/a.ts` the review scopes, with an
 *  uncommitted change so the frozen diff is not empty. */
function reviewedRepository(prefix: string): string {
  const root = committedRepository(canonicalTempDir(prefix), { "src/a.ts": "export const a = 1;\n" }, "fixture baseline");
  roots.push(root);
  mkdirSync(join(root, "runs"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
  return root;
}

/** Dispatch one extraction-only item through the Pi spawn boundary, returning
 *  the task it would send. */
async function dispatch(staged: IssuedRetry, task: string, call: string): Promise<string> {
  const admitted: AdmittedSpawnItem = {
    item: { agent: staged.request.role, task },
    taskExecutionSpawn: { kind: "non-implementation" },
    emissionExpectation: { kind: "no-emission-tool" },
  };
  const rawInput = { agent: staged.request.role, task };
  await withEnvOverlay({ ...CLAUDE_PARENT, [RUNS_ROOT_ENV]: staged.handle.identity.runsRoot, [RUN_DIR_ENV]: staged.handle.runDirectory },
    () => recordPiSpawnCorrelators([admitted], [piSpawnRosterId(call, 0, staged.request.role)], `session-${call}`, rawInput, IGNORE_ATTEMPT_CLAIMS));
  return rawInput.task;
}

/** The text Pi's spawn preparation expands the retry's `LOOM_REVIEW_REQUEST`
 *  marker to (loom#258), resolved through the explicit run as `dispatch` is. */
async function expandedMarker(staged: IssuedRetry): Promise<string> {
  const expansion = await withEnvOverlay(
    { ...CLAUDE_PARENT, [RUNS_ROOT_ENV]: staged.handle.identity.runsRoot, [RUN_DIR_ENV]: staged.handle.runDirectory },
    () => expandPiReviewRequest("session-marker", renderReviewRequestMarker(staged.request.requestId), staged.request.role),
  );
  if (expansion.kind !== "expanded") throw new Error(`the retry's marker did not expand: ${JSON.stringify(expansion)}`);
  return expansion.task;
}

/** The refusal a dispatch raised, after proving it left no correlator. */
async function refusedDispatch(staged: IssuedRetry, task: string, call: string): Promise<string> {
  let message: string | null = null;
  try {
    await dispatch(staged, task, call);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message === null) throw new Error("the dispatch was expected to be refused");
  const opened = value(openRegisteredRunDirectory(staged.handle.identity.runsRoot, staged.handle.runId));
  expect(opened.readHarnessCorrelator("pi", piSpawnRosterId(call, 0, staged.request.role))).toMatchObject({ ok: true, value: null });
  return message;
}

/** The task with one byte of its retry appendix changed: `needle` must occur
 *  exactly once, inside the appendix. */
function rewriteOneByte(task: string, needle: string): string {
  const at = task.indexOf(needle);
  if (at < 0 || task.indexOf(needle, at + 1) >= 0) throw new Error(`"${needle}" must occur exactly once in the retry task`);
  const flipped = needle[0] === "x" ? "y" : "x";
  return `${task.slice(0, at)}${flipped}${task.slice(at + 1)}`;
}

describe("Pi dispatches a standalone reviewer retry only against its journaled rejection", () => {
  const EMPTY = standalonePayload();
  const UNOBSERVED = "read coverage was not observed";

  /** A fresh code review of `src/a.ts`, started by the production facade. */
  async function startedReview(repository: string, run: string) {
    const handle = value(createRunDirectory(join(repository, "runs"), run));
    const started = await inRepository(repository, () => startStandaloneFacade(handle, { kind: "code", files: ["src/a.ts"], dryRun: false }));
    if (!started.ok) throw new Error(started.message);
    const registration = value(parseRegistration(value(handle.readProgramRegistration())));
    return { handle, registration };
  }

  /** The production retry: every attempt 1 is captured with no read
   *  observation, so resume rejects it, journals `standalone-result-rejected`
   *  and publishes the attempt-2 batch with the journal-backed appendix. */
  async function journaledRetry(): Promise<IssuedRetry> {
    const repository = reviewedRepository("loom-standalone-retry-dispatch-");
    const { handle, registration } = await startedReview(repository, "run.standalone-retry-dispatch");
    for (const [index, request] of value(handle.readIssuedRequests()).entries()) {
      value(await handle.recordHarnessCorrelator({ schemaVersion: 1, harness: "claude", nativeId: `native-${index}`,
        requestId: request.requestId, role: request.role, attempt: request.attempt }));
      const outcome = await captureHarnessResult({ harness: "claude", runsRoot: handle.identity.runsRoot,
        runDirectory: handle.runDirectory, nativeId: `native-${index}`, candidates: [{ origin: "final", text: EMPTY }] });
      expect(outcome.kind, JSON.stringify(outcome)).toBe("captured");
    }
    const resumed = await inRepository(repository, () => resumeStandaloneFacade(handle, registration));
    if (!resumed.ok || resumed.action.kind !== "spawn-batch") throw new Error(`resume issued no retry batch: ${JSON.stringify(resumed)}`);
    const retry = resumed.action.requests.find(({ authority }) => authority.role === "code-reviewer" && authority.attempt === 2);
    if (retry === undefined) throw new Error("resume issued no code-reviewer attempt-2 retry");
    expect(retry.task).toContain(UNOBSERVED);
    // The run is registered under v6, so its retry states the citation rule beside the other two (ADR-0182).
    expect(retry.task).toContain("Every citation is checked as well");
    return Object.freeze({ handle, request: retry.authority, task: retry.task });
  }

  it("dispatches the issued retry verbatim, its journal-backed appendix included", async () => {
    const staged = await journaledRetry();
    const journaled = (await staged.handle.readEvents()).filter(({ event }) =>
      (event as { kind?: unknown }).kind === "standalone-result-rejected");
    expect(journaled.length).toBeGreaterThan(0);

    expect(await dispatch(staged, staged.task, "call-standalone-retry")).toBe(staged.task);
  }, 60_000);

  it("expands the retry's marker to the issued text, journal-backed appendix included, which Pi dispatches verbatim", async () => {
    const staged = await journaledRetry();

    const expanded = await expandedMarker(staged);

    expect(expanded).toBe(staged.task);
    expect(expanded).toContain(UNOBSERVED);
    expect(await dispatch(staged, expanded, "call-standalone-marker")).toBe(staged.task);
  }, 60_000);

  it("refuses a retry that was itself rejected, naming the operator's way on", async () => {
    const staged = await journaledRetry();
    value(await staged.handle.rejectCapture(staged.request, "agent-failed: it stopped"));

    expect(await refusedDispatch(staged, staged.task, "call-standalone-rejected")).toBe(
      `issued request ${staged.request.requestId} attempt 2 is terminally rejected; attempt 2 is terminal; no further issuance is permitted in this slot. \`orchestration restart\` gives an exhausted review slot a fresh one`);
  }, 60_000);

  it("refuses an attempt-2 retry the run holds no rejection record for, naming both records it read", async () => {
    // A retry published with no rejected attempt 1 behind it: the run journal
    // has no standalone-result-rejected event and the capture runtime no
    // tombstone, so no durable fact licenses any appendix words.
    const repository = reviewedRepository("loom-standalone-unrecorded-retry-");
    const { handle, registration } = await startedReview(repository, "run.standalone-unrecorded-retry");
    const { registered: authority } = value(parsedAuthority(registration));
    const slot = authority.roster.orderedSlots.find(({ attempts }) => attempts[0].role === "code-reviewer");
    if (slot === undefined) throw new Error("the standalone roster has no code-reviewer slot");
    const published = await recoverOrPublishStandaloneRetry(handle, authority, slot, publicationResolver(handle), registration);
    if (!published.ok) throw new Error(published.message);
    const request = published.request.authority;
    const task = await inRepository(repository, async () => renderIssuedRequestTask({
      handle, authority: request, emissionAuthority: registration,
      appendix: { kind: "standalone-retry", diagnostic: UNOBSERVED, protocolVersion: REVIEWER_PROTOCOL_V6.version },
    }).task);
    expect(task).toContain(UNOBSERVED);

    const message = await refusedDispatch({ handle, request, task }, task, "call-standalone-unrecorded");
    expect(message).toMatch(/has no durable rejection record/);
    expect(message).toContain("no standalone-result-rejected journal event and no capture-rejection tombstone");
  }, 60_000);

  it("refuses the same retry once one byte of its appendix is rewritten", async () => {
    const staged = await journaledRetry();
    const rewritten = rewriteOneByte(staged.task, UNOBSERVED);

    expect(await refusedDispatch(staged, rewritten, "call-standalone-rewritten")).toMatch(/is not the one the request licenses/);
  }, 60_000);
});

describe("Pi dispatches a Wave reviewer retry only against its frozen retry packet", () => {
  const REASON = "attempt 1 omitted REVIEW_GENERATION";

  /** One registered archived Wave over one Task, its code-reviewer attempt 1
   *  published by `waveRequests`, and that slot's attempt 2 derived and
   *  published by `deriveWaveAttemptTwo` — with `reason` frozen into the retry
   *  packet's rejection section, or no section at all when `reason` is null
   *  (a retry packet that predates it). */
  async function waveRetry(run: string, reason: string | null): Promise<Readonly<{ staged: IssuedRetry; render: () => string }>> {
    const repository = committedRepository(canonicalTempDir("loom-wave-retry-dispatch-"), { "source.ts": "export const fixture = 1;\n" });
    roots.push(repository);
    const runsRoot = canonicalTempDir("loom-wave-retry-runs-");
    roots.push(runsRoot);
    const handle = value(createRunDirectory(runsRoot, run));
    const parsedGraph = parseTaskGraph(graphFixture([taskFixture({ id: "T1", description: "Wave retry dispatch fixture",
      agent: "code-implementer-agent", depends_on: [], wave: 1, file_list: ["source.ts"], files_modified: ["source.ts"],
      review_generation: 0, review_status: "pending", findings: [], critical_findings: [], advisory_findings: [] })]));
    if (!parsedGraph.ok) throw new Error(parsedGraph.error);
    const graph = parsedGraph.value;
    const registration = { schemaVersion: 1 as const, kind: "wave-gate" as const, input: { wave: 1 }, taskIds: ["T1"],
      authorityDigest: waveGateAuthorityDigest(1, ["T1"], graph) };
    value(await handle.registerProgram(registration));
    return inRepository(repository, async () => {
      const batch = waveRequests(handle, registration, graph, 1, { kind: "git-repository", root: repository });
      const index = batch.subjects.findIndex(({ role }) => role === "code-reviewer");
      const first = batch.requests[index];
      const firstPacket = batch.packets[index];
      if (first === undefined || firstPacket === undefined) throw new Error("the Wave fixture issued no code-reviewer request");
      const issued = await publishLegacyInitialBatch(handle, [first], [firstPacket], "wave-gate-current");
      if (!issued.ok) throw new Error(issued.message);
      const retry = deriveWaveAttemptTwo(handle, first.authority, reason);
      const published = await publishLegacyInitialBatch(handle, [retry.request], [retry.packet], `wave-gate-retry:${first.authority.slotId}`);
      if (!published.ok) throw new Error(published.message);
      const request = published.requests[0]?.authority;
      if (request === undefined) throw new Error("the Wave retry publication issued no request");
      // The drive's own render of the retry: its appendix is the frozen
      // section's words, or — for the unrecorded case — words no record backs.
      const appendix = reason === null
        ? { kind: "wave-reviewer-retry" as const, reason: REASON, protocolVersion: 1 as const }
        : value(observeWaveReviewerRetry(handle, request));
      const render = () => renderIssuedRequestTask({ handle, authority: request, emissionAuthority: null, appendix }).task;
      return { staged: Object.freeze({ handle, request, task: render() }), render };
    });
  }

  it("dispatches the issued retry verbatim, its packet-backed appendix included", async () => {
    const { staged } = await waveRetry("run.wave-retry-dispatch", REASON);
    expect(staged.request.attempt).toBe(2);
    expect(staged.task).toContain(REASON);

    expect(await dispatch(staged, staged.task, "call-wave-retry")).toBe(staged.task);
  }, 60_000);

  it("expands the retry's marker to the issued text, packet-backed appendix included, which Pi dispatches verbatim", async () => {
    const { staged } = await waveRetry("run.wave-retry-marker", REASON);

    const expanded = await expandedMarker(staged);

    expect(expanded).toBe(staged.task);
    expect(expanded).toContain(REASON);
    expect(await dispatch(staged, expanded, "call-wave-marker")).toBe(staged.task);
  }, 60_000);

  it("refuses an attempt-2 retry whose packet carries no rejection section", async () => {
    const { staged } = await waveRetry("run.wave-unrecorded-retry", null);
    expect(staged.task).toContain(REASON);

    const message = await refusedDispatch(staged, staged.task, "call-wave-unrecorded");
    expect(message).toMatch(/carries no wave-review-attempt-1-rejection section/);
  }, 60_000);

  it("refuses the same retry once one byte of its appendix is rewritten", async () => {
    const { staged } = await waveRetry("run.wave-rewritten-retry", REASON);
    const rewritten = rewriteOneByte(staged.task, REASON);

    expect(await refusedDispatch(staged, rewritten, "call-wave-rewritten")).toMatch(/is not the one the request licenses/);
  }, 60_000);
});
