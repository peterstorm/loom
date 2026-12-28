/** Whether a successor's run was registered as its start prepared it. What a restart puts in force is in `standalone-review.test.ts`. */
import { describe, expect, it } from "vitest";
import { REVIEWER_PROTOCOL_V6 } from "../../src/core/reviewer-contract";
import { registeredAsPrepared, type SuccessorPreparation } from "../../src/core/standalone-run-authority";
import { issuedStandaloneReview, STANDALONE_REVIEW_PATH } from "../fixtures/issued-standalone-review";

const { authority: registered, packets: [first, retry] } = issuedStandaloneReview(REVIEWER_PROTOCOL_V6, "run.prepared");
const PREPARED: SuccessorPreparation = {
  runId: "run.prepared", files: [STANDALONE_REVIEW_PATH], kind: "types", contexts: [{ attempts: [first.digest, retry.digest] }],
};

describe("registeredAsPrepared", () => {
  it("holds for the run, scope, kind and packets the start prepared", () => {
    expect(registeredAsPrepared({ registered }, PREPARED)).toBe(true);
  });

  it.each<[string, Partial<SuccessorPreparation>]>([
    ["another run", { runId: "run.other" }],
    ["another scope", { files: ["src/b.ts"] }],
    ["another kind", { kind: "comments" }],
    ["another first packet", { contexts: [{ attempts: [retry.digest, retry.digest] }] }],
    ["another retry packet", { contexts: [{ attempts: [first.digest, first.digest] }] }],
    ["no packets for its slot", { contexts: [] }],
  ])("does not hold for %s", (_what, other) => {
    expect(registeredAsPrepared({ registered }, { ...PREPARED, ...other })).toBe(false);
  });
});
