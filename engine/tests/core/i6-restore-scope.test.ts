/**
 * The I6 repair's plan (ADR-0157): a shared file holds another Task's work,
 * so it is never touched; a file of the Task's own is deleted only when its
 * proof baseline records it absent, restored from the start commit only when
 * that commit holds exactly its proof-baseline bytes, and otherwise left
 * alone for a red by a new test. The incident this pins: an earlier Wave's
 * uncommitted file, present in the proof baseline but absent from the start
 * commit, was deleted by the repair.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ArtifactSnapshot } from "../../src/core/artifact-baseline";
import { proofBaselineOf, type BaselineRead } from "../../src/core/attempt-bytes";
import {
  baselineRestoreCommand,
  ownFileRepair,
  RESTORE_SOURCE_NOT_NEEDED,
  restorePlan,
  type RestorePlan,
  type RestoreSource,
} from "../../src/core/i6-restore-scope";
import { redThenGreenRemedy } from "../../src/core/implementation-brief";
import type { Task } from "../../src/types";
import {
  baselineEntries,
  baselineOf,
  deleteOnly,
  restoreFrom,
  restoreSourceAt,
  UNREAD_RESTORE_SOURCE,
  type SnapshotsByPath,
} from "../fixtures/restore-source";

const ROOT = "/repo";
const START = "a".repeat(40);
const MISSING: ArtifactSnapshot = { kind: "missing" };
const bytes = (digit: string): ArtifactSnapshot => ({ kind: "sha256", digest: digit.repeat(64) });
const link = (digit: string): ArtifactSnapshot => ({ kind: "symlink", digest: digit.repeat(64) });

/** A Task whose proof baseline records `baseline` (path → snapshot), started at `START`. */
const task = (id: string, file_list: readonly string[], baseline: SnapshotsByPath = {}): Task =>
  ({ id, file_list, start_sha: START, artifact_baseline: baselineEntries(baseline) }) as unknown as Task;

const recorded = (baseline: SnapshotsByPath): BaselineRead => ({ kind: "recorded", baseline: baselineOf(baseline) });

const planOf = (owner: Task, roster: readonly Task[], source: RestoreSource, files = owner.file_list ?? []): RestorePlan =>
  restorePlan({ taskId: owner.id, startSha: owner.start_sha, implementationFiles: files, roster, proofBaseline: proofBaselineOf(owner), source });

describe("ownFileRepair: one file only this Task lists", () => {
  const source = restoreSourceAt(START, { "a.ts": bytes("1"), "b.ts": bytes("2"), "gone.ts": MISSING, "l.ts": link("1") });

  it("deletes a file absent at the proof baseline and at the start commit", () => {
    expect(ownFileRepair(recorded({ "gone.ts": MISSING }), source, "gone.ts")).toEqual({ kind: "delete" });
  });

  it("restores a file present at the proof baseline whose bytes the start commit holds", () => {
    expect(ownFileRepair(recorded({ "a.ts": bytes("1") }), source, "a.ts")).toEqual({ kind: "restore" });
    expect(ownFileRepair(recorded({ "l.ts": link("1") }), source, "l.ts")).toEqual({ kind: "restore" });
  });

  it("leaves alone a file present at the proof baseline that the start commit lacks (the T53 incident)", () => {
    expect(ownFileRepair(recorded({ "gone.ts": bytes("1") }), source, "gone.ts")).toEqual({ kind: "keep", reason: { kind: "absent-at-source" } });
  });

  it("leaves alone a file present at the proof baseline whose start-commit bytes differ", () => {
    expect(ownFileRepair(recorded({ "b.ts": bytes("1") }), source, "b.ts")).toEqual({ kind: "keep", reason: { kind: "differs-at-source" } });
    // A link and a file with the same digest are different things (ADR-0141).
    expect(ownFileRepair(recorded({ "a.ts": link("1") }), source, "a.ts")).toEqual({ kind: "keep", reason: { kind: "differs-at-source" } });
  });

  it("deletes a file the proof baseline records absent whatever the start commit holds: that is its baseline", () => {
    expect(ownFileRepair(recorded({ "a.ts": MISSING }), source, "a.ts")).toEqual({ kind: "delete" });
    expect(ownFileRepair(recorded({ "a.ts": MISSING }), UNREAD_RESTORE_SOURCE, "a.ts")).toEqual({ kind: "delete" });
  });

  it("leaves alone a file it cannot place: no proof entry, an unreadable proof baseline, or an unread commit", () => {
    expect(ownFileRepair(recorded({}), source, "a.ts")).toEqual({ kind: "keep", reason: { kind: "proof-unrecorded" } });
    expect(ownFileRepair({ kind: "absent" }, source, "a.ts")).toEqual({ kind: "keep", reason: { kind: "proof-unrecorded" } });
    expect(ownFileRepair({ kind: "malformed", reason: "bad" }, source, "a.ts")).toEqual({ kind: "keep", reason: { kind: "proof-malformed", reason: "bad" } });
    expect(ownFileRepair(recorded({ "a.ts": bytes("1") }), UNREAD_RESTORE_SOURCE, "a.ts"))
      .toEqual({ kind: "keep", reason: { kind: "source-unread", reason: "the fixture reads no commit" } });
  });

  it("leaves alone a file the commit's snapshot has no entry for, saying so apart from an unread commit", () => {
    expect(ownFileRepair(recorded({ "z.ts": bytes("1") }), source, "z.ts"))
      .toEqual({ kind: "keep", reason: { kind: "source-unrecorded", revision: START } });
  });

  it("matches a file-list spelling to the baseline's canonical path", () => {
    expect(ownFileRepair(recorded({ "a.ts": bytes("1") }), source, "./a.ts")).toEqual({ kind: "restore" });
  });
});

