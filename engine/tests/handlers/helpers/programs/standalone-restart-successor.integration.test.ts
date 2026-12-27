/** A restarted standalone review (ADR-0204) as the predecessor of a disposition and a successor, and a successor that is restarted itself. */
import { describe, expect, it } from "vitest";
import { standaloneOriginReference } from "../../../../src/core/standalone-finding-origin";
import { at, disposeFrom, FULL, orchestrate, useBranchReviews } from "../../../fixtures/branch-reviews";
import { write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { answer, exhaust, freshOf, NO_RESTART, publicationOf, restart, restartedFullReview, resultOf, resume, started } from "../../../fixtures/restarted-review";

useBranchReviews();

describe.sequential("the successor of a restarted review", { timeout: 60_000 }, () => {
  it("gets its disposition and its lineage, and can be restarted as well", async () => {
    const of = await restartedFullReview();
    const disposed = await disposeFrom(of.root, at(of.root, "policy"), publicationOf(of), { kind: "first" });
    expect(disposed.action, JSON.stringify(disposed)).toMatchObject({ kind: "done" });
    expect((await orchestrate(of.root, ["restart", ...at(of.root, "policy")])).result).toEqual({ kind: "error", message: NO_RESTART });
    const { publication } = disposed.action?.outcome as { publication: unknown };
    write(of.root, "src/pay.ts", "export const pay = () => 3;\n");
    const next = await started({ schemaVersion: 3, ...FULL, files: ["src/pay.ts", "src/refund.ts"], successor: { source: publicationOf(of), disposition: { kind: "selected-record", publication } } }, of.root, "review-2");
    const packet = value(next.handle.readStandaloneSuccessorContext(next.requests[0].contextDigest));
    // Every attempt of the restarted slot is in the archive, the fresh one's too.
    expect(packet.variableContext.map(({ label }) => label).filter((label) => label.startsWith("predecessor-context:code-reviewer"))).toEqual([
      "predecessor-context:code-reviewer", "predecessor-context:code-reviewer:attempt-2", "predecessor-context:code-reviewer:restart-1",
    ]);
    const { lineageDigest, snapshotDigest, inventory } = JSON.parse(Buffer.from(packet.fixedContext.find(({ label }) => label === "standalone-lineage")?.bytes ?? []).toString());
    const repaired = JSON.stringify({ schemaVersion: 3, kind: "standalone-successor-review", lineageDigest, snapshotDigest, findings: [],
      priorAssessments: inventory.map(({ origin }: { origin: Parameters<typeof standaloneOriginReference>[0] }) => ({
        origin: standaloneOriginReference(origin), verdict: "repaired", reason: "Read again.", change: { path: "src/pay.ts", description: "It pays every row." },
      })) });
    for (const other of next.requests.slice(1)) await answer(next, other, repaired);
    await exhaust(next, next.requests[0], "{}");
    const fresh = freshOf(await restart(next), next.requests[0]);
    await answer(next, fresh, repaired);
    expect((await resume(next)).action).toMatchObject({ kind: "done" });
    expect(resultOf(next)).toMatchObject({ schema_version: 3, restarted_slots: [{ slot_id: fresh.slotId, restarts: 1 }] });
  });
});
