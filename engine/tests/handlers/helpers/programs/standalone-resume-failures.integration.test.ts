/** A resume that cannot write what it decided says so, at whichever stage of the review it is. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resumeStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { useBranchReviews } from "../../../fixtures/branch-reviews";
import { answer, ballot, CLEAN, read, refused, registrationOf, resume, started, withPanel, type Review } from "../../../fixtures/restarted-review";

useBranchReviews();

async function withRefusedAnswer(): Promise<Review> {
  const of = await started();
  await answer(of, of.requests[0], refused());
  return of;
}
async function withJudgedPanel(): Promise<Review> {
  const { of, panel } = await withPanel();
  for (const verifier of panel) await answer(of, verifier, ballot(of, verifier, "upheld"));
  return of;
}
/** A review whose checkpoint is the one before the last: judged, and its result still to be published. */
async function readyToFinalize(): Promise<Review> {
  const of = await started();
  for (const request of of.requests) await answer(of, request, CLEAN);
  await resume(of);
  writeFileSync(join(of.handle.runDirectory, "checkpoint.json"), JSON.stringify({ ...JSON.parse(read(of, "checkpoint.json")), kind: "ready-to-finalize" }));
  return of;
}

describe.sequential("a resume that cannot write the checkpoint", { timeout: 60_000 }, () => {
  it.each([
    ["awaiting-results", withRefusedAnswer],
    ["awaiting-refutation", withJudgedPanel],
    ["ready-to-finalize", readyToFinalize],
  ])("is reported as failed from %s", async (stage, reviewed) => {
    const of = await reviewed();
    expect(JSON.parse(read(of, "checkpoint.json"))).toMatchObject({ kind: stage });
    const full = { ...of.handle, writeCheckpoint: async () => { throw new Error("the disk is full"); } };
    expect(await resumeStandaloneFacade(full, registrationOf(of))).toEqual({ ok: false, message: "the disk is full" });
  });
});
