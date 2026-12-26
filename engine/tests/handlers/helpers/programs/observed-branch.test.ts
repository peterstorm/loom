/** A checked-out branch as Git holds it (loom#425): what it changes, and where a recorded review sits on it. */
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBranchReview, parseRecorded, type Recorded, type BranchReviewRecord } from "../../../../src/core/branch-review";
import { sha256Hex } from "../../../../src/core/digest";
import { observeBranch } from "../../../../src/handlers/helpers/programs/observed-branch";
import { parseCanonicalRepositoryRoot } from "../../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, git, headOf, write } from "../../../fixtures/git-repository";
import { narrowed, refusal, value } from "../../../fixtures/parse-result";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] as const;
const commitAll = (root: string, message: string): string => {
  git(root, ["add", "-A"]);
  git(root, [...IDENTITY, "commit", "-qm", message]);
  return headOf(root);
};

/** `main` holds `kept.ts` and `pay.ts`; the branch `feature` changes `pay.ts`. */
function feature() {
  const root = canonicalTempDir("loom-observed-branch-");
  roots.push(root);
  const base = headOf(committedRepository(root, { "kept.ts": "kept 1", "pay.ts": "pay 1", ".gitignore": "ignored\n" }));
  git(root, ["branch", "-M", "main"]);
  git(root, ["checkout", "-qb", "feature"]);
  write(root, "pay.ts", "pay 2");
  return { root, base, head: commitAll(root, "feature") };
}

const observed = (root: string) => observeBranch(value(parseCanonicalRepositoryRoot(root)));

/** A record of a review that read `reviewed`, each path with the text it held, at `headRevision`. */
function recorded(headRevision: string, reviewed: Readonly<Record<string, string>>, locator = "/no/such/run"): Recorded<BranchReviewRecord> {
  const record = {
    schemaVersion: 1, kind: "branch-review", publication: { locator, runId: "round-1", resultDigest: sha256Hex("result") },
    reviewKind: "all", headRevision, survivingCriticals: [], answers: [],
    reviewed: Object.entries(reviewed).map(([path, text]) => ({ path, sha256: sha256Hex(text) })),
  };
  return narrowed("a branch review", value(parseRecorded({ sequence: 1, record })), isBranchReview);
}

/** The paths of `reviewed` whose reviewed version the branch no longer holds. */
const undone = (root: string, head: string, reviewed: Readonly<Record<string, string>>) =>
  [...value(observed(root)).place(recorded(head, reviewed))?.undone ?? ["not placed"]];

describe("observeBranch", { timeout: 60_000 }, () => {
  it("names what the branch changes, by its present bytes", () => {
    const { root, head } = feature();
    write(root, "pay.ts", "pay 3");
    const branch = value(observed(root));
    expect(branch.head).toBe(head);
    expect(branch.changed).toEqual([{ path: "pay.ts", sha256: sha256Hex("pay 3") }]);
  });

  it("refuses without a main branch to compare with", () => {
    const { root } = feature();
    git(root, ["branch", "-D", "main"]);
    expect(refusal(observed(root))).toContain("HEAD has no merge base with any of origin/main, origin/master, main, master");
  });

  it("refuses when a changed path cannot be observed", () => {
    const { root } = feature();
    write(root, "deep/file.ts", "deep 1");
    commitAll(root, "a file in a directory");
    rmSync(join(root, "deep"), { recursive: true });
    symlinkSync("deep", join(root, "deep"));
    expect(refusal(observed(root))).toContain("deep/file.ts cannot be observed: ");
  });

  it("places a review of the branch point or of a commit of the branch, and no other", () => {
    const { root, base, head } = feature();
    const branch = value(observed(root));
    const atHead = branch.place(recorded(head, { "pay.ts": "pay 2" }, root));
    expect(atHead).toMatchObject({ sequence: 1, runExists: true, placement: { kind: "on-branch" } });
    expect([...atHead?.changedAfter ?? ["not placed"]]).toEqual([]);
    const atBase = branch.place(recorded(base, { "pay.ts": "pay 1" }));
    expect(atBase).toMatchObject({ runExists: false, placement: { kind: "branch-point" } });
    expect([...atBase?.changedAfter ?? []]).toEqual(["pay.ts"]);
    expect(branch.place(recorded("a".repeat(40), { "pay.ts": "pay 2" }))).toBeNull();
  });

  it("asks Git about one reviewed head once", () => {
    const { root, head } = feature();
    const branch = value(observed(root));
    const first = branch.place(recorded(head, { "pay.ts": "pay 2" }));
    expect(first).not.toBeNull();
    expect(branch.place(recorded(head, { "kept.ts": "kept 1" }))?.changedAfter).toBe(first?.changedAfter);
  });

  it("calls a reviewed version undone when the branch neither holds it nor changes the file, unless it was main's own", () => {
    const { root, head } = feature();
    expect(undone(root, head, { "kept.ts": "kept 9", "pay.ts": "pay 9" })).toEqual(["kept.ts"]);
    expect(undone(root, head, { "kept.ts": "kept 1" })).toEqual([]);
  });

  it("does not call a version undone that main has since replaced, or has since brought in", () => {
    const { root, head } = feature();
    git(root, ["checkout", "-q", "main"]);
    write(root, "kept.ts", "kept 2");
    commitAll(root, "main moves on");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    expect(undone(root, head, { "kept.ts": "kept 1" })).toEqual([]);
    expect(undone(root, head, { "kept.ts": "kept 2" })).toEqual([]);
    expect(undone(root, head, { "kept.ts": "kept 3" })).toEqual(["kept.ts"]);
  });

  it("calls a reviewed file undone when its path holds a directory or cannot be observed", () => {
    const { root, head } = feature();
    mkdirSync(join(root, "ignored"));
    expect(undone(root, head, { ignored: "a file once" })).toEqual(["ignored"]);
    rmSync(join(root, "ignored"), { recursive: true });
    symlinkSync("ignored", join(root, "ignored"));
    expect(undone(root, head, { "ignored/file.ts": "a file once" })).toEqual(["ignored/file.ts"]);
  });
});
