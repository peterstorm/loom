/** When `orchestration restart` of a standalone review is refused (ADR-0204), and that nothing is given away then. */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderRunCall } from "../../../../src/core/run-call";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { resumeStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { restartStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone-restart";
import { currentHostIdentity } from "../../../../src/machine/host-process";
import { runCallRecordPath } from "../../../../src/orchestration/run-call";
import { createRunDirectory, type RunDirHandle } from "../../../../src/orchestration/run-directory-handle";
import { at, branch, orchestrate, useBranchReviews } from "../../../fixtures/branch-reviews";
import { present, value } from "../../../fixtures/parse-result";
import {
  answer, artifacts, CLEAN, exhaustedReview, freshOf, NO_RESTART, NOTHING_TO_RESTART, read, refused, registrationOf, restart, resume, RUN, spawned, started, withPanel, type Review,
} from "../../../fixtures/restarted-review";

useBranchReviews();

/** Lose what attempt `wanted` of `request`'s slot was asked. */
function loseContext(of: Review, request: AgentRequestAuthority, wanted: number): void {
  const asked = present("the request", value(of.handle.readIssuedRequests()).find(({ slotId, attempt }) => slotId === request.slotId && attempt === wanted));
  rmSync(join(of.handle.runDirectory, "contexts", `${asked.contextDigest}.json`));
}
/** The message of a restart that could not give `request`'s slot a fresh one, over a problem that names `problem`. */
const notRestarted = ({ slotId }: AgentRequestAuthority, problem: string): RegExp => new RegExp(`^slot ${slotId} was not restarted: .*${problem}`, "u");

describe.sequential("a restart that is refused", { timeout: 60_000 }, () => {
  it("is one of a review with nothing exhausted: just restarted, or done", async () => {
    const of = await exhaustedReview();
    const nothing = { result: { kind: "error", message: NOTHING_TO_RESTART }, action: null };
    const fresh = freshOf(await restart(of), of.requests[0]);
    expect(await restart(of)).toMatchObject(nothing);
    expect(artifacts(of, "slot-restarts")).toHaveLength(1);
    await answer(of, fresh, CLEAN);
    await resume(of);
    const done = read(of, "result.json");
    expect(await restart(of)).toMatchObject(nothing);
    expect(read(of, "result.json")).toBe(done);
  });

  it.each([
    ["reviewers", started],
    ["verifiers", async () => (await withPanel()).of],
  ])("is one of a review whose %s can still answer", async (_who, reviewed) => {
    expect((await restart(await reviewed())).result).toEqual({ kind: "error", message: NOTHING_TO_RESTART });
  });

  it("is one into another run, which is not created", async () => {
    const of = await exhaustedReview();
    expect((await restart(of, "--new-run", "review-2")).result).toEqual({ kind: "error", message: expect.stringMatching(/^a standalone review is restarted in its own run, so restart takes no --new-run for it: /u) });
    expect(existsSync(join(of.root, "runs", "review-2"))).toBe(false);
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it("is one while another call has the run (ADR-0201)", async () => {
    const of = await exhaustedReview();
    writeFileSync(runCallRecordPath(of.handle.runDirectory), renderRunCall({ operation: "restart", host: currentHostIdentity(), startedAtMs: 5, commands: [] }));
    expect((await restart(of)).result).toEqual({ kind: "error", message: expect.stringContaining(`run ${RUN} takes one call at a time`) });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it.each([["first attempt", 1], ["retry", 2]])("is one of a slot whose %s was asked what can no longer be read", async (_which, wanted) => {
    const of = await exhaustedReview();
    loseContext(of, of.requests[0], wanted);
    expect((await restart(of)).result).toEqual({ kind: "error", message: expect.stringMatching(notRestarted(of.requests[0], "context")) });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it("is one of the slots left, when an earlier one of the call was restarted, and says so", async () => {
    const of = await started();
    for (const request of of.requests) await answer(of, request, refused());
    for (const retry of spawned(await resume(of))) await answer(of, retry, refused());
    const [first, second] = of.requests;
    loseContext(of, second, 1);
    const { result } = await restart(of);
    expect(result).toEqual({ kind: "error", message: expect.stringMatching(notRestarted(second, "context")) });
    expect(result).toEqual({ kind: "error", message: expect.stringMatching(new RegExp(` \\(restarted before that, and still so: ${first.slotId}\\)$`, "u")) });
    expect(artifacts(of, "slot-restarts")).toHaveLength(1);
  });

  it("is one of a run whose records can no longer be read once it was resumed", async () => {
    const of = await exhaustedReview();
    let reads = 0;
    /** `of`'s run, whose records of restarts are read `readable` times before they fail. */
    const failingAfter = (readable: number): RunDirHandle => ({ ...of.handle, readArtifactBytes: (path, maxBytes) => {
      if (!String(path).startsWith("slot-restarts/")) return of.handle.readArtifactBytes(path, maxBytes);
      reads += 1;
      return reads > readable
        ? { ok: false, error: { kind: "invalid-run-directory", field: "artifacts", message: "the disk is gone" } }
        : of.handle.readArtifactBytes(path, maxBytes);
    } });
    await resumeStandaloneFacade(failingAfter(Infinity), registrationOf(of));
    const readByResume = reads;
    reads = 0;
    expect(await restartStandaloneFacade(failingAfter(readByResume), registrationOf(of)))
      .toEqual({ ok: false, message: `slot ${of.requests[0].slotId} was not restarted: slot-restarts/1.json is unreadable: the disk is gone` });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it.each([["the fresh packets", "contexts"], ["the record", "artifacts"]])("is one that cannot keep %s, and can be given again", async (_what, directory) => {
    const of = await exhaustedReview();
    const locked = join(of.handle.runDirectory, directory);
    chmodSync(locked, 0o500);
    try {
      expect((await restart(of)).result).toEqual({ kind: "error", message: expect.stringMatching(notRestarted(of.requests[0], "")) });
      expect(artifacts(of, "slot-restarts")).toEqual([]);
    } finally {
      chmodSync(locked, 0o700);
    }
    freshOf(await restart(of), of.requests[0]);
  });

  it.each([
    ["registered nothing", null, NO_RESTART],
    ["registered what cannot be read", { schemaVersion: 1, kind: "standalone-disposition" }, "registered orchestration program is invalid: "],
  ])("is one of a run that %s", async (_what, program, message) => {
    const root = branch();
    mkdirSync(join(root, "runs"), { recursive: true });
    const handle = value(createRunDirectory(join(root, "runs"), RUN));
    if (program !== null) value(await handle.registerProgram(program));
    expect((await orchestrate(root, ["restart", ...at(root, RUN)])).result).toEqual({ kind: "error", message: expect.stringContaining(message) });
  });
});
