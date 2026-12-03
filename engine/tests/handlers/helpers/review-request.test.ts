/**
 * The Review Request expansion (loom#258): a `LOOM_REVIEW_REQUEST` spawn
 * becomes the text the engine issued, recomposed from the run with the same
 * function that issued it, or one named refusal.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRequestAuthority, RequestId } from "../../../src/core/orchestration-contract";
import { describeDuplicateSpawn, parseAttemptSpawn } from "../../../src/core/request-attempt";
import { incoherentRecomposition } from "../../../src/handlers/helpers/programs/review-request";
import { renderReviewRequestMarker, REVIEW_REQUEST_MARKER } from "../../../src/core/review-request-marker";
import {
  describeReviewRequestRefusal,
  expandReviewRequest,
  renderExtractionOnlyTask,
  type ReviewRequestExpansionInput,
  type ReviewRequestRefusal,
} from "../../../src/handlers/helpers/programs";
import { appendRefutationRejection } from "../../../src/handlers/helpers/programs/refutation-requests";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import {
  failed,
  ok,
  resolveRequestIssuingRun,
  type RunLocation,
  type SessionRunBinding,
} from "../../../src/orchestration/session-run-bindings";
import { catalogAuthority } from "../../fixtures/reviewer-request";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const RUN = "run.review-request";

/** A minimal parsed registration, as the spawn-task render requires. */
const WAVE_REGISTRATION = Object.freeze({
  schemaVersion: 1 as const,
  kind: "wave-gate" as const,
  input: { wave: 1 },
  taskIds: ["T1"],
  authorityDigest: "b".repeat(64),
});

/** A Refutation Panel verifier request: outside the reviewer emission gate and
 *  with no Wave subject, so its render reads no packet. */
const verifier = (requestId = "request:panel-verifier:1"): AgentRequestAuthority =>
  catalogAuthority({ role: "review-verifier-agent", program: "refutation-panel", requestId, runId: RUN });

async function stagedRun(...requests: readonly AgentRequestAuthority[]): Promise<Readonly<{ run: RunLocation; handle: RunDirHandle }>> {
  const runsRoot = mkdtempSync(join(tmpdir(), "loom-review-request-"));
  cleanups.push(() => rmSync(runsRoot, { recursive: true, force: true }));
  const created = createRunDirectory(runsRoot, RUN);
  if (!created.ok) throw new Error(created.error.message);
  const registered = await created.value.registerProgram(WAVE_REGISTRATION);
  if (!registered.ok) throw new Error(registered.error.message);
  for (const request of requests) {
    const reserved = await created.value.reserveRequest(request);
    if (!reserved.ok) throw new Error(reserved.error.message);
  }
  return { run: { runsRoot, runDirectory: join(runsRoot, RUN) }, handle: created.value };
}

/** An expansion under the explicit run, the way a supervisor-driven parent pins it. */
const pinned = (run: RunLocation, task: string, agent = "loom:review-verifier-agent"): ReviewRequestExpansionInput => ({
  task,
  agent,
  harness: "claude-code",
  explicit: ok(run),
  bindings: () => { throw new Error("an explicit run never reads the session's bindings"); },
});

const refusalOf = async (input: ReviewRequestExpansionInput): Promise<ReviewRequestRefusal> => {
  const expansion = await expandReviewRequest(input);
  if (expansion.kind !== "refused") throw new Error(`expected a refusal, got ${expansion.kind}`);
  return expansion.refusal;
};

