/** `orchestration restart` of a successor review whose Refutation Panel has an exhausted verifier (ADR-0204). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../../../src/core/reviewer-contract";
import { replayStandaloneCapturedEvidence } from "../../../../src/handlers/helpers/programs/standalone";
import { useBranchReviews } from "../../../fixtures/branch-reviews";
import {
  answer, ballot, exhaust, freshOf, judgedBy, read, registrationOf, restart, restartedFullReview, resultOf, resume, spawned, taskOf,
} from "../../../fixtures/restarted-review";
import { successorOf } from "../../../fixtures/restarted-successor";

useBranchReviews();

const [CRITICAL] = REVIEWER_PAYLOAD_EXAMPLE_V2.findings;
const NEW_CRITICAL = { draft: { ...CRITICAL, file: "src/pay.ts", line: 1, claim: "pay pays twice" }, relation: { kind: "independent" } };

describe.sequential("restarting an exhausted verifier of a successor", { timeout: 60_000 }, () => {
  it("gives the fresh one a view of its own, and proves the result from its ballot", async () => {
    const { next, repaired } = await successorOf(await restartedFullReview());
    for (const [index, request] of next.requests.entries()) await answer(next, request, repaired(index === 0 ? [NEW_CRITICAL] : []));
    const [first, ...others] = spawned(await resume(next));
    expect(first.program).toBe("refutation-panel");
    for (const verifier of others) await answer(next, verifier, ballot(next, verifier, "upheld"));
    await exhaust(next, first, "{}");

    const restarted = await restart(next);
    const fresh = freshOf(restarted, first);
    const view = join(next.handle.runDirectory, "artifacts", "context-views", `${fresh.contextDigest}.md`);
    expect(taskOf(restarted)).toContain(`LOOM_CONTEXT_VIEW_PATH: ${view}\n`);
    expect(readFileSync(view, "utf8")).toContain("pay pays twice");
    expect(judgedBy(next, fresh)).toEqual(judgedBy(next, first));
    await answer(next, fresh, ballot(next, fresh, "upheld"));
    expect((await resume(next)).action).toMatchObject({ kind: "done" });
    expect(resultOf(next)).toMatchObject({
      schema_version: 3, surviving_critical_findings: [{ claim: "pay pays twice" }],
      restarted_slots: [{ slot_id: fresh.slotId, role: "review-verifier-agent", restarts: 1 }],
    });
    expect(await replayStandaloneCapturedEvidence(next.handle, registrationOf(next))).toMatchObject({ ok: true, json: read(next, "result.json") });
  });
});