describe("restorePlan", () => {
  it("keeps a co-owned file shared, names its co-owners, and decides the rest by the proof baseline", () => {
    const owner = task("T12", ["a.ts", "b.ts", "c.ts", "new.ts", "earlier.ts"],
      { "a.ts": bytes("1"), "b.ts": bytes("1"), "c.ts": bytes("1"), "new.ts": MISSING, "earlier.ts": bytes("3") });
    const roster = [owner, task("T1", ["b.ts"]), task("T6", ["b.ts", "c.ts"]), task("T1", ["c.ts"])];
    const source = restoreSourceAt(START, { "a.ts": bytes("1"), "b.ts": bytes("1"), "c.ts": bytes("1"), "new.ts": MISSING, "earlier.ts": MISSING });
    expect(planOf(owner, roster, source)).toEqual({
      fromCommit: { revision: START, files: ["a.ts"] },
      deleted: ["new.ts"],
      kept: [{ path: "earlier.ts", reason: { kind: "absent-at-source" } }],
      shared: [{ path: "b.ts", coOwners: ["T1", "T6"] }, { path: "c.ts", coOwners: ["T6", "T1"] }],
    });
  });

  it("restores from no commit but the Task's recorded start: another revision is no source for it", () => {
    const owner = task("T1", ["a.ts"], { "a.ts": bytes("1") });
    expect(planOf(owner, [owner], restoreSourceAt("b".repeat(40), { "a.ts": bytes("1") }))).toMatchObject({
      fromCommit: null,
      kept: [{ path: "a.ts", reason: { kind: "source-unread", reason: `the shell read ${"b".repeat(40)}, not the Task's start commit ${START}` } }],
    });
  });

  it("reads no commit for a brief that owes no repair, so it restores nothing from one", () => {
    const owner = task("T1", ["a.ts", "new.ts"], { "a.ts": bytes("1"), "new.ts": MISSING });
    expect(planOf(owner, [owner], RESTORE_SOURCE_NOT_NEEDED)).toEqual({
      fromCommit: null,
      deleted: ["new.ts"],
      kept: [{ path: "a.ts", reason: { kind: "source-unread", reason: "the brief was rendered as owing no I6 repair, so no commit was read" } }],
      shared: [],
    });
  });

  it("is built only by restorePlan: a hand-built plan is not one", () => {
    // @ts-expect-error -- the brand is minted only by restorePlan, which partitions the Task's files once.
    const handBuilt: RestorePlan = { fromCommit: null, deleted: ["a.ts"], kept: [{ path: "a.ts", reason: { kind: "proof-unrecorded" } }], shared: [] };
    expect(handBuilt.deleted).toEqual(["a.ts"]);
  });

  it("takes the read revision as the stand-in for a Task with no start commit", () => {
    const owner = { ...task("T1", ["a.ts"], { "a.ts": bytes("1") }), start_sha: undefined } as Task;
    expect(planOf(owner, [owner], restoreSourceAt("c".repeat(40), { "a.ts": bytes("1") })).fromCommit)
      .toEqual({ revision: "c".repeat(40), files: ["a.ts"] });
  });

  // --- Properties over any file set, proof baseline, start commit and roster ---

  const PATHS: readonly string[] = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  const path = fc.constantFrom<string>(...PATHS);
  const snapshot = fc.constantFrom<ArtifactSnapshot>(MISSING, bytes("1"), bytes("2"), link("1"));
  /** A path's entry: recorded with a snapshot, or not recorded at all. */
  const entries = fc.dictionary(path, snapshot);
  const scenario = fc.record({
    files: fc.uniqueArray(path, { maxLength: PATHS.length }),
    baseline: entries,
    atStart: fc.option(entries, { nil: undefined }),
    others: fc.array(fc.tuple(fc.constantFrom("T1", "T2"), fc.uniqueArray(path, { maxLength: 3 })), { maxLength: 3 }),
  });
  type Scenario = typeof scenario extends fc.Arbitrary<infer S> ? S : never;
  const planned = ({ files, baseline, atStart, others }: Scenario) => {
    const owner = task("T9", files, baseline);
    const roster = [owner, ...others.map(([id, list]) => task(id, list))];
    const source = atStart === undefined ? UNREAD_RESTORE_SOURCE : restoreSourceAt(START, atStart);
    return { plan: planOf(owner, roster, source), owner, others, atStart };
  };

  it("partitions every implementation file exactly once, and never touches a co-owned file", () => {
    fc.assert(fc.property(scenario, (input) => {
      const { plan, others } = planned(input);
      const listed = [...(plan.fromCommit?.files ?? []), ...plan.deleted, ...plan.kept.map(({ path }) => path), ...plan.shared.map(({ path }) => path)];
      expect([...listed].sort()).toEqual([...input.files].sort());
      for (const path of [...(plan.fromCommit?.files ?? []), ...plan.deleted, ...plan.kept.map(({ path: p }) => p)]) {
        expect(others.some(([, list]) => list.includes(path))).toBe(false);
      }
      for (const { path, coOwners } of plan.shared) {
        expect(coOwners).not.toContain("T9");
        for (const id of coOwners) expect(others.some(([other, list]) => other === id && list.includes(path))).toBe(true);
      }
    }));
  });

  it("returns every file it touches to exactly its proof-baseline snapshot, and never deletes one recorded present", () => {
    fc.assert(fc.property(scenario, (input) => {
      const { plan, atStart } = planned(input);
      // Model the call: a restored file takes the commit's snapshot, a deleted one is missing.
      for (const path of plan.fromCommit?.files ?? []) expect(atStart?.[path]).toEqual(input.baseline[path]);
      for (const path of plan.deleted) expect(input.baseline[path]).toEqual(MISSING);
      if (plan.fromCommit !== null) expect(plan.fromCommit.revision).toBe(START);
    }));
  });

  it("leaves no file alone that a restore or a delete would return to its proof baseline", () => {
    fc.assert(fc.property(scenario, (input) => {
      const { plan, atStart } = planned(input);
      for (const { path } of plan.kept) {
        const proof = input.baseline[path];
        if (proof === undefined) continue;
        expect(proof.kind).not.toBe("missing");
        expect(JSON.stringify(atStart?.[path])).not.toBe(JSON.stringify(proof));
      }
    }));
  });
});