describe("expandReviewRequest", () => {
  it("leaves an ordinary prompt alone", async () => {
    const { run } = await stagedRun(verifier());
    expect(await expandReviewRequest(pinned(run, "Review the change."))).toEqual({ kind: "none" });
  });

  it("recomposes an attempt-1 request's text with the function that issued it", async () => {
    const request = verifier();
    const { run, handle } = await stagedRun(request);

    const expansion = await expandReviewRequest(pinned(run, renderReviewRequestMarker(request.requestId)));

    expect(expansion).toEqual({
      kind: "expanded",
      run,
      authority: request,
      task: renderExtractionOnlyTask({ handle, authority: request }).task,
    });
  });

  it("recomposes an attempt-2 retry with the appendix its durable rejection record licenses", async () => {
    const retry = { ...verifier(), attempt: 2 as const };
    const { run, handle } = await stagedRun(retry);
    const diagnostic = "REFUTATION_VERDICT payload could not be parsed";
    await appendRefutationRejection(handle, retry, diagnostic);

    const expansion = await expandReviewRequest(pinned(run, renderReviewRequestMarker(retry.requestId)));

    expect(expansion).toMatchObject({ kind: "expanded", authority: retry });
    if (expansion.kind !== "expanded") return;
    expect(expansion.task).toBe(renderExtractionOnlyTask({ handle, authority: retry, appendix: { kind: "refutation-retry", diagnostic } }).task);
    expect(expansion.task).toContain(diagnostic);
  });

  it("refuses a retry whose rejection record is absent: its text cannot be recomposed", async () => {
    const retry = { ...verifier(), attempt: 2 as const };
    const { run } = await stagedRun(retry);

    expect(await refusalOf(pinned(run, renderReviewRequestMarker(retry.requestId)))).toMatchObject({
      kind: "unsettled",
      reason: expect.stringContaining("has no durable rejection record"),
    });
  });

  it("refuses a malformed marker", async () => {
    const { run } = await stagedRun(verifier());
    expect(await refusalOf(pinned(run, `${REVIEW_REQUEST_MARKER}: request:panel-verifier:1\nplease`))).toMatchObject({ kind: "malformed" });
  });

  it("refuses an id the pinned run did not issue", async () => {
    const { run } = await stagedRun(verifier());
    expect(await refusalOf(pinned(run, renderReviewRequestMarker("request:elsewhere:1" as RequestId)))).toEqual({
      kind: "unknown",
      requestId: "request:elsewhere:1",
      reason: `run ${run.runDirectory} issued no request request:elsewhere:1`,
    });
  });

  it("refuses a spawn under another agent than the request's role", async () => {
    const request = verifier();
    const { run } = await stagedRun(request);
    expect(await refusalOf(pinned(run, renderReviewRequestMarker(request.requestId), "loom:code-reviewer"))).toEqual({
      kind: "agent-mismatch",
      requestId: request.requestId,
      role: "review-verifier-agent",
      agent: "code-reviewer",
    });
  });

  it("refuses a request that is live or already captured: a request is spawned once", async () => {
    const request = verifier();
    const { run, handle } = await stagedRun(request);
    const marker = renderReviewRequestMarker(request.requestId);
    await handle.recordHarnessCorrelator({
      schemaVersion: 1, harness: "claude", nativeId: "agent-1", requestId: request.requestId, role: request.role, attempt: 1,
    });

    const live = { kind: "live" as const, spawn: { harness: "claude" as const, nativeId: "agent-1" } };
    const refusal = await refusalOf(pinned(run, marker));
    expect(refusal).toEqual({
      kind: "duplicate",
      requestId: request.requestId,
      duplicate: live,
      reason: `duplicate spawn refused: issued request ${request.requestId} attempt 1 already has a live attempt ` +
        "(Claude Code child agent-1); wait for that child to finish — a request is spawned once",
    });
    await handle.captureTranscript(request, [...Buffer.from("RESULT")]);
    expect(await refusalOf(pinned(run, marker))).toMatchObject({ kind: "duplicate", duplicate: { kind: "captured" } });
  });

  it("expands a withdrawn attempt again: its child never answered it", async () => {
    const request = verifier();
    const { run, handle } = await stagedRun(request);
    await handle.recordHarnessCorrelator({
      schemaVersion: 1, harness: "claude", nativeId: "agent-1", requestId: request.requestId, role: request.role, attempt: 1,
    });
    const child = parseAttemptSpawn("claude", "agent-1");
    if (!child.ok) throw new Error(child.error);
    expect(await handle.withdrawAttemptClaim(request, child.value)).toEqual({ ok: true, value: undefined });

    expect(await expandReviewRequest(pinned(run, renderReviewRequestMarker(request.requestId))))
      .toMatchObject({ kind: "expanded", authority: request });
  });

  it("refuses as unsettled when the attempt cannot be read: whether it is spawned is unknown", async () => {
    const request = verifier();
    const { run, handle } = await stagedRun(request);
    const slot = join(handle.runDirectory, "transcripts", request.slotId);
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "attempt-1.spawned"), "{not json");

    expect(await refusalOf(pinned(run, renderReviewRequestMarker(request.requestId)))).toMatchObject({
      kind: "unsettled",
      requestId: request.requestId,
      reason: expect.stringContaining(`cannot tell whether issued request ${request.requestId} attempt 1 is already spawned`),
    });
  });

  it("refuses as unsettled when the issuing render throws: its text cannot be recomposed", async () => {
    const request = verifier();
    const { run, handle } = await stagedRun(request);
    // The registration is immutable to every writer but this fault: the render
    // reads it, and a registration it cannot parse is a render that throws.
    const program = join(handle.runDirectory, "program.json");
    chmodSync(program, 0o644);
    writeFileSync(program, JSON.stringify({ schemaVersion: 1, kind: "wave-gate" }));

    expect(await refusalOf(pinned(run, renderReviewRequestMarker(request.requestId)))).toMatchObject({
      kind: "unsettled",
      requestId: request.requestId,
      reason: expect.stringMatching(/^its text cannot be recomposed: /),
    });
  });

  it("refuses a retry whose appendix a spawn boundary cannot re-read", async () => {
    const retry = { ...catalogAuthority({ role: "spec-check-invoker", program: "wave-gate", requestId: "request:spec-check:2", runId: RUN }), attempt: 2 as const };
    const { run } = await stagedRun(retry);

    expect(await refusalOf(pinned(run, renderReviewRequestMarker(retry.requestId), "loom:spec-check-invoker"))).toEqual({
      kind: "unlicensed",
      requestId: retry.requestId,
      reason: "request request:spec-check:2 (attempt 2) carries a spec-check-retry appendix whose diagnostic a spawn boundary cannot re-read",
    });
  });

  it("refuses a half-set explicit run before reading anything", async () => {
    const request = verifier();
    expect(await refusalOf({
      ...pinned({ runsRoot: "/unused", runDirectory: "/unused" }, renderReviewRequestMarker(request.requestId)),
      explicit: failed("Claude Code orchestration requires both run-root and run-directory authority"),
    })).toEqual({
      kind: "unresolvable",
      requestId: request.requestId,
      reason: "Claude Code orchestration requires both run-root and run-directory authority",
    });
  });
});

