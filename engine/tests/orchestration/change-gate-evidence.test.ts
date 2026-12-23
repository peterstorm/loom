/** A remediation's lookup of the Change Gate receipt, over a real repository and the real gate (ADR-0163). */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChangeCheckHandler } from "../../src/handlers/helpers/change-check";
import { committedExceptions, remediationGateOver } from "../../src/orchestration/change-gate-evidence";
import { resolveCanonicalGitRepositoryRoot } from "../../src/utils/workspace-digest";
import { artifactBaselineRepository } from "../fixtures/artifact-baseline-repository";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { git, gitResult, PINNED_COMMIT_DATES } from "../fixtures/git-repository";
import { refusal, value } from "../fixtures/parse-result";

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function changed() {
  const { root } = artifactBaselineRepository();
  const receipts = join(canonicalTempDir("loom-remediation-gate-"), "receipts");
  temporary.push(root, join(receipts, ".."));
  const canonical = value(resolveCanonicalGitRepositoryRoot(root));
  const gate = (args: readonly string[] = []) =>
    createChangeCheckHandler({ cwd: () => root, receiptDirectory: () => receipts, write: () => {} })("", ["--base", "HEAD", ...args]);
  const lookup = (mode: "change" | "fix" = "change") => remediationGateOver(receipts)(canonical, mode, []);
  writeFileSync(join(root, "unchanged.txt"), "edited\n");
  return { root, receipts, gate, lookup };
}