describe("the I6 repair of a retry", () => {
  const classification = (implementationFiles: readonly string[], created: readonly string[] = []) =>
    ({ testFiles: ["a.test.ts"], deletedTestFiles: [], testSupportFiles: [], implementationFiles, createdImplementationFiles: created });
  const remedy = (roster: readonly Task[], files: readonly string[], source: RestoreSource, created: readonly string[] = []): string =>
    redThenGreenRemedy(roster[0] as Task, classification(files, created), ["proof:red-then-green-unproven:implementation-write-missing"],
      { repositoryRoot: ROOT, roster, restoreSource: source }).join("\n");
  const AT_START = restoreSourceAt(START, { "a.ts": bytes("1"), "package.json": bytes("1"), "new.ts": MISSING, "earlier.ts": MISSING, "drift.ts": bytes("2") });

  it("restores only the unshared files and tells the agent to leave a shared one alone", () => {
    const roster = [task("T12", ["a.test.ts", "a.ts", "package.json"], { "a.ts": bytes("1"), "package.json": bytes("1") }), task("T1", ["package.json"])];
    const text = remedy(roster, ["a.ts", "package.json"], AT_START);
    expect(text).toContain(baselineRestoreCommand(restoreFrom(START, ["a.ts"]), ROOT));
    expect(text).toContain("`package.json` (also T1)");
    expect(text).toContain("never restore, delete or rewrite one wholesale");
    expect(text).toContain("Before your first write to a shared file, add a test that fails against its current bytes");
  });

  it("carries no restore command when every implementation file is shared", () => {
    const roster = [task("T12", ["a.test.ts", "a.ts"], { "a.ts": bytes("1") }), task("T1", ["a.ts"]), task("T7", ["a.ts"])];
    const text = remedy(roster, ["a.ts"], AT_START);
    expect(text).not.toContain("git restore");
    expect(text).toContain("1. Every implementation file you declare is also another Task's, so there is nothing to restore; skip to step 2.");
    expect(text).toContain("`a.ts` (also T1, T7)");
  });

  it("does not count the Wave's Distill Task as a co-owner: its pass runs after the retry settles", () => {
    const distill = { ...task("T13", ["a.ts"]), agent: "distill-agent" } as Task;
    const text = remedy([task("T12", ["a.test.ts", "a.ts"], { "a.ts": bytes("1") }), distill], ["a.ts"], AT_START);
    expect(text).toContain(baselineRestoreCommand(restoreFrom(START, ["a.ts"]), ROOT));
    expect(text).not.toContain("Shared implementation files");
  });

  it("restores a file whose start-commit bytes are its proof baseline and deletes one the Task created", () => {
    const roster = [task("T12", ["a.test.ts", "a.ts", "new.ts"], { "a.ts": bytes("1"), "new.ts": MISSING })];
    const text = remedy(roster, ["a.ts", "new.ts"], AT_START, ["new.ts"]);
    expect(text).toContain(baselineRestoreCommand(restoreFrom(START, ["a.ts"], ["new.ts"]), ROOT));
    expect(text).toContain(`then restores \`a.ts\` from \`${START}\`, which holds exactly the bytes your proof baseline records for it, ` +
      "and deletes `new.ts`, which your proof baseline records as absent (your Task creates it).");
    expect(text).toContain("Touch only these files: they are yours, and no sibling's work lives in them.");
    expect(text).not.toContain("leaves alone");
  });

  it("deletes a created file without naming a commit when nothing is restored", () => {
    const roster = [task("T12", ["a.test.ts", "new.ts"], { "new.ts": MISSING })];
    const text = remedy(roster, ["new.ts"], UNREAD_RESTORE_SOURCE, ["new.ts"]);
    expect(text).toContain(baselineRestoreCommand(deleteOnly(["new.ts"]), ROOT));
    expect(text).toContain("It runs from the repository root and deletes `new.ts`, which your proof baseline records as absent");
  });

  it("never deletes or rewrites an earlier Wave's uncommitted file: absent from the start commit, or holding other bytes", () => {
    const roster = [task("T53", ["a.test.ts", "a.ts", "earlier.ts", "drift.ts"], { "a.ts": bytes("1"), "earlier.ts": bytes("3"), "drift.ts": bytes("3") })];
    const text = remedy(roster, ["a.ts", "earlier.ts", "drift.ts"], AT_START);
    const command = baselineRestoreCommand(restoreFrom(START, ["a.ts"]), ROOT);
    expect(text).toContain(command);
    expect(command).not.toContain("earlier.ts");
    expect(command).not.toContain("drift.ts");
    expect(text).toContain(
      "   Implementation files the restore leaves alone: " +
        `\`earlier.ts\` (your proof baseline records it, but \`${START}\` does not hold it), ` +
        `\`drift.ts\` (\`${START}\` holds other bytes than your proof baseline records). ` +
        "The restore cannot return them to bytes your proof baseline records, and they may hold work that predates your Task, so never " +
        "restore, delete or rewrite one wholesale. Before your first write to one, add a test that fails against its current bytes " +
        "and that your change to it makes pass.",
    );
  });

  it("skips step 1 when every own file is left alone, saying so", () => {
    const roster = [task("T53", ["a.test.ts", "earlier.ts"], { "earlier.ts": bytes("3") })];
    const text = remedy(roster, ["earlier.ts"], AT_START);
    expect(text).not.toContain("git restore");
    expect(text).not.toContain("rm -f");
    expect(text).toContain("1. None of your implementation files can be returned to your proof baseline by a restore or a delete, so there is nothing to run; skip to step 2.");
    expect(text).toContain("`earlier.ts` (your proof baseline records it");
  });

  it("leaves alone a file with no proof baseline", () => {
    const text = remedy([task("T12", ["a.test.ts", "a.ts"])], ["a.ts"], AT_START);
    expect(text).not.toContain("git restore");
    expect(text).toContain("`a.ts` (no proof baseline records it)");
  });

  it("names a file the commit's snapshot has no entry for apart from one whose commit could not be read", () => {
    const roster = [task("T12", ["a.test.ts", "z.ts", "y.ts"], { "z.ts": bytes("1"), "y.ts": bytes("1") })];
    expect(remedy(roster, ["z.ts"], AT_START)).toContain(`\`z.ts\` (the snapshot read from \`${START}\` has no entry for it)`);
    expect(remedy(roster, ["y.ts"], UNREAD_RESTORE_SOURCE)).toContain("`y.ts` (the start commit could not be read (the fixture reads no commit))");
  });
});
