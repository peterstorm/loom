/** How one Branch Review answer is measured in a real repository (loom#492): what it sizes, and which review it says can start. */
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { all, ask, branch, commit, fixReview, FULL, inputs, large, LOST_ROW, review, start, useBranchReviews } from "../../../fixtures/branch-reviews";
import { write } from "../../../fixtures/git-repository";

useBranchReviews();

describe.sequential("the plan of a branch's next review", { timeout: 60_000 }, () => {
  it("plans nothing for a branch whose bytes were all read", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    expect(await ask(root)).toEqual({ kind: "passthrough", text: expect.stringContaining("Branch Review: reviewed. 2 changed files") });
  });

  it("names the files of a directory whose place a file took, which no review can start on, and still plans the others", async () => {
    const root = branch();
    rmSync(join(root, "src"), { recursive: true });
    write(root, "src", "one file\n");
    write(root, "other.ts", "export const other = 1;\n");
    commit(root, "a directory becomes a file");
    expect((await start(root, "refused", FULL)).result).toMatchObject({ kind: "error" });
    const owed = await ask(root);
    expect(owed).toMatchObject({ kind: "block", text: expect.stringMatching(/No review can read src \(.*src\/kept\.ts \(.*src\/pay\.ts \(/) });
    expect(inputs(owed.text)).toEqual([all("other.ts")]);
  });

  it("names a symlink as one no review can read, and still plans the others, a deleted file among them", async () => {
    const root = branch();
    rmSync(join(root, "src/kept.ts"));
    symlinkSync("pay.ts", join(root, "src/link.ts"));
    const owed = await ask(root);
    expect(owed.text).toContain("No review can read src/link.ts (it is a symlink)");
    expect(inputs(owed.text)).toEqual([all("src/kept.ts", "src/pay.ts", "src/refund.ts")]);
  });

  it("asks for a full review, with the preflight's reason, where a Fix Review would rest on what nobody read", async () => {
    const root = branch();
    await review(root, "round-1", { kind: "code", files: ["src/pay.ts"], dryRun: false });
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    const owed = await ask(root);
    expect(owed.text).toContain("A Fix Review cannot start: a Fix Review reads only what changed since");
    expect(owed.text).toContain(`start standalone-review with ${JSON.stringify({ kind: "all", files: null, dryRun: false })}`);
  });

  it("prints the Fix Review while one reviewer can read it, and full reviews once a file of it is too large", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    const fits = await ask(root);
    expect(fits.text).toContain(`Run a Fix Review: start standalone-review with ${JSON.stringify(fixReview(first.publication))}`);
    write(root, "src/golden.json", large(250_000, "g"));
    const owed = await ask(root);
    expect(owed.text).toContain("A Fix Review cannot start: no review can read src/golden.json");
    expect(inputs(owed.text)).toEqual([all("src/pay.ts")]);
  });
});
