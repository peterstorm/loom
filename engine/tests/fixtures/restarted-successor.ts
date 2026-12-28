/** The successor of a done standalone review (ADR-0010), started over a branch whose repair is not committed. */
import { expect } from "vitest";
import { standaloneOriginReference } from "../../src/core/standalone-finding-origin";
import { at, disposeFrom, FULL } from "./branch-reviews";
import { write } from "./git-repository";
import { value } from "./parse-result";
import { publicationOf, started, type Review } from "./restarted-review";

/** The started successor of the done review `of`, the packet of its first reviewer, and an answer that calls every inherited Finding repaired and reports `findings`. */
export async function successorOf(of: Review) {
  const disposed = await disposeFrom(of.root, at(of.root, "policy"), publicationOf(of), { kind: "first" });
  expect(disposed.action, JSON.stringify(disposed)).toMatchObject({ kind: "done" });
  const { publication } = disposed.action?.outcome as { publication: unknown };
  write(of.root, "src/pay.ts", "export const pay = () => 3;\n");
  const next = await started({ schemaVersion: 3, ...FULL, files: ["src/pay.ts", "src/refund.ts"], successor: { source: publicationOf(of), disposition: { kind: "selected-record", publication } } }, of.root, "review-2");
  const packet = value(next.handle.readStandaloneSuccessorContext(next.requests[0].contextDigest));
  const { lineageDigest, snapshotDigest, inventory } = JSON.parse(Buffer.from(packet.fixedContext.find(({ label }) => label === "standalone-lineage")?.bytes ?? []).toString());
  const repaired = (findings: readonly unknown[] = []) => JSON.stringify({ schemaVersion: 3, kind: "standalone-successor-review", lineageDigest, snapshotDigest, findings,
    priorAssessments: inventory.map(({ origin }: { origin: Parameters<typeof standaloneOriginReference>[0] }) => ({
      origin: standaloneOriginReference(origin), verdict: "repaired", reason: "Read again.", change: { path: "src/pay.ts", description: "It pays every row." },
    })) });
  return { next, packet, repaired };
}
