/**
 * What a completed review or disposition leaves in the ledger, and which round
 * may call itself the first (loom#425), over the orchestration helper itself.
 * A suite of its own, small enough for the Change Gate to ask it about each mutant.
 */
import { appendFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StandalonePublicationReference } from "../../../../src/core/standalone-lineage-contract";
import { keepCompletion } from "../../../../src/handlers/helpers/programs";
import { readReview, reviewedHeadAt } from "../../../../src/handlers/helpers/programs/branch-review-record";
import type { FacadeAction } from "../../../../src/handlers/helpers/programs/program-result";
import { openRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { spawnGit } from "../../../../src/utils/git-execution-policy";
import type { GitSpawnOutcome } from "../../../../src/utils/git-spawn-outcome";
import {
  amendAndPrune, ask, at, branch, commit, disposeFrom, fixReview, FULL, headOf, orchestrate, review, temp, useBranchReviews,
} from "../../../fixtures/branch-reviews";
import { committedRepository, gitResult, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";

useBranchReviews();

describe.sequential("the ledger records of a branch's reviews", { timeout: 60_000 }, () => {
  it("refuses to call a second Fix Round the first, and names the one before it", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    const dispose = (run: string, source: StandalonePublicationReference, round: unknown) => disposeFrom(root, at(root, run), source, round);
    const policy = await dispose("policy-1", first.publication, { kind: "first" });
    expect(policy.action?.kind, JSON.stringify(policy)).toBe("done");
    const { publication } = (policy.action as unknown as { outcome: { publication: unknown } }).outcome;
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    const again = await dispose("policy-2", second.publication, { kind: "first" });
    expect(again.result).toMatchObject({ kind: "error", message: expect.stringContaining("policy-1 already closed one") });
    expect(again.result).toMatchObject({ message: expect.stringContaining(JSON.stringify(publication)) });
    const later = await dispose("policy-2", second.publication, { kind: "later", previous: publication });
    expect(later.action?.kind).toBe("done");
    // A source that cannot be read is refused by the publication, in its own words, not by the check for earlier rounds.
    const gone = { ...second.publication, locator: join(root, "runs", "never-run") };
    const unreadable = await orchestrate(root, ["start", "standalone-disposition", ...at(root, "policy-x")], {
      source: gone, previous: null, record: { schemaVersion: 2, source: gone, provenance: "DECLARED", revision: { kind: "initial" }, round: { kind: "first" }, entries: [] },
    });
    expect(unreadable.result).toMatchObject({ kind: "error", message: expect.stringMatching(/ENOENT.*never-run/s) });

    // With two rounds closed the refusal names the later one; a round whose Run Directory is gone cannot be named.
    write(root, "src/pay.ts", "export const pay = () => 4;\n");
    commit(root, "fix again");
    const third = await review(root, "fix-2", fixReview(second.publication));
    expect((await dispose("policy-3", third.publication, { kind: "first" })).result).toMatchObject({ message: expect.stringContaining("policy-2 already closed one") });
    for (const run of ["policy-1", "policy-2"]) rmSync(join(root, "runs", run), { recursive: true });
    expect((await dispose("policy-3", third.publication, { kind: "first" })).action?.kind).toBe("done");
  });

  it("neither accepts nor records a round for a repository that does not hold the reviewed head", async () => {
    const root = branch();
    const elsewhere = temp("loom-elsewhere-");
    committedRepository(elsewhere, { "other.md": "Another repository\n" });
    const first = await review(root, "round-1", FULL);
    const refused = await disposeFrom(elsewhere, at(root, "policy-1"), first.publication, { kind: "first" });
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining(`which the repository at ${elsewhere} does not hold`) });
    expect(readdirSync(join(root, "runs"))).toEqual(["round-1"]);

    const resumed = await orchestrate(elsewhere, ["resume", ...at(root, "round-1")]);
    expect(resumed.action?.kind).toBe("done");
    expect(resumed.said).toContain("does not hold");
    expect(readdirSync(process.env.LOOM_BRANCH_REVIEW_DIR ?? "")).toHaveLength(1);
  });

  it("still closes the first Fix Round, and records it, once Git pruned the amended head its review read", async () => {
    const root = branch();
    const reviewed = headOf(root);
    const first = await review(root, "round-1", FULL);
    amendAndPrune(root);
    expect(() => gitResult(root, ["cat-file", "-e", reviewed])).toThrow("cat-file");
    expect((await orchestrate(root, ["resume", ...at(root, "round-1")])).said).not.toContain("branch-review-not-recorded");
    const policy = await disposeFrom(root, at(root, "policy-1"), first.publication, { kind: "first" });
    expect(policy.action?.kind, JSON.stringify(policy)).toBe("done");
    expect(policy.said).not.toContain("branch-review-not-recorded");
    const [repository] = readdirSync(process.env.LOOM_BRANCH_REVIEW_DIR ?? "");
    expect(readdirSync(join(process.env.LOOM_BRANCH_REVIEW_DIR ?? "", repository ?? "")).filter((name) => name.startsWith("fix-round."))).toHaveLength(1);
  });

  it("takes a reviewed head for pruned only when Git proves it absent and the ledger has the review", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    const { record } = value(await inDirectory(root, () => readReview(join(root, "runs", "round-1"))));
    const recorded = [{ sequence: 1, record }];
    const answering = (outcome: GitSpawnOutcome) => ({ git: () => outcome, root });
    const exited = (status: number) => ({ kind: "exited" as const, status, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    expect(record.publication).toEqual(first.publication);
    expect(reviewedHeadAt(answering(exited(0)), record, [])).toEqual({ ok: true, value: "held" });
    expect(reviewedHeadAt(answering(exited(1)), record, recorded)).toEqual({ ok: true, value: "pruned" });
    const another = { sequence: 1, record: { ...record, publication: { ...record.publication, runId: "another" } } };
    for (const records of [[], [another]]) {
      expect(reviewedHeadAt(answering(exited(1)), record, records)).toMatchObject({ ok: false, message: expect.stringContaining("does not hold") });
    }
    const failed = spawnGit(["cat-file", "--no-such-option"], { cwd: root, maxBuffer: 1024 * 1024 });
    expect(reviewedHeadAt(answering(failed), record, recorded)).toMatchObject({ ok: false, message: expect.stringContaining("git cat-file -e") });
  });

  it("asks for a new review when an earlier round is on the branch and the head this one read was pruned", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    expect((await disposeFrom(root, at(root, "policy-1"), first.publication, { kind: "first" })).action?.kind).toBe("done");
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const reviewed = headOf(root);
    const second = await review(root, "fix-1", fixReview(first.publication));
    amendAndPrune(root);
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toEqual({ kind: "error", message:
      expect.stringMatching(new RegExp(`policy-1 already closed one\\. The commit this round reviewed, ${reviewed}, .* review the branch again`, "u")) });
  });

  it("says when a record cannot be kept or read, and never answers past it", async () => {
    const root = branch();
    const ledger = process.env.LOOM_BRANCH_REVIEW_DIR ?? "";
    writeFileSync(ledger, "a file where the ledger's directory belongs");
    const first = await review(root, "round-1", FULL);
    expect(first.said).toContain("branch-review-not-recorded");
    expect(first.said).toContain("resume this Run with --repo <the repository it reviewed>");
    rmSync(ledger);
    expect((await orchestrate(root, ["resume", ...at(root, "round-1")])).said).not.toContain("branch-review-not-recorded");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });

    const [repository] = readdirSync(ledger);
    writeFileSync(join(ledger, repository ?? "", "branch-review.broken.json"), "{");
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringContaining("is not JSON") });
  });

  it("has nothing to keep for a disposition that published none", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    await disposeFrom(root, at(root, "policy-1"), first.publication, { kind: "first" });
    const handle = value(openRunDirectory(join(root, "runs"), "policy-1"));
    const done = { kind: "done", runId: handle.runId, outcome: {} } as unknown as FacadeAction;
    expect(await inDirectory(root, () => keepCompletion(handle, done, root))).toBeNull();
  });

  it("says why a completed review whose published result was altered leaves no record", async () => {
    const root = branch();
    const { handle } = await review(root, "round-1", FULL);
    appendFileSync(join(root, "runs", "round-1", "result.json"), "\n");
    const done = { kind: "done", runId: handle.runId, outcome: {} } as unknown as FacadeAction;
    expect(await inDirectory(root, () => keepCompletion(handle, done, root))).toEqual(expect.stringContaining("published standalone result bytes differ"));
  });
});
