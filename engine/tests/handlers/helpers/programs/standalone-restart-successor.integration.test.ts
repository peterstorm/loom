/** A restarted standalone review (ADR-0204) as the predecessor of a disposition and a successor, and a successor whose reviewer is restarted itself. */
import { describe, expect, it } from "vitest";
import { at, orchestrate, useBranchReviews } from "../../../fixtures/branch-reviews";
import { answer, exhaust, freshOf, NO_RESTART, restart, restartedFullReview, resultOf, resume, taskOf } from "../../../fixtures/restarted-review";
import { successorOf } from "../../../fixtures/restarted-successor";

useBranchReviews();

describe.sequential("the successor of a restarted review", { timeout: 60_000 }, () => {
  it("gets its disposition and its lineage, and its exhausted reviewer can be restarted as well", async () => {
    const of = await restartedFullReview();
    const { next, packet, repaired } = await successorOf(of);
    expect((await orchestrate(of.root, ["restart", ...at(of.root, "policy")])).result).toEqual({ kind: "error", message: NO_RESTART });
    // Every attempt of the restarted slot is in the archive, the fresh one's too.
    expect(packet.variableContext.map(({ label }) => label).filter((label) => label.startsWith("predecessor-context:code-reviewer"))).toEqual([
      "predecessor-context:code-reviewer", "predecessor-context:code-reviewer:attempt-2", "predecessor-context:code-reviewer:restart-1",
    ]);
    for (const other of next.requests.slice(1)) await answer(next, other, repaired());
    await exhaust(next, next.requests[0], "{}");
    const restarted = await restart(next);
    const fresh = freshOf(restarted, next.requests[0]);
    expect(taskOf(restarted)).toContain("an exact predecessor-context:ROLE[:restart-N][:attempt-2] using --archive LABEL");
    await answer(next, fresh, repaired());
    expect((await resume(next)).action).toMatchObject({ kind: "done" });
    expect(resultOf(next)).toMatchObject({ schema_version: 3, restarted_slots: [{ slot_id: fresh.slotId, restarts: 1 }] });
  });
});
