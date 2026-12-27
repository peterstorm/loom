/** `orchestration restart` of a standalone review whose Refutation Panel has an exhausted verifier (ADR-0204). */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { useBranchReviews } from "../../../fixtures/branch-reviews";
import { value } from "../../../fixtures/parse-result";
import {
  answer, artifacts, ballot, exhaust, exhaustedReview, freshOf, judgedBy, NOTHING_TO_RESTART, read, replayed, REPORTS_LOST_ROW, restart, resultOf, resume, spawned, withPanel, type Review,
} from "../../../fixtures/restarted-review";

useBranchReviews();

/** A review whose first verifier is exhausted and whose others upheld the critical. */
async function exhaustedPanel(): Promise<Readonly<{ of: Review; exhausted: AgentRequestAuthority }>> {
  const { of, panel: [exhausted, ...others] } = await withPanel();
  for (const verifier of others) await answer(of, verifier, ballot(of, verifier, "upheld"));
  expect((await exhaust(of, exhausted, "{}")).action).toMatchObject({ kind: "blocked" });
  return { of, exhausted };
}

describe.sequential("restarting an exhausted verifier", { timeout: 60_000 }, () => {
  it.each([
    ["its answers were refused", (of: Review, request: AgentRequestAuthority) => answer(of, request, "{}")],
    ["it never answered", async ({ handle }: Review, request: AgentRequestAuthority) => { value(await handle.rejectCapture(request, "agent-failed: it stopped")); }],
  ])("asks its lens again when %s, and counts the verdicts of the panel in force", async (_why, fail) => {
    const { of, panel: [first, ...others] } = await withPanel();
    for (const verifier of others) await answer(of, verifier, ballot(of, verifier, "refuted"));
    await fail(of, first);
    const [retry] = spawned(await resume(of));
    expect(retry).toMatchObject({ slotId: first.slotId, attempt: 2 });
    await fail(of, retry);
    expect((await resume(of)).action).toMatchObject({ kind: "blocked", diagnostic: {
      kind: "refutation-verifier-exhausted", slotId: first.slotId, requestId: retry.requestId, message: expect.stringMatching(/\S/u),
      restart: expect.stringMatching(/^helper orchestration restart --runs-root /u),
    } });

    const fresh = freshOf(await restart(of), first);
    expect(judgedBy(of, fresh)).toEqual(judgedBy(of, first));
    expect(spawned(await resume(of))).toEqual([fresh]);
    expect((await restart(of)).result).toEqual({ kind: "error", message: NOTHING_TO_RESTART });
    // The fresh verifier has a retry of its own.
    await fail(of, fresh);
    const [again] = spawned(await resume(of));
    expect(again).toMatchObject({ slotId: fresh.slotId, attempt: 2 });
    await answer(of, again, ballot(of, again, "refuted"));

    const done = await resume(of);
    expect(done.action).toMatchObject({ kind: "done" });
    expect(resultOf(of)).toMatchObject({
      surviving_critical_findings: [], refuted_critical_findings: [{}],
      restarted_slots: [{ slot_id: fresh.slotId, role: "review-verifier-agent", lens: judgedBy(of, first).lens, restarts: 1 }],
    });
    expect((await resume(of)).action).toEqual(done.action);
  });

  it("proves the result again from the captures, and not without the fresh verifier's published request", async () => {
    const { of, exhausted } = await exhaustedPanel();
    const published = artifacts(of, "publications");
    const fresh = freshOf(await restart(of), exhausted);
    const [own] = artifacts(of, "publications").filter((name) => !published.includes(name));
    await answer(of, fresh, ballot(of, fresh, "upheld"));
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    expect(replayed(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
    rmSync(own);
    expect(replayed(of)).toEqual({ ok: false, message: "standalone refutation publication authority is absent" });
  });

  it.each([
    ["was recorded over another packet than the one it replaces", (record: string, digest: string) => record.replace(digest, "0".repeat(64)), "was recorded over another Context Packet"],
    ["cannot be read", () => "{}", "slot-restarts/1.json is unreadable"],
  ])("does not go on with a fresh verifier that %s", async (_why, damage, problem) => {
    const { of, exhausted } = await exhaustedPanel();
    const fresh = freshOf(await restart(of), exhausted);
    const [record] = artifacts(of, "slot-restarts");
    writeFileSync(record, damage(readFileSync(record, "utf8"), fresh.contextDigest));
    expect((await resume(of)).result).toEqual({ kind: "error", message: expect.stringContaining(problem) });
  });

  it("goes on after a reviewer of the same run was restarted, and names both", async () => {
    const of = await exhaustedReview();
    const reviewer = freshOf(await restart(of), of.requests[0]);
    await answer(of, reviewer, REPORTS_LOST_ROW);
    const [first, ...others] = spawned(await resume(of));
    for (const verifier of others) await answer(of, verifier, ballot(of, verifier, "upheld"));
    await exhaust(of, first, "{}");
    const verifier = freshOf(await restart(of), first);
    await answer(of, verifier, ballot(of, verifier, "upheld"));
    expect((await resume(of)).action).toMatchObject({ kind: "done" });
    expect(resultOf(of)).toMatchObject({ surviving_critical_findings: [{}], restarted_slots: [{ slot_id: reviewer.slotId }, { slot_id: verifier.slotId }] });
    expect(replayed(of)).toMatchObject({ ok: true, json: read(of, "result.json") });
  });
});
