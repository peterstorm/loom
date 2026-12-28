/**
 * `orchestration restart` of a standalone review with an exhausted reviewer
 * (ADR-0204), asked of the helper. The rules of a fresh slot are tested in
 * `core/standalone-slot-restart.property.test.ts`, and the text its reviewer is
 * given in `handlers/retry-appendix-observation.test.ts`.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { LOST_ROW, useBranchReviews } from "../../../fixtures/branch-reviews";
import {
  addedArtifacts, answer, artifacts, ballot, CLEAN, exhaust, exhaustedReview, freshOf, read, refused, registrationOf, replayed, REPORTS_LOST_ROW, restart, resultOf, resume, RUN, spawned, started, taskOf,
} from "../../../fixtures/restarted-review";

useBranchReviews();

describe.sequential("restarting an exhausted reviewer", { timeout: 60_000 }, () => {
  it("asks only its slot again, in the same run, and finishes with the answers the others gave", async () => {
    const of = await started();
    const [code, types] = of.requests;
    await answer(of, types, CLEAN);
    const program = read(of, "program.json");
    const blocked = await exhaust(of, code, refused(LOST_ROW), refused());
    const runs = join(of.root, "runs");
    expect(blocked.action).toMatchObject({ kind: "blocked", diagnostic: {
      kind: "terminal-blocked", failed: { slotId: code.slotId, attempt: 2 },
      restart: `helper orchestration restart --runs-root '${runs}' --run '${join(runs, RUN)}'`,
    } });
    expect((await resume(of)).action).toEqual(blocked.action);

    const restarted = await restart(of);
    const fresh = freshOf(restarted, code);
    // Its reviewer is told what both refused attempts were refused for, and what the first one reported.
    expect(taskOf(restarted)).toMatch(/Before the restart, attempt 1: .*Before the restart, attempt 2: /su);
    expect(taskOf(restarted)).toContain("pay loses a row");
    expect(spawned(await resume(of))).toEqual([fresh]);

    await answer(of, fresh, CLEAN);
    const done = await resume(of);
    // The finding of the refused attempt that nobody answered for is still reported.
    expect(done.action).toMatchObject({ kind: "done", runId: RUN, unansweredFindings: { attempts: [{ requestId: code.requestId, open: { findings: [{ claim: "pay loses a row" }] } }] } });
    expect(resultOf(of)).toMatchObject({
      reviewer_evidence: [{ slot_id: fresh.slotId, attempt: 1 }, { slot_id: types.slotId, attempt: 1 }],
      restarted_slots: [{ slot_id: fresh.slotId, role: "code-reviewer", restarts: 1 }],
    });
    expect((await resume(of)).action).toEqual(done.action);
    expect(replayed(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
    expect(read(of, "program.json")).toBe(program);
  });

  it("restarts it again when the fresh slot is exhausted too, and says how often", async () => {
    const of = await exhaustedReview();
    const [code] = of.requests;
    const once = freshOf(await restart(of), code);
    await exhaust(of, once, refused(LOST_ROW));
    const again = await restart(of);
    const twice = freshOf(again, code, 2);
    expect(taskOf(again)).toContain("Before the restart, attempt 4: ");

    // The fresh slot has a retry of its own, which knows of the restarts as well.
    await answer(of, twice, refused());
    const retried = await resume(of);
    expect(spawned(retried)).toMatchObject([{ slotId: twice.slotId, attempt: 2 }]);
    expect(taskOf(retried)).toContain("Before the restart, attempt 4: ");
    await answer(of, spawned(retried)[0], REPORTS_LOST_ROW);
    for (const verifier of spawned(await resume(of))) await answer(of, verifier, ballot(of, verifier, "refuted"));
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    expect(resultOf(of).restarted_slots).toEqual([{ slot_id: twice.slotId, role: "code-reviewer", restarts: 2 }]);
  });

  it("gives every exhausted slot a fresh one in one call", async () => {
    const of = await started();
    for (const request of of.requests) await answer(of, request, refused());
    const retries = spawned(await resume(of));
    expect(retries.map(({ attempt }) => attempt)).toEqual([2, 2]);
    for (const retry of retries) await answer(of, retry, refused());
    const fresh = spawned(await restart(of));
    expect(fresh.map(({ slotId }) => slotId)).toEqual(of.requests.map(({ slotId }) => `${slotId}:restart-1`));
    expect(artifacts(of, "slot-restarts")).toHaveLength(2);
    for (const request of fresh) await answer(of, request, CLEAN);
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
  });
});

describe.sequential("a restart that a crash or damage stopped", { timeout: 60_000 }, () => {
  it.each([
    ["before its checkpoint moved on", false],
    ["before anything of the fresh slot was published", true],
  ])("is completed by the next resume, when it stopped %s", async (_when, unpublished) => {
    const of = await exhaustedReview();
    const [checkpoint, published] = [read(of, "checkpoint.json"), artifacts(of, "publications")];
    const fresh = freshOf(await restart(of), of.requests[0]);
    writeFileSync(join(of.handle.runDirectory, "checkpoint.json"), checkpoint);
    if (unpublished) for (const path of addedArtifacts(of, "publications", published)) rmSync(path);

    // A reader sees the restarted run, and writes nothing.
    expect(await inspectStandaloneFacade(of.handle, registrationOf(of))).toMatchObject({ ok: true, value: { kind: "awaiting-results" } });
    expect(read(of, "checkpoint.json")).toBe(checkpoint);
    expect(spawned(await resume(of))).toEqual([fresh]);
    expect(JSON.parse(read(of, "checkpoint.json"))).toMatchObject({ kind: "awaiting-results" });
    expect(artifacts(of, "slot-restarts")).toHaveLength(1);
    await answer(of, fresh, CLEAN);
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
  });

  it("is completed by the next resume as well when it was not the first of its slot", async () => {
    const of = await exhaustedReview();
    await exhaust(of, freshOf(await restart(of), of.requests[0]), refused());
    const checkpoint = read(of, "checkpoint.json");
    const twice = freshOf(await restart(of), of.requests[0], 2);
    writeFileSync(join(of.handle.runDirectory, "checkpoint.json"), checkpoint);

    expect(await inspectStandaloneFacade(of.handle, registrationOf(of))).toMatchObject({ ok: true, value: { kind: "awaiting-results" } });
    expect(spawned(await resume(of))).toEqual([twice]);
    expect(artifacts(of, "slot-restarts")).toHaveLength(2);
    await answer(of, twice, CLEAN);
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    expect(resultOf(of).restarted_slots).toEqual([{ slot_id: twice.slotId, role: "code-reviewer", restarts: 2 }]);
  });

  it("is not completed over a fresh packet that is gone", async () => {
    const of = await exhaustedReview();
    const published = artifacts(of, "publications");
    const fresh = freshOf(await restart(of), of.requests[0]);
    for (const path of addedArtifacts(of, "publications", published)) rmSync(path);
    rmSync(join(of.handle.runDirectory, "contexts", `${fresh.contextDigest}.json`));
    expect((await resume(of)).result).toEqual({ kind: "error", message: expect.stringContaining("context") });
  });

  it("proves no result without the request it published", async () => {
    const of = await exhaustedReview();
    const published = artifacts(of, "publications");
    const fresh = freshOf(await restart(of), of.requests[0]);
    const [own] = addedArtifacts(of, "publications", published);
    await answer(of, fresh, CLEAN);
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    rmSync(own);
    expect(replayed(of)).toMatchObject({ ok: false, message: expect.stringMatching(/publication/u) });
  });

  it.each([
    ["the record of the restart", "slot-restarts", "slot-restarts/1.json is unreadable"],
    ["the request it published", "publications", "publication"],
  ])("goes no further when %s was damaged, and says so", async (_what, directory, problem) => {
    const of = await exhaustedReview();
    const before = artifacts(of, directory);
    freshOf(await restart(of), of.requests[0]);
    for (const path of addedArtifacts(of, directory, before)) writeFileSync(path, "{}");
    expect((await resume(of)).result).toEqual({ kind: "error", message: expect.stringContaining(problem) });
  });
});