describe("resolveRequestIssuingRun: the id-only arm", () => {
  const binding = (runDirectory: string, requestIds: readonly string[]): SessionRunBinding =>
    ({ runId: runDirectory, runsRoot: "/runs", runDirectory, requestIds, resultDigest: null }) as unknown as SessionRunBinding;
  const id = "request:alpha:1" as RequestId;
  const none = ok(null);

  it("picks the one bound run that issued the id", () => {
    expect(resolveRequestIssuingRun(none, () => ok([binding("/runs/a", [id]), binding("/runs/b", ["request:beta:1"])]), id, "pi"))
      .toEqual({ kind: "resolved", run: { runsRoot: "/runs", runDirectory: "/runs/a" } });
  });

  it("refuses an id no bound run issued, and names every run that did when several did", () => {
    expect(resolveRequestIssuingRun(none, () => ok([binding("/runs/b", ["request:beta:1"])]), id, "pi"))
      .toEqual({ kind: "unknown", message: "no Pi session run binding issued request request:alpha:1" });
    expect(resolveRequestIssuingRun(none, () => ok([binding("/runs/a", [id]), binding("/runs/b", [id])]), id, "claude-code")).toEqual({
      kind: "ambiguous",
      runs: [{ runsRoot: "/runs", runDirectory: "/runs/a" }, { runsRoot: "/runs", runDirectory: "/runs/b" }],
      message: "2 Claude Code session run bindings issued request request:alpha:1: /runs/a, /runs/b",
    });
  });

  it("lets an explicit run win without reading the bindings, and fails closed on an unreadable registry", () => {
    const explicit = { runsRoot: "/pinned", runDirectory: "/pinned/run" };
    expect(resolveRequestIssuingRun(ok(explicit), () => { throw new Error("read"); }, id, "pi")).toEqual({ kind: "resolved", run: explicit });
    expect(resolveRequestIssuingRun(none, () => failed("registry unreadable"), id, "pi"))
      .toEqual({ kind: "unreadable", message: "registry unreadable" });
  });
});

