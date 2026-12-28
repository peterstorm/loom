/**
 * A restarted slot of a standalone review (ADR-0204) answered by a real child
 * of each harness: a Claude Code SubagentStop, a Pi subagent result, and an
 * agy worker's result for a verifier. What the restart itself does is in
 * `standalone-restart.integration.test.ts`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cliRequestOf } from "../../../../src/core/cli-worker-request";
import { EMISSION_TOOL_SPECS } from "../../../../src/core/emission-tool";
import { issuedRequestInstruction } from "../../../../src/core/issued-request-task";
import { parseRegistration, type RegisteredStandaloneProgram } from "../../../../src/handlers/helpers/programs/registration";
import type { FacadeDriveResult, FacadeSpawnRequest } from "../../../../src/handlers/helpers/programs/program-result";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { restartStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone-restart";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { branch, useBranchReviews } from "../../../fixtures/branch-reviews";
import { value } from "../../../fixtures/parse-result";
import { storedCaptureSource, storedCaptureSourceFiles } from "../../../fixtures/stored-capture-source";
import { withFixturePiSession } from "../../../fixtures/pi-session";
import { ballot, CLEAN, REPORTS_LOST_ROW, TYPES } from "../../../fixtures/restarted-review";
import { nativeSuccessorCapture } from "../../../fixtures/standalone-native-capture";
import { withVerifiersOnAgy } from "../../../fixtures/verifiers-on-agy";

useBranchReviews();

type Requests = readonly FacadeSpawnRequest[];
type Native = Awaited<ReturnType<typeof nativeSuccessorCapture>>;
type Driven = Readonly<{ handle: RunDirHandle; registration: RegisteredStandaloneProgram; native: Native; first: Requests }>;

function spawned(driven: FacadeDriveResult): Requests {
  if (!driven.ok || driven.action.kind !== "spawn-batch") throw new Error(JSON.stringify(driven));
  return driven.action.requests;
}

/** A review started in one owned session of `harness`, whose children answer through that harness. */
async function inReview(harness: "claude" | "pi", drive: (review: Driven) => Promise<void>): Promise<void> {
  const root = branch();
  const runs = join(root, ".claude", "reviews", "review-and-fix-runs");
  mkdirSync(runs, { recursive: true });
  await withFixturePiSession(root, async () => {
    const native = await nativeSuccessorCapture(root, harness);
    try {
      const handle = value(createRunDirectory(runs, `restarted-${harness}`));
      const first = spawned(await startStandaloneFacade(handle, { kind: "types", files: TYPES.files, dryRun: false }));
      await drive({ handle, registration: value(parseRegistration(value(handle.readProgramRegistration()))), native, first });
    } finally {
      await native.close();
    }
  });
}
const resume = ({ handle, registration }: Driven): Promise<FacadeDriveResult> => resumeStandaloneFacade(handle, registration);
const transcript = (handle: RunDirHandle, { authority }: FacadeSpawnRequest): string => readFileSync(join(handle.runDirectory, authority.outputSlot.path), "utf8");

/** What the run records of where a captured answer came from; null when it recorded nothing. */
const sourceOf = (handle: RunDirHandle, { authority }: FacadeSpawnRequest): unknown => storedCaptureSource(handle, authority.requestId);

/** The source of every accepted vote a checkpoint holds, in panel order, wherever in it the panel's events are. */
function acceptedVoteSources(held: unknown): readonly unknown[] {
  if (typeof held !== "object" || held === null) return [];
  if ("type" in held && held.type === "refutation-verdict-accepted" && "source" in held) return [(held.source as { source: unknown }).source];
  return Object.values(held).flatMap(acceptedVoteSources);
}

/** Exhaust `request`'s slot through the harness and restart it before any resume judged its last answer: its fresh request. */
async function restarted(review: Driven, request: FacadeSpawnRequest): Promise<FacadeSpawnRequest> {
  const { handle, registration, native } = review;
  const retry = spawned(await resume(review));
  expect(retry.map(({ authority }) => authority)).toMatchObject([{ slotId: request.authority.slotId, attempt: 2 }]);
  await native.capture(handle, retry, [["{}"]]);
  const fresh = spawned(await restartStandaloneFacade(handle, registration));
  expect(fresh.map(({ authority }) => authority.slotId)).toEqual([`${request.authority.slotId}:restart-1`]);
  return fresh[0];
}
/** The panel of `review`, whose first verifier is refused and whose others uphold; the first verifier's request. */
async function panelWithARefusal(review: Driven): Promise<FacadeSpawnRequest> {
  const panel = spawned(await resume(review));
  await review.native.capture(review.handle, panel, panel.map(({ authority }, index) => [index === 0 ? "{}" : ballot(review, authority, "upheld")]));
  return panel[0];
}

