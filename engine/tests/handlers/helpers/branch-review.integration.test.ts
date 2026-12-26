/**
 * The Fix Review and `helper branch-review` end to end (loom#425): a branch is
 * reviewed, fixed, and asked again. What a completed program leaves in the
 * ledger is tested in `programs/branch-review-record.integration.test.ts`, and
 * how one answer is measured in `programs/branch-review-judgment.integration.test.ts`.
 */
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FIX_REVIEW_LENS_SECTION, FIX_REVIEWERS } from "../../../src/core/fix-review";
import { createBranchReviewHandler } from "../../../src/handlers/helpers/branch-review";
import { readFixRoundConvergence } from "../../../src/handlers/helpers/programs/fix-round-evidence";
import { parseRegistration } from "../../../src/handlers/helpers/programs/registration";
import { spawnGit } from "../../../src/utils/git-execution-policy";
import {
  all, ask, at, branch, commit, diffOf, disposeFrom, fixReview, FULL, IDENTITY, inputs, large, LOST_ROW, orchestrate, review, scopeOf, start, temp, useBranchReviews,
} from "../../fixtures/branch-reviews";
import { standalonePayload } from "../../fixtures/cited-review";
import { git, gitResult, write } from "../../fixtures/git-repository";
import { value } from "../../fixtures/parse-result";
import { withFixturePiSession as inDirectory } from "../../fixtures/pi-session";
import { readCoverageSubmitArgs } from "../../fixtures/read-coverage";

useBranchReviews();

