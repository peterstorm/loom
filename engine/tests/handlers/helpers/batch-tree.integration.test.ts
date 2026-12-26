/**
 * What a batch leaves in the repository it reads, reported end to end
 * (loom#481, ADR-0181): the orchestration helper prints a batch, a file
 * appears, and the run's next action names it.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../../src/core/orchestration-contract";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../../src/core/reviewer-contract";
import { emitRunAction } from "../../../src/handlers/helpers/orchestration";
import { parseRegisteredFacadeProgram, resumeStandaloneFacade } from "../../../src/handlers/helpers/programs";
import { openRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { at, branch, commit, emissionIn, FULL, orchestrate, start, useBranchReviews } from "../../fixtures/branch-reviews";
import { standalonePayload } from "../../fixtures/cited-review";
import { write } from "../../fixtures/git-repository";
import { value } from "../../fixtures/parse-result";
import { captureReviewedTranscript } from "../../fixtures/read-coverage";

useBranchReviews();

const RUN = "round-1";
const resume = (root: string) => orchestrate(root, ["resume", ...at(root, RUN)]);
const CRITICAL = { ...REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0], severity: "critical", file: "src/pay.ts", line: 1, claim: "pay loses a row" };

const handleOf = (root: string) => value(openRunDirectory(join(root, "runs"), RUN));
const answer = async (root: string, authority: AgentRequestAuthority, text: string) => value(await captureReviewedTranscript(handleOf(root), authority, [...Buffer.from(text)]));

const refused = (message: string) => ({ ok: false, error: { kind: "invalid-run-directory", field: "fixture", message } }) as const;

/** Every reviewer of the batch answers: the first with `findings`, the others with none. */
async function answerAll(root: string, { action }: Awaited<ReturnType<typeof start>>, findings: readonly unknown[] = []): Promise<void> {
  for (const [index, { authority }] of (action?.requests ?? []).entries()) {
    await answer(root, authority, standalonePayload(index === 0 ? findings : []));
  }
}

const logOf = (root: string) => join(root, "runs", RUN, "artifacts", "batch-trees");

/** A run's first batch as its driver gives it, and the helper's print of it over `handle` with parts of it replaced, as if no batch had been logged. */
async function firstBatch(root: string) {
  await start(root, RUN, FULL);
  rmSync(logOf(root), { recursive: true });
  const handle = handleOf(root);
  const registered = parseRegisteredFacadeProgram(value(handle.readProgramRegistration()));
  if (registered.kind !== "registered" || registered.program.kind !== "standalone-review") throw new Error("the run is a standalone review");
  const driven = await resumeStandaloneFacade(handle, registered.program);
  if (!driven.ok) throw new Error(driven.message);
  return async (replaced: Partial<RunDirHandle>) => {
    const { emission, said, action } = emissionIn(root);
    await emitRunAction({ ...handle, ...replaced }, driven.action, emission, root);
    return { said: said(), action: action() };
  };
}

describe.sequential("the files a batch leaves behind", { timeout: 60_000 }, () => {
  it("are named by every resume until they are gone, with the agents that were out", async () => {
    const root = branch();
    const started = await start(root, RUN, FULL);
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
    const started = await start(root, RUN, FULL);
    write(root, "page.json", "");
    await answerAll(root, started);
    expect((await resume(root)).action).toMatchObject({ kind: "done", treeChanges: { changes: [{ path: "page.json", change: "added" }] } });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
  });

  it("are counted from the panel's batch once the reviewers' is over", async () => {
    const root = branch();
    const started = await start(root, RUN, FULL);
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

  it("are counted anew from a retry that goes out with a reviewer still at work", async () => {
    const root = branch();
    const [first, second] = (await start(root, RUN, FULL)).action?.requests ?? [];
    if (first === undefined || second === undefined) throw new Error("the review has two reviewers");
    write(root, "page.json", "");
    await answer(root, second.authority, "no payload at all");
    const retried = await resume(root);
    expect(retried.said).toBe("");
    expect(retried.action).toMatchObject({ kind: "spawn-batch", treeChanges: { changes: [{ path: "page.json", change: "added" }] } });
    const requests = retried.action?.requests.map(({ authority: { requestId, role } }) => ({ requestId, role })) ?? [];
    expect(requests[0]?.requestId).toBe(first.authority.requestId);
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
    write(root, "second.json", "");
    expect((await resume(root)).action).toMatchObject({ treeChanges: { changes: [{ path: "second.json", change: "added" }], whileOut: requests } });
  });

  it("are named by an action that refuses to go on, and by the next one", async () => {
    const root = branch();
    await start(root, RUN, FULL);
    write(root, "page.json", "");
    const handle = handleOf(root);
    const { emission, action } = emissionIn(root);
    await emitRunAction(handle, { kind: "blocked", runId: handle.runId, diagnostic: { kind: "wave-gate-blocked", message: "stale" } }, emission, root);
    const treeChanges = { changes: [{ path: "page.json", change: "added" }] };
    expect(action()).toMatchObject({ kind: "blocked", treeChanges });
    expect((await resume(root)).action).toMatchObject({ kind: "spawn-batch", treeChanges });
  });

  it("say so when the log cannot be read", async () => {
    const root = branch();
    await start(root, RUN, FULL);
    const entry = join(logOf(root), "1.json");
    rmSync(entry);
    writeFileSync(entry, "{}");
    expect((await resume(root)).action).toMatchObject({ kind: "spawn-batch", treeChanges: { kind: "not-compared", reason: expect.stringContaining("batch-trees/1.json") } });
  });

  it("say so when the run's registration does not tell which repository, or the first entry cannot be kept", async () => {
    const print = await firstBatch(branch());
    const unreadable = await print({ readProgramRegistration: () => refused("no registration") });
    expect(unreadable.action).toMatchObject({ kind: "spawn-batch", treeChanges: { kind: "not-compared", reason: "no registration" } });
    const invalid = await print({ readProgramRegistration: () => ({ ok: true, value: { kind: "standalone-review" } }) });
    expect(invalid.action).toMatchObject({ kind: "spawn-batch", treeChanges: { kind: "not-compared", reason: "reviewer registration version must be own data" } });
    expect([unreadable.said, invalid.said]).toEqual(["", ""]);

    const unkept = await print({ publishArtifactSet: async () => refused("no space") });
    expect(unkept.action).toMatchObject({ kind: "spawn-batch", treeChanges: { kind: "not-compared" } });
    expect(JSON.parse(unkept.said)).toEqual({ kind: "batch-tree-not-recorded", runId: RUN, reason: "no space" });
  });

  it("are not the review's own records, nor a commit of the same bytes", async () => {
    const root = branch();
    await start(root, RUN, FULL);
    write(root, ".claude/state/note.json", "{}");
    commit(root, "nothing the project holds");
    expect((await resume(root)).action).not.toHaveProperty("treeChanges");
  });
});
