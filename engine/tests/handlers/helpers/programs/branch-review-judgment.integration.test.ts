/** How one Branch Review answer is measured in a real repository (loom#492): what it sizes, and which review it says can start. */
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { all, ask, branch, commit, diffOf, fixReview, FULL, IDENTITY, inputs, large, LOST_ROW, review, useBranchReviews } from "../../../fixtures/branch-reviews";
import { git, write } from "../../../fixtures/git-repository";

useBranchReviews();

describe.sequential("the plan of a branch's next review", { timeout: 60_000 }, () => {
  it("plans nothing for a branch whose bytes were all read", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    expect(await ask(root)).toEqual({ kind: "passthrough", text: expect.stringContaining("Branch Review: reviewed. 2 changed files") });
  });

  it.each([
    ["a file takes a directory's place", "src", "src", [["src", "text-diff"], ["src/kept.ts", "text-diff"], ["src/pay.ts", "text-diff"]]],
    ["a directory takes a file's place", "src/pay.ts", "src/pay.ts/index.ts",
      [["src/pay.ts", "text-diff"], ["src/pay.ts/index.ts", "text-diff"], ["src/refund.ts", "text-diff"]]],
  ])("asks for a review that starts and vouches when %s", async (_swap, removed, written, diff) => {
    const root = branch();
    rmSync(join(root, removed), { recursive: true });
    write(root, written, "export const swapped = 1;\n");
    commit(root, "a swap");
    expect((await ask(root)).text).toContain(`start standalone-review with ${JSON.stringify({ kind: "all", files: null, dryRun: false })}`);
    expect(diffOf(await review(root, "round-1", FULL))).toEqual(diff);
    expect(await ask(root)).toMatchObject({ kind: "passthrough", text: expect.stringContaining("Branch Review: reviewed. 3 changed files") });
  });

  it("asks for a full review that starts when a file the branch added became a directory and the review of it is gone", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    rmSync(join(root, "src/refund.ts"));
    write(root, "src/refund.ts/index.ts", "export const refund = () => 0;\n");
    commit(root, "a swap");
    rmSync(first.publication.locator, { recursive: true });
    const asked = all("src/pay.ts", "src/refund.ts/index.ts", "src/refund.ts");
    expect((await ask(root)).text).toContain(`start standalone-review with ${JSON.stringify(asked)}`);
    await review(root, "round-2", asked);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("names a submodule the branch adds, and one it removes, as what no review can read, and still plans the others", async () => {
    const root = branch();
    git(root, ["checkout", "-q", "main"]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},old`]);
    git(root, [...IDENTITY, "commit", "-qm", "a submodule"]);
    git(root, ["checkout", "-qf", "feature"]);
    git(root, [...IDENTITY, "rebase", "-q", "main"]);
    git(root, ["rm", "-q", "--cached", "old"]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${"b".repeat(40)},new`]);
    git(root, [...IDENTITY, "commit", "-qm", "another submodule"]);
    mkdirSync(join(root, "new"), { recursive: true });
    const owed = await ask(root);
    expect(owed.text).toMatch(/No review can read new \(it is a submodule\), old \([0-9a-f]{40}:old is a commit, not a file\)/);
    expect(inputs(owed.text)).toEqual([all("src/pay.ts", "src/refund.ts")]);
  });

  it("asks for a Fix Review of a swap made after the review", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    rmSync(join(root, "src"), { recursive: true });
    write(root, "src", "one file\n");
    commit(root, "a directory becomes a file");
    expect((await ask(root)).text).toContain(`Run a Fix Review: start standalone-review with ${JSON.stringify(fixReview(first.publication))}`);
    await review(root, "round-2", fixReview(first.publication));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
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

  it("cuts a change too large for one review along its imports, and counts the files whose imports it cannot know", async () => {
    const root = branch();
    write(root, "src/ledger.ts", large(150_000, "l"));
    write(root, "src/notes.md", large(80_000, "n"));
    write(root, "src/settle.ts", `import "./ledger";\n${large(80_000, "s")}`);
    write(root, "src/torn.ts", "const = ;\n");
    write(root, "src/wired.ts", 'import "@/ledger";\n');
    const owed = await ask(root);
    // Path order parts settle.ts from the ledger.ts it imports: notes.md fills the part between them.
    expect(inputs(owed.text)).toEqual([all("src/ledger.ts", "src/settle.ts", "src/torn.ts", "src/wired.ts"), all("src/notes.md", "src/pay.ts", "src/refund.ts")]);
    expect(owed.text).toContain("Of 3 of the 7 files Loom may not know every import: 1 of a kind it reads no imports of, and src/torn.ts (it does not parse: 1:7 ");
    expect(owed.text).toContain('src/wired.ts (Loom cannot tell what it imports as "@/ledger").');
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
