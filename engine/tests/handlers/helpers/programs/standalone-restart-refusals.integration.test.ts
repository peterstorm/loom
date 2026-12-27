/** When `orchestration restart` of a standalone review is refused (ADR-0204), and that nothing is given away then. */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderRunCall } from "../../../../src/core/run-call";
import { currentHostIdentity } from "../../../../src/machine/host-process";
import { runCallRecordPath } from "../../../../src/orchestration/run-call";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { at, branch, orchestrate, useBranchReviews } from "../../../fixtures/branch-reviews";
import { present, value } from "../../../fixtures/parse-result";
import {
  answer, artifacts, CLEAN, exhaustedReview, freshOf, NO_RESTART, NOTHING_TO_RESTART, read, restart, resume, RUN, started, withPanel,
} from "../../../fixtures/restarted-review";

useBranchReviews();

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
    writeFileSync(runCallRecordPath(of.handle.runDirectory), renderRunCall({ operation: "restart", host: currentHostIdentity(), startedAtMs: 5 }));
    expect((await restart(of)).result).toEqual({ kind: "error", message: expect.stringContaining(`run ${RUN} takes one call at a time`) });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it.each([["first attempt", 1], ["retry", 2]])("is one of a slot whose %s was asked what can no longer be read", async (_which, wanted) => {
    const of = await exhaustedReview();
    const asked = present("the request", value(of.handle.readIssuedRequests()).find(({ slotId, attempt }) => slotId === of.requests[0].slotId && attempt === wanted));
    rmSync(join(of.handle.runDirectory, "contexts", `${asked.contextDigest}.json`));
    expect((await restart(of)).result).toEqual({ kind: "error", message: expect.stringContaining("context") });
    expect(artifacts(of, "slot-restarts")).toEqual([]);
  });

  it.each([["the fresh packets", "contexts"], ["the record", "artifacts"]])("is one that cannot keep %s, and can be given again", async (_what, directory) => {
    const of = await exhaustedReview();
    const locked = join(of.handle.runDirectory, directory);
    chmodSync(locked, 0o500);
    try {
      expect((await restart(of)).result).toMatchObject({ kind: "error" });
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