describe("committedExceptions", () => {
  const DECLARED = "guard\n\nChange-Gate-Exception: mutation: No caller reaches the guard.";
  function branch() {
    const { root } = artifactBaselineRepository();
    temporary.push(root);
    const base = gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();
    const commit = (message: string) => git(root, ["commit", "--quiet", "--allow-empty", "-m", message]);
    return { root, commit, read: () => committedExceptions(value(resolveCanonicalGitRepositoryRoot(root)), base) };
  }

  it("has nobody to ask when the change has no commit of its own", () => {
    expect(branch().read()).toEqual({ kind: "none" });
  });

  it("answers as data when Git cannot be asked", () => {
    const { root } = branch();
    expect(committedExceptions(value(resolveCanonicalGitRepositoryRoot(root)), "no-such-commit")).toEqual({ kind: "unreadable", reason: expect.stringContaining("no-such-commit") });
  });

  it("reads the newest commit, and a later commit ends its exceptions", () => {
    const repo = branch();
    repo.commit(DECLARED);
    expect(repo.read()).toEqual({ kind: "declared", commit: gitResult(repo.root, ["rev-parse", "HEAD"]).stdout.trim(), malformed: [],
      exceptions: [{ step: "mutation", reason: "No caller reaches the guard." }] });
    repo.commit("more");
    expect(repo.read()).toEqual({ kind: "none" });
  });

  it("suspends them over uncommitted bytes, naming the files", () => {
    const repo = branch();
    repo.commit(DECLARED);
    writeFileSync(join(repo.root, "new.txt"), "uncommitted\n");
    expect(repo.read()).toMatchObject({ kind: "suspended", reason: "the working tree holds uncommitted edits (new.txt)" });
    writeFileSync(join(repo.root, "new.txt"), "", { mode: 0o000 });
    rmSync(join(repo.root, "new.txt"));
    writeFileSync(join(repo.root, "locked.txt"), "", { mode: 0o000 });
    expect(repo.read()).toMatchObject({ kind: "suspended", reason: expect.stringMatching(/^the working tree could not be read \(.*locked\.txt/) });
  });

  it("names a declaration that is no trailer, or has no value", () => {
    const repo = branch();
    repo.commit(`${DECLARED}\n\nA last paragraph of other text.`);
    expect(repo.read()).toMatchObject({ kind: "declared", exceptions: [], malformed: ["Change-Gate-Exception: mutation: No caller reaches the guard."] });
    repo.commit("guard\n\nChange-Gate-Exception:\nSigned-off-by: Loom Tests <loom-tests@example.invalid>");
    expect(repo.read()).toMatchObject({ kind: "declared", exceptions: [], malformed: [""] });
  });

  /** `topic` holds the declaring commit, and `side` one commit from the same base that writes `file`. */
  function withSide(file: string) {
    const repo = branch();
    git(repo.root, ["switch", "--quiet", "-c", "side"]);
    writeFileSync(join(repo.root, file), "from side\n");
    git(repo.root, ["add", "-A"]);
    // Older than the declaring commit, so only its place in the history tells that it came in later.
    git(repo.root, ["commit", "--quiet", "-m", "side"], PINNED_COMMIT_DATES);
    git(repo.root, ["switch", "--quiet", "-c", "topic", "HEAD~1"]);
    writeFileSync(join(repo.root, "unchanged.txt"), "from topic\n");
    git(repo.root, ["commit", "--quiet", "-am", DECLARED]);
    const canonical = value(resolveCanonicalGitRepositoryRoot(repo.root));
    const side = gitResult(repo.root, ["rev-parse", "side"]).stdout.trim();
    return { root: repo.root, side, overBase: () => committedExceptions(canonical, side), overStart: repo.read };
  }

  it("stands over a merge of the base that Git made alone, and not over one that holds an edit", () => {
    const repo = withSide("other.txt");
    git(repo.root, ["merge", "--quiet", "--no-edit", "side"]);
    expect(repo.overBase()).toMatchObject({ kind: "declared", exceptions: [{ step: "mutation" }] });
    writeFileSync(join(repo.root, "other.txt"), "slipped in\n");
    git(repo.root, ["commit", "--quiet", "-a", "--amend", "--no-edit"]);
    expect(repo.overBase()).toMatchObject({ kind: "suspended", reason: expect.stringMatching(/^merge [0-9a-f]{12} holds edits of its own$/) });
  });

  it("does not stand over an older commit merged in beside it", () => {
    const repo = withSide("other.txt");
    git(repo.root, ["merge", "--quiet", "--no-edit", "side"]);
    expect(repo.overStart()).toMatchObject({ kind: "suspended", reason: `commit ${repo.side.slice(0, 12)} is in the change and not beneath it` });
  });

  it("does not stand over a merge of more than two parents, which Git cannot be asked to make again", () => {
    const repo = withSide("other.txt");
    git(repo.root, ["switch", "--quiet", "-c", "third", "side"]);
    git(repo.root, ["commit", "--quiet", "--allow-empty", "-m", "third"], PINNED_COMMIT_DATES);
    git(repo.root, ["switch", "--quiet", "-c", "fourth", "side"]);
    git(repo.root, ["commit", "--quiet", "--allow-empty", "-m", "fourth"], PINNED_COMMIT_DATES);
    git(repo.root, ["switch", "--quiet", "topic"]);
    git(repo.root, ["merge", "--quiet", "--no-edit", "third", "fourth"]);
    expect(gitResult(repo.root, ["show", "--no-patch", "--format=%P"]).stdout.trim().split(" ")).toHaveLength(3);
    expect(repo.overBase()).toMatchObject({ kind: "suspended", reason: expect.stringContaining("holds edits of its own") });
  });

  it("does not stand over a conflict someone resolved", () => {
    const repo = withSide("unchanged.txt");
    expect(() => git(repo.root, ["merge", "--quiet", "side"])).toThrow();
    writeFileSync(join(repo.root, "unchanged.txt"), "resolved\n");
    git(repo.root, ["commit", "--quiet", "-a", "--no-edit"]);
    expect(repo.overBase()).toMatchObject({ kind: "suspended", reason: expect.stringContaining("holds edits of its own") });
  });
});

describe("remediationGateOver", () => {
  it("accepts exactly the bytes the gate judged", async () => {
    const repo = changed();
    expect(refusal(repo.lookup())).toContain("no Change Gate receipt");
    expect(await repo.gate()).toEqual({ kind: "passthrough" });
    expect(value(repo.lookup())).toMatchObject({ kind: "receipt", mode: "change", exceptions: [] });
    expect(refusal(repo.lookup("fix"))).toContain("--fix");

    writeFileSync(join(repo.root, "new.txt"), "added after the gate ran\n");
    expect(refusal(repo.lookup())).toContain("no Change Gate receipt");
    rmSync(join(repo.root, "new.txt"));
    expect(repo.lookup().ok).toBe(true);
  });

  it("still matches once the judged change is staged, and stops matching once HEAD moves", async () => {
    const repo = changed();
    await repo.gate();
    git(repo.root, ["add", "-A"]);
    expect(repo.lookup().ok).toBe(true);
    git(repo.root, ["commit", "--quiet", "--allow-empty", "-m", "elsewhere", "--only"]);
    expect(repo.lookup().ok).toBe(false);
  });

  it("asks for nothing when nothing differs from HEAD", () => {
    const repo = changed();
    git(repo.root, ["checkout", "--quiet", "--", "."]);
    expect(repo.lookup()).toEqual({ ok: true, value: { kind: "unchanged" } });
    expect(refusal(repo.lookup("fix"))).toContain("nothing differs from HEAD");
  });

  it("refuses when a receipt for these bytes cannot be read", async () => {
    const repo = changed();
    await repo.gate();
    const [name] = readdirSync(repo.receipts);
    if (name === undefined) throw new Error("the gate left a receipt");
    writeFileSync(join(repo.receipts, name), "{");
    expect(refusal(repo.lookup())).toContain("is not JSON");
    writeFileSync(join(repo.receipts, name), "{}");
    expect(refusal(repo.lookup())).toContain("malformed");
    rmSync(join(repo.receipts, name));
    mkdirSync(join(repo.receipts, name));
    expect(refusal(repo.lookup())).toContain("cannot be read: no file is there");
  });

  it("refuses a change it cannot observe whole, naming the path", async () => {
    const repo = changed();
    await repo.gate();
    writeFileSync(join(repo.root, "locked.txt"), "", { mode: 0o000 });
    expect(refusal(repo.lookup())).toContain("locked.txt");
  });
});