describe("describeReviewRequestRefusal", () => {
  const requestId = "request:alpha:1" as RequestId;

  it.each<[ReviewRequestRefusal, string]>([
    [{ kind: "malformed", reason: "why" }, "review request marker refused: why"],
    [{ kind: "unknown", requestId, reason: "why" }, "review request request:alpha:1 refused: unknown request (why); spawn only an id the façade emitted in this session"],
    [{ kind: "ambiguous", requestId, runs: [], reason: "why" }, "review request request:alpha:1 refused: ambiguous request (why); pin the run with LOOM_ORCHESTRATION_RUNS_ROOT and LOOM_ORCHESTRATION_RUN_DIR"],
    [{ kind: "unresolvable", requestId, reason: "why" }, "review request request:alpha:1 refused: its run cannot be resolved (why)"],
    [{ kind: "unsettled", requestId, reason: "why" }, "review request request:alpha:1 refused: its text cannot be recomposed from the run (why)"],
    [{ kind: "agent-mismatch", requestId, role: "code-reviewer", agent: "silent-failure-hunter" }, "review request request:alpha:1 refused: it was issued to code-reviewer, not silent-failure-hunter; spawn it as loom:code-reviewer"],
    [{ kind: "unlicensed", requestId, reason: "why" }, "review request request:alpha:1 refused: it may not travel as a marker (why); spawn it with the task text the façade printed"],
    [{ kind: "incoherent", requestId, reason: "why" }, "review request request:alpha:1 refused: incoherent render (why)"],
  ])("names the %o refusal", (refusal, text) => {
    expect(describeReviewRequestRefusal(refusal)).toBe(text);
  });

  it("names a duplicate with the Request Attempt Claim's own words", () => {
    const request = verifier();
    const duplicate = { kind: "captured" as const, spawn: null };
    expect(describeReviewRequestRefusal({
      kind: "duplicate", requestId: request.requestId, duplicate, reason: describeDuplicateSpawn(request, duplicate),
    })).toBe(`duplicate spawn refused: issued request ${request.requestId} attempt 1 is already captured (no recorded child); ` +
      "its result is recorded and resume will not ask for it again");
  });
});

/**
 * The `incoherent` arm: the last check before a recomposed text replaces a
 * marker. The issuing render binds its own request by construction, so no run
 * reaches this arm; the check is pinned as the pure function it is.
 */
describe("incoherentRecomposition", () => {
  const request = verifier();
  const bound = (requestId: string, contextDigest: string) =>
    `Review.\nLOOM_REQUEST_ID: ${requestId}\nLOOM_CONTEXT_DIGEST: ${contextDigest}\n`;

  it("accepts a text whose own markers bind exactly this request and digest", async () => {
    const { handle } = await stagedRun(request);
    expect(incoherentRecomposition(request, renderExtractionOnlyTask({ handle, authority: request }).task)).toBeNull();
  });

  it("refuses a text that binds another request, another digest, or nothing", () => {
    const want = `${request.requestId}@${request.contextDigest}`;
    expect(incoherentRecomposition(request, bound("request:other:1", request.contextDigest)))
      .toBe(`the recomposed text binds request:other:1@${request.contextDigest}, not ${want}`);
    expect(incoherentRecomposition(request, bound(request.requestId, "f".repeat(64))))
      .toBe(`the recomposed text binds ${request.requestId}@${"f".repeat(64)}, not ${want}`);
    expect(incoherentRecomposition(request, "Review the change.")).toMatch(new RegExp(`^the recomposed text binds \\w+, not ${want}$`));
  });
});
