/**
 * What a batch leaves in the repository it reads, reported end to end
 * (loom#481, ADR-0181): the orchestration helper prints a batch, a file
 * appears, and the run's next action names it.
 */
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../../src/core/reviewer-contract";
import { openRunDirectory } from "../../../src/orchestration/run-directory-handle";
import { at, branch, commit, FULL, orchestrate, start, useBranchReviews } from "../../fixtures/branch-reviews";
import { write } from "../../fixtures/git-repository";
import { value } from "../../fixtures/parse-result";
import { captureReviewedTranscript } from "../../fixtures/read-coverage";

useBranchReviews();

const RUN = "round-1";
const resume = (root: string) => orchestrate(root, ["resume", ...at(root, RUN)]);
const CRITICAL = { ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], severity: "critical", file: "src/pay.ts", line: 1, claim: "pay loses a row" };

/** Every reviewer of the batch answers: the first with `findings`, the others with none. */
async function answerAll(root: string, { action }: Awaited<ReturnType<typeof start>>, findings: readonly unknown[] = []): Promise<void> {
  const handle = value(openRunDirectory(join(root, "runs"), RUN));
  for (const [index, { authority }] of (action?.requests ?? []).entries()) {
    const payload = { schemaVersion: 2, kind: "standalone-review", findings: index === 0 ? findings : [] };
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(JSON.stringify(payload))]));
  }
}

describe.sequential("the files a batch leaves behind", { timeout: 60_000 }, () => {
  it("are named by every resume until they are gone, with the agents that were out", async () => {
    const root = branch();
    const started = await start(root, "round-1", FULL);
    expect(started.action).not.toHaveProperty("treeChanges");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");

    write(root, "page.json", "");
    write(root, "src/kept.ts", "export const kept = 0;\n");
    const changed = [{ path: "page.json", change: "added" }, { path: "src/kept.ts", change: "changed" }];
    for (const again of [await resume(root), await resume(root)]) {
      expect(again.action).toMatchObject({ kind: "spawn-batch", treeChanges: {
        kind: "changed", changes: changed, whileOut: started.action?.requests.map(({ authority: { requestId, role } }) => ({ requestId, role })) } });
    }

    rmSync(join(root, "page.json"));
    write(root, "src/kept.ts", "export const kept = 1;\n");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
  });

  it("are named by the finished review, and no work done after it is", async () => {
    const root = branch();
    const started = await start(root, "round-1", FULL);
    write(root, "page.json", "");
    await answerAll(root, started);
    expect((await resume(root)).action).toMatchObject({ kind: "done", treeChanges: { changes: [{ path: "page.json", change: "added" }] } });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
  });

  it("are counted from the panel's batch once the reviewers' is over", async () => {
    const root = branch();
    const started = await start(root, "round-1", FULL);
    write(root, "page.json", "");
    await answerAll(root, started, [CRITICAL]);
    const panel = { role: "review-verifier-agent" };
    expect((await resume(root)).action).toMatchObject({
      kind: "spawn-batch", requests: [{ authority: panel }, { authority: panel }, { authority: panel }],
      treeChanges: { changes: [{ path: "page.json", change: "added" }] },
    });
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
    write(root, "second.json", "");
    expect((await resume(root)).action).toMatchObject({ treeChanges: { changes: [{ path: "second.json", change: "added" }], whileOut: [panel, panel, panel] } });
  });

  it("say so when the record cannot be read, or could not be kept", async () => {
    const root = branch();
    await start(root, "round-1", FULL);
    const records = join(root, "runs", RUN, "artifacts", "batch-trees");
    const [record, ...others] = readdirSync(records);
    expect(others).toEqual([]);
    rmSync(join(records, record ?? ""));
    writeFileSync(join(records, record ?? ""), "{}");
    const unread = await resume(root);
    expect(unread.action).toMatchObject({ kind: "spawn-batch", treeChanges: { kind: "not-compared", reason: expect.stringContaining("batch-trees/") } });
    expect(unread.said).toContain("batch-tree-not-recorded");
  });

  it("are not the review's own records, nor a commit of the same bytes", async () => {
    const root = branch();
    await start(root, "round-1", FULL);
    write(root, ".claude/state/note.json", "{}");
    commit(root, "nothing the project holds");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
  });
});