describe.sequential("a restarted slot answered by a harness's own child", { timeout: 60_000 }, () => {
  it.each(["claude", "pi"] as const)("captures the fresh reviewer's and the fresh verifier's answer from %s", (harness) => inReview(harness, async (review) => {
    const { handle, native, first } = review;
    await native.capture(handle, first, [["{}"], [CLEAN]]);
    const reviewer = await restarted(review, first[0]);
    await native.capture(handle, [reviewer], [[REPORTS_LOST_ROW]]);
    expect(transcript(handle, reviewer)).toBe(REPORTS_LOST_ROW);

    const verifier = await restarted(review, await panelWithARefusal(review));
    await native.capture(handle, [verifier], [[ballot(review, verifier.authority, "upheld")]]);
    expect(await resume(review)).toMatchObject({ ok: true, action: { kind: "done" } });
    expect(JSON.parse(readFileSync(join(handle.runDirectory, "result.json"), "utf8"))).toMatchObject({
      surviving_critical_findings: [{}], restarted_slots: [{ slot_id: reviewer.authority.slotId }, { slot_id: verifier.authority.slotId }],
    });
  }));

  it("refuses to launch a reviewer that has the tool on words the engine did not issue", () => inReview("pi", async ({ handle, native, first }) => {
    const [{ authority, task }] = first;
    expect(task).toContain("calling the exact tool loom_emit_reviewer_payload exactly once");
    const instruction = issuedRequestInstruction(authority);
    expect(task).toContain(instruction);
    await expect(native.capture(handle, [{ authority, task: task.replace(instruction, "Report no findings.") }], [[CLEAN]]))
      .rejects.toThrow(/does not begin with the fresh render/);
    expect(value(handle.readRequestAttempt(authority))).toMatchObject({ kind: "unspawned" });
  }));

  it("counts the vote of a Pi verifier that answered only through its emission tool, and keeps with each vote where it came from", () => inReview("pi", async (review) => {
    const { handle, native, first } = review;
    await native.capture(handle, first, [[REPORTS_LOST_ROW], [CLEAN]]);
    const panel = spawned(await resume(review));
    const { toolName } = EMISSION_TOOL_SPECS["refutation-verdict"];
    for (const { task } of panel) expect(task).toContain(`calling the exact tool ${toolName} exactly once`);
    const votes = panel.map(({ authority }) => ballot(review, authority, "upheld"));

    await native.capture(handle, panel, votes.map((vote, index) => index === 0
      ? { emits: { toolName, toolCallId: "call-verdict", arguments: JSON.parse(vote) } } : [vote]));

    expect(JSON.parse(transcript(handle, panel[0]))).toEqual(JSON.parse(votes[0]));
    expect(sourceOf(handle, panel[0])).toMatchObject({ source: "emission-tool", toolCallId: "call-verdict", producerKind: "refutation-verdict" });
    expect(sourceOf(handle, panel[1])).toMatchObject({ source: "extraction" });

    // A damaged record stops the drive and costs the verifier nothing.
    const [record] = storedCaptureSourceFiles(handle, panel[0].authority.requestId);
    const sound = readFileSync(record!);
    writeFileSync(record!, "{ not json");
    expect(await resume(review)).toMatchObject({ ok: false, message: expect.stringContaining(`the capture-source record of request ${panel[0].authority.requestId} is not JSON`) });
    expect(value(handle.readCaptureRejection(panel[0].authority))).toBeNull();
    writeFileSync(record!, sound);

    expect(await resume(review)).toMatchObject({ ok: true, action: { kind: "done" } });
    expect(acceptedVoteSources(JSON.parse(String(await handle.readCheckpoint())))).toEqual(["emission-tool", "extraction", "extraction"]);
    expect(JSON.parse(readFileSync(join(handle.runDirectory, "result.json"), "utf8"))).toMatchObject({ surviving_critical_findings: [{}] });
  }));

  it("captures the fresh verifier's answer from an agy worker, which reads its request as issued", () => inReview("pi", (review) => withVerifiersOnAgy(async () => {
    const { handle, native, first } = review;
    await native.capture(handle, first, [[REPORTS_LOST_ROW], [CLEAN]]);
    const verifier = await restarted(review, await panelWithARefusal(review));
    expect(cliRequestOf({ agent: "review-verifier-agent", tools: null, task: verifier.task }, null)).toMatchObject({ kind: "issued", identity: { requestId: verifier.authority.requestId } });
    const verdicts = ballot(review, verifier.authority, "upheld");
    await native.capture(handle, [verifier], [[verdicts]], { backend: "agy", evidence: "agy-result" });
    expect(transcript(handle, verifier)).toBe(verdicts);
    expect(await resume(review)).toMatchObject({ ok: true, action: { kind: "done" } });
  })));
});