describe.sequential("a branch's reviews, asked of the engine", { timeout: 60_000 }, () => {
  it("wants a full review, then a Fix Review of the fix alone, and is reviewed after it", async () => {
    const root = branch();
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch: start") });

    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    expect(first.said).not.toContain("branch-review-not-recorded");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in round-1 (1)") });

    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const owed = await ask(root);
    expect(owed.kind).toBe("block");
    expect(owed.text).toContain("1 file never reviewed, or changed since the last review of it: src/pay.ts.");
    // The answer prints the start input, so the parent copies it.
    const input: unknown = JSON.parse(owed.text.slice(owed.text.indexOf("{")));
    expect(input).toEqual(fixReview(first.publication));

    const second = await review(root, "fix-1", input);
    expect(second.requests.map(({ authority }) => authority.role)).toEqual([...FIX_REVIEWERS]);
    const packet = value(second.handle.readContext(second.requests[0]?.authority.contextDigest ?? ""));
    const lens = packet.fixedContext.find(({ label }) => label === FIX_REVIEW_LENS_SECTION);
    expect(Buffer.from(lens?.bytes ?? []).toString()).toContain("(round-1, src/pay.ts:1): pay loses a row");
    const registration = value(second.handle.readProgramRegistration()) as { authority: { scope: string[]; changed_paths: { base_revision: string } } };
    expect(registration.authority.scope).toEqual(["src/pay.ts"]);
    expect(registration.authority.changed_paths.base_revision).toBe(gitResult(root, ["rev-parse", "HEAD~1"]).stdout.trim());

    expect(await ask(root)).toEqual({ kind: "passthrough", text: "Branch Review: reviewed. 2 changed files, every one read as it is now, by round-1, fix-1.\n" });
  });

  it("splits a fix no one review can read, and is reviewed after exactly the reviews it printed", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    for (const name of ["a", "b", "c"]) write(root, `src/${name}.ts`, large(90_000, name));
    write(root, "src/golden.json", large(250_000, "g"));
    commit(root, "a fix, and much more");
    expect((await start(root, "refused", fixReview(first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("read-coverage budget") });

    const owed = await ask(root);
    expect(owed).toMatchObject({ kind: "block", text: expect.stringMatching(/No review can read src\/golden\.json \(its own diff is 2\d{5} units\)/) });
    expect(owed.text).toContain("A Fix Review cannot start: no review can read src/golden.json");
    expect(inputs(owed.text)).toEqual([all("src/a.ts", "src/b.ts"), all("src/c.ts", "src/pay.ts")]);
    // Measured from the repository's root, wherever in it the command runs.
    expect((await ask(join(root, "src"))).text).toBe(owed.text);

    rmSync(join(root, "src/golden.json"));
    commit(root, "leave the recorded file out");
    const [one, two, ...none] = inputs((await ask(root)).text);
    expect(none).toEqual([]);
    await review(root, "part-1", one);
    // The part that was read is not asked for again.
    expect(inputs((await ask(root)).text)).toEqual([two]);
    const last = await review(root, "part-2", two);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });

    // A small fix of the large branch is a Fix Review again: it is measured from the head that was read.
    write(root, "src/pay.ts", "export const pay = () => 4;\n");
    commit(root, "a small fix");
    const fix = await ask(root);
    expect(fix.text).toContain("Run a Fix Review: start");
    await review(root, "fix-1", JSON.parse(fix.text.slice(fix.text.indexOf("{"))));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
    expect(scopeOf(last.handle)).toEqual(["src/c.ts", "src/pay.ts"]);
  });

  it("asks for the full reviews in its place when nobody read what a Fix Review would rest on", async () => {
    const root = branch();
    for (const name of ["a", "b", "c"]) write(root, `src/${name}.ts`, large(90_000, name));
    commit(root, "a large change");
    const parts = [all("src/a.ts", "src/b.ts"), all("src/c.ts", "src/pay.ts", "src/refund.ts")];
    expect(inputs((await ask(root)).text)).toEqual(parts);
    const first = await review(root, "part-1", parts[0]);
    // Every file still unread changes again before anyone read it.
    write(root, "src/c.ts", large(91_000, "c"));
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "change the rest again");
    const owed = await ask(root);
    const refused = await start(root, "refused", fixReview(first.publication));
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining("already changed src/c.ts, src/pay.ts, src/refund.ts by then") });
    expect(owed.text).toContain("A Fix Review cannot start: a Fix Review reads only what changed since");
    expect(inputs(owed.text)).toEqual([parts[1]]);
    await review(root, "part-2", parts[1]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("measures an owed file the change left alone by its whole text", async () => {
    const root = branch();
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", large(130_000, "k"));
    commit(root, "main grows a file");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    await review(root, "round-1", FULL);
    await review(root, "named", { kind: "code", files: ["src/kept.ts"], dryRun: false }, [{ ...LOST_ROW, file: "src/kept.ts" }]);
    write(root, "src/refund.ts", large(130_000, "r"));
    commit(root, "a large repair elsewhere");
    const owed = await ask(root);
    expect(owed.text).toContain("A Fix Review cannot start: it would read more than the 240000 units one review can.");
    expect(inputs(owed.text)).toEqual([all("src/refund.ts"), all("src/kept.ts")]);
  });

  it("stays unreviewed when the Fix Review finds that the fix broke something, until that is fixed and read", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication), [{ ...LOST_ROW, claim: "the fix drops the guard" }]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in fix-1 (1)") });
    write(root, "src/pay.ts", "export const pay = () => 4;\n");
    commit(root, "fix the fix");
    await review(root, "fix-2", fixReview(second.publication));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps a critical standing in a file the fix left alone until a Fix Review has read that file", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW, { severity: "critical", file: "src/refund.ts", line: 1, claim: "refund pays nothing" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix one of the two");
    const second = await review(root, "fix-1", fixReview(first.publication));
    // The untouched file is in scope, and shown whole: its diff against the reviewed head is empty.
    expect(scopeOf(second.handle)).toEqual(["src/pay.ts", "src/refund.ts"]);
    expect(diffOf(second)).toEqual([["src/pay.ts", "text-diff"], ["src/refund.ts", "text-diff"]]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a review of an undone repair, whether it is reverted or put back to main's version", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, "src/kept.ts", "export const kept = 9;\n");
    commit(root, "repair");
    const second = await review(root, "fix-1", fixReview(first.publication));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
    git(root, [...IDENTITY, "revert", "--no-edit", "HEAD"]);
    const owed = await ask(root);
    expect(owed).toMatchObject({ kind: "block", text: expect.stringContaining("2 files never reviewed, or changed since the last review of them: src/pay.ts, src/kept.ts") });
    expect(owed.text).toContain(JSON.stringify(fixReview(second.publication)));
    const third = await review(root, "fix-2", fixReview(second.publication), [LOST_ROW]);
    expect(scopeOf(third.handle)).toEqual(["src/kept.ts", "src/pay.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in fix-2 (1)") });
  });

  it("asks again when a reviewed repair was never committed and is discarded, in the critical's file or another", async () => {
    for (const path of ["src/pay.ts", "src/kept.ts"]) {
      const root = branch();
      const first = await review(root, "round-1", FULL, [LOST_ROW]);
      write(root, path, "export const repaired = true;\n");
      await review(root, "fix-1", fixReview(first.publication));
      expect(await ask(root)).toMatchObject({ kind: "passthrough" });
      git(root, ["checkout", "-q", "--", path]);
      expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining(`the last review of it: ${path}.\nRun a full review`) });
    }
  });

  it("lets a full review clear a critical in uncommitted work that was discarded", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    await review(root, "round-2", FULL, [LOST_ROW]);
    git(root, ["checkout", "-q", "--", "src/pay.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch: start") });
    await review(root, "round-3", FULL);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a full review naming the file when a merge brings in main's own repair of it", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    await review(root, "named", { kind: "code", files: ["src/kept.ts"], dryRun: false }, [{ ...LOST_ROW, file: "src/kept.ts" }]);
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main repairs it");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("the owed files it does not change, src/kept.ts:") });
    await review(root, "named-again", { kind: "code", files: ["src/kept.ts"], dryRun: false });
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a Fix Review when a merge takes main's version of a repaired file", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/kept.ts", "export const kept = 9;\n");
    commit(root, "repair in the caller");
    const second = await review(root, "fix-1", fixReview(first.publication));
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main moves");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "-X", "theirs", "main"]);
    expect((await ask(root)).text).toContain(JSON.stringify(fixReview(second.publication)));
    expect(scopeOf((await review(root, "fix-2", fixReview(second.publication))).handle)).toEqual(["src/kept.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps a critical whose reviewed commit was amended away until a full review reads those bytes again", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "refund");
    await review(root, "round-2", FULL, [LOST_ROW]);
    write(root, "src/refund.ts", "export const refund = () => 6;\n");
    git(root, ["add", "-A"]);
    git(root, [...IDENTITY, "commit", "-q", "--amend", "-m", "refund, amended"]);
    const owed = await ask(root);
    expect(owed.text).toContain("Criticals not yet answered: round-2 (1).");
    expect(owed.text).toContain("Run a full review of the branch: start");
    await review(root, "round-3", FULL);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a full review after a review of some files, and obliges the reading of a named file nobody changed", async () => {
    const root = branch();
    await review(root, "pay", { kind: "code", files: ["src/pay.ts"], dryRun: false });
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("never reviewed, or changed since the last review of it: src/refund.ts.\nRun a full review of the branch: start") });
    const named = await review(root, "named", { kind: "code", files: ["src/kept.ts", "src/refund.ts"], dryRun: false });
    expect(diffOf(named)).toEqual([["src/kept.ts", "text-diff"], ["src/refund.ts", "text-diff"]]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("cannot judge a branch that shares no known history with a main branch", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    git(root, ["branch", "-m", "main", "trunk"]);
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringContaining("no merge base with any of origin/main, origin/master, main, master") });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    expect((await start(root, "fix-1", fixReview(first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("no merge base with any of") });
  });

  it("does not take a review of other work at the branch point for a review of this branch", async () => {
    const root = branch();
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 7;\n");
    const elsewhere = await review(root, "elsewhere", FULL);
    git(root, ["checkout", "-q", "--", "src/kept.ts"]);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch: start") });
    expect((await start(root, "x", fixReview(elsewhere.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("a review of other work") });
  });

  it("asks for a file changed after its review but not committed, tracked or not, and never vouches for a symlink", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, "src/new.ts", "export const added = 1;\n");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("src/new.ts, src/pay.ts") });
    git(root, ["checkout", "-q", "--", "src/pay.ts"]);
    rmSync(join(root, "src/new.ts"));
    symlinkSync("pay.ts", join(root, "src/link.ts"));
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("No review can read src/link.ts (it is a symlink)") });
  });

  it("leaves out the reviews of another branch", async () => {
    const root = branch();
    git(root, ["checkout", "-qb", "other", "main"]);
    write(root, "src/pay.ts", "export const pay = () => 2;\n");
    write(root, "src/refund.ts", "export const refund = () => 0;\n");
    commit(root, "the same change, reviewed elsewhere");
    await review(root, "elsewhere", FULL);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch: start") });
  });

  it("counts a refuted critical for nothing", async () => {
    const root = branch();
    await review(root, "round-1", FULL, [LOST_ROW], "refuted");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps the record of a review that a submitted reviewer completes, without a resume", async () => {
    const root = branch();
    const started = await start(root, "round-1", FULL);
    for (const { authority } of started.action?.requests ?? []) {
      const submitted = await orchestrate(root, ["submit", ...at(root, "round-1"), "--request", authority.requestId, "--slot", authority.slotId,
        "--attempt", "1", ...readCoverageSubmitArgs(join(root, "runs"), "round-1", authority)],
      standalonePayload());
      expect(submitted.result.kind, JSON.stringify(submitted)).not.toBe("error");
    }
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("rests a Fix Review on any recorded review that read the earlier change, not only the ones it names", async () => {
    const root = branch();
    await review(root, "refund", { kind: "code", files: ["src/refund.ts"], dryRun: false });
    const pay = await review(root, "pay", { kind: "code", files: ["src/pay.ts"], dryRun: false }, [LOST_ROW]);
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    expect((await start(root, "fix-1", fixReview(pay.publication))).action?.kind).toBe("spawn-batch");
  });

  it("remembers what was reviewed after the worktree with the review is gone", async () => {
    const root = branch();
    const linked = join(temp("loom-linked-"), "worktree");
    git(root, ["checkout", "-q", "main"]);
    git(root, ["worktree", "add", "-q", linked, "feature"]);
    mkdirSync(join(linked, "runs"));
    await review(linked, "round-1", FULL);
    git(root, ["worktree", "remove", "--force", linked]);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("does not ask for the Orchestration Records a derived review leaves out", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, ".claude/reviews/kept/notes.json", "{}\n");
    git(root, ["add", "-f", ".claude/reviews/kept/notes.json"]);
    commit(root, "keep the review's records");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("does not ask for the files a merge of main brought in, but does for one both sides changed", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main moves");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
    expect((await start(root, "nothing", fixReview(first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("nothing to review changed since") });

    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    expect(scopeOf(second.handle)).toEqual(["src/refund.ts"]);

    git(root, ["checkout", "-q", "main"]);
    write(root, "src/pay.ts", "// main's own line\nexport const pay = () => 1;\n");
    commit(root, "main changes pay too");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "-s", "ours", "--no-commit", "main"]);
    write(root, "src/pay.ts", "// main's own line\nexport const pay = () => 2;\n");
    commit(root, "merge main");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("src/pay.ts") });
  });

  it("refuses a Fix Review that could not vouch for the change, before a Run is claimed", async () => {
    const root = branch();
    // A review of one file says nothing of the other the branch had already changed.
    const narrow = await review(root, "narrow", { kind: "code", files: ["src/pay.ts"], dryRun: false });
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    const refused = await start(root, "fix-1", fixReview(narrow.publication));
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining("already changed src/refund.ts by then") });
    expect(readdirSync(join(root, "runs"))).toEqual(["narrow"]);

    const wrong = await start(root, "fix-1", fixReview({ ...narrow.publication, resultDigest: "0".repeat(64) }));
    expect(wrong.result).toMatchObject({ kind: "error", message: expect.stringContaining("published another result") });

    git(root, ["checkout", "-qB", "rewritten", "main"]);
    write(root, "src/pay.ts", "export const pay = () => 9;\n");
    commit(root, "another history");
    const rewritten = await start(root, "fix-1", fixReview(narrow.publication));
    expect(rewritten.result).toMatchObject({ kind: "error", message: expect.stringContaining("is not in HEAD's history") });
  });

  it("refuses reviews of different heads, a repeated one, and an input that names its own files", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "round-2", FULL);
    expect((await start(root, "x", fixReview(first.publication, second.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("answers reviews of one head") });
    expect((await start(root, "x", fixReview(first.publication, first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("names a review twice") });
    for (const input of [{ ...fixReview(first.publication), files: ["src/pay.ts"] }, { kind: "fix", files: null, dryRun: false }, fixReview()]) {
      expect((await start(root, "x", input)).result).toMatchObject({ kind: "error", message: expect.stringContaining("Fix Review's") });
    }
  });

  it("records and looks for Fix Rounds in the repository --repo names, wherever the command runs", async () => {
    const root = branch();
    const elsewhere = branch();
    const ledger = process.env.LOOM_BRANCH_REVIEW_DIR ?? "";
    const from = (run: string): readonly string[] => [...at(root, run), "--repo", root];
    const first = await review(root, "round-1", FULL);
    expect((await disposeFrom(elsewhere, from("policy-1"), first.publication, { kind: "first" })).action?.kind).toBe("done");
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    const refused = { kind: "error", message: expect.stringContaining("policy-1 already closed one") };
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);
    expect((await disposeFrom(elsewhere, from("policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);

    // A record that was lost is kept again by the resume that names the repository.
    rmSync(ledger, { recursive: true });
    await orchestrate(elsewhere, ["resume", ...from("policy-1")]);
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);
    expect((await orchestrate(elsewhere, ["resume", ...at(root, "policy-1"), "--repo"])).result).toMatchObject({ kind: "error", message: expect.stringContaining("--repo requires") });
  });

  it("measures a full round after a Fix Review from the last full round, and counts no refuted critical", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    await review(root, "fix-1", fixReview(first.publication), [{ severity: "critical", file: "src/pay.ts", line: 1, claim: "Pays three" }], "refuted");
    // Nothing was committed since the Fix Review, yet the line is still the fix's.
    await review(root, "round-2", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name it now" }]);
    const report = value(await inDirectory(root, () =>
      readFixRoundConvergence(join(root, "runs"), ["round-1", "fix-1", "round-2"], { git: spawnGit, root })));
    expect(report.rounds[1]).toMatchObject({ kind: "fix-review", survivingCriticals: 0,
      criticalAttribution: { selfInflicted: 0, earlier: 0, untraceable: 0, inherited: 0 } });
    expect(report.rounds[2]).toMatchObject({ kind: "later", trend: "flat", attribution: { selfInflicted: 1, earlier: 0, untraceable: 0 } });
  });

  it("counts a Fix Review as its own kind of round, and traces the critical it found to the fix", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const broken = await review(root, "fix-1", fixReview(first.publication), [{ severity: "critical", file: "src/pay.ts", line: 1, claim: "Pays three" }]);
    write(root, "src/pay.ts", "export const pay = () => 2;\n");
    commit(root, "fix the fix");
    await review(root, "fix-2", fixReview(broken.publication));
    const report = async (...rounds: readonly string[]) =>
      value(await inDirectory(root, () => readFixRoundConvergence(join(root, "runs"), ["round-1", ...rounds], { git: spawnGit, root })));
    const found = await report("fix-1");
    expect(found.rounds[1]).toMatchObject({ kind: "fix-review", survivingCriticals: 1, advisories: 0,
      criticalAttribution: { selfInflicted: 1, earlier: 0, untraceable: 0, inherited: 0 } });
    expect(found).toMatchObject({ recommendation: { kind: "continue", reason: "surviving-criticals" }, advisoryDefault: "deferred" });
    expect((await report("fix-1", "fix-2")).recommendation).toEqual({ kind: "stop-fix-reviewed" });
  });

  it("asks for a full review once the review a Fix Review would name is gone", async () => {
    const root = branch();
    await review(root, "round-1", FULL, [LOST_ROW]);
    rmSync(join(root, "runs", "round-1"), { recursive: true });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch: start") });
  });

  it.skipIf(process.getuid?.() === 0)("says which changed file it cannot read, and never answers past it", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    chmodSync(join(root, "src/pay.ts"), 0o000);
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringMatching(/src\/pay\.ts.*EACCES/s) });
  });

  it("refuses a registration whose frozen scope is not the one its input asks for", async () => {
    const root = branch();
    const mismatch = { ok: false, message: expect.stringContaining("differs from its frozen kind or complete scope") };
    const named = await review(root, "named", { kind: "code", files: ["src/pay.ts", "src/refund.ts"], dryRun: false });
    const registered = value(named.handle.readProgramRegistration()) as { input: object };
    expect(parseRegistration(registered).ok).toBe(true);
    for (const files of [["src/pay.ts"], null]) {
      expect(parseRegistration({ ...registered, input: { ...registered.input, files } })).toMatchObject(mismatch);
    }
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    const fix = value((await review(root, "fix-1", fixReview(named.publication))).handle.readProgramRegistration()) as { authority: { changed_paths: object } };
    expect(parseRegistration(fix).ok).toBe(true);
    // The change holds a file the frozen scope leaves out.
    const changed_paths = { ...fix.authority.changed_paths, unstaged: ["src/pay.ts", "src/refund.ts"] };
    expect(parseRegistration({ ...fix, authority: { ...fix.authority, changed_paths } })).toMatchObject(mismatch);
  });

  it("says which Orchestration Records a Fix Review left out", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, ".claude/plans/p.md", "# Plan\n");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect((await start(root, "fix-1", fixReview(first.publication))).action?.kind).toBe("spawn-batch");
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain('"runId":"fix-1","records":[".claude/plans/p.md"]');
    } finally {
      stderr.mockRestore();
    }
  });

  it("takes no arguments, and says when it is outside a repository", async () => {
    expect(await createBranchReviewHandler()("", ["--base", "main"])).toMatchObject({ kind: "error", message: expect.stringContaining("takes no arguments") });
    expect(await ask(temp("loom-no-repository-"))).toMatchObject({ kind: "error", text: expect.stringContaining("no Git repository") });
  });
});
