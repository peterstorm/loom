/** What reads a restarted standalone review (ADR-0204) after it completes: branch review and a remediation. Its successor is in `standalone-restart-successor.integration.test.ts`. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareRemediationFacadeStart, startRemediationFacade } from "../../../../src/handlers/helpers/programs/remediation";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { ask, branch, commit, fixReview, LOST_ROW, review, useBranchReviews } from "../../../fixtures/branch-reviews";
import { write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { withFixturePiSession } from "../../../fixtures/pi-session";
import { ALLOWED_GATE } from "../../../fixtures/remediation-gate";
import { answer, CLEAN, exhaustedReview, freshOf, publicationOf, restart, restartedFullReview, resume, RUN, TYPES } from "../../../fixtures/restarted-review";

useBranchReviews();

describe.sequential("what reads a restarted review", { timeout: 60_000 }, () => {
  it("counts it once for the branch, and a Fix Review of it can be restarted as well", async () => {
    const of = await restartedFullReview();
    expect(await ask(of.root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in review-1 (1)") });
    write(of.root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(of.root, "fix");
    const fix = await exhaustedReview(fixReview(publicationOf(of)), of.root, "fix-1");
    await answer(fix, freshOf(await restart(fix), fix.requests[0]), CLEAN);
    expect((await resume(fix)).action).toMatchObject({ kind: "done" });
    expect(await ask(of.root)).toEqual({ kind: "passthrough", text: "Branch Review: reviewed. 2 changed files, every one read as it is now, by review-1, fix-1.\n" });
  });

  it("gives a remediation the paths it may install", async () => {
    const of = await exhaustedReview();
    await answer(of, freshOf(await restart(of), of.requests[0]), CLEAN);
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    write(of.root, "src/pay.ts", "export const pay = () => 3;\n");
    const runs = join(of.root, "runs");
    const installed = await withFixturePiSession(of.root, async () => {
      const prepared = value(await prepareRemediationFacadeStart({ ...ALLOWED_GATE, repositoryStartPath: of.root, remediationRunsRoot: runs, remediationRun: "remediation-1",
        input: { sourceRunsRoot: runs, sourceRun: RUN, supportPaths: [], defectFamily: { kind: "not-required" } } }));
      return startRemediationFacade(value(createRunDirectory(runs, "remediation-1")), prepared.registration);
    });
    expect(installed, JSON.stringify(installed)).toMatchObject({ ok: true, action: { kind: "done", outcome: { kind: "remediation-installed" } } });
  });

  it("finds no word of a restart in a review that needed none", async () => {
    const { handle } = await review(branch(), RUN, TYPES, [LOST_ROW]);
    expect(Object.keys(JSON.parse(readFileSync(join(handle.runDirectory, "result.json"), "utf8")))).not.toContain("restarted_slots");
    expect(existsSync(join(handle.runDirectory, "artifacts", "slot-restarts"))).toBe(false);
  });
});
