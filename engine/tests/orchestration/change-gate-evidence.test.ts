/** A remediation's lookup of the Change Gate receipt, over a real repository and the real gate (ADR-0163). */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChangeCheckHandler } from "../../src/handlers/helpers/change-check";
import { committedExceptions, remediationGateOver } from "../../src/orchestration/change-gate-evidence";
import { resolveCanonicalGitRepositoryRoot } from "../../src/utils/workspace-digest";
import { artifactBaselineRepository } from "../fixtures/artifact-baseline-repository";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { git, gitResult } from "../fixtures/git-repository";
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
    expect(branch().read()).toBeNull();
  });

  it("reads the newest commit, and a later commit ends its exceptions", () => {
    const repo = branch();
    repo.commit(DECLARED);
    expect(repo.read()).toEqual({ commit: gitResult(repo.root, ["rev-parse", "HEAD"]).stdout.trim(), malformed: [],
      exceptions: [{ step: "mutation", reason: "No caller reaches the guard." }] });
    repo.commit("more");
    expect(repo.read()).toMatchObject({ exceptions: [], malformed: [] });
  });

  it("says nothing for uncommitted bytes", () => {
    const repo = branch();
    repo.commit(DECLARED);
    writeFileSync(join(repo.root, "new.txt"), "uncommitted\n");
    expect(repo.read()).toBeNull();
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
