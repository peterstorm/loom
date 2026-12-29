/**
 * The I6 repair's plan (ADR-0158): a shared file holds another Task's work,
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
  changedSinceProofBaseline,
  issuedRestoreRoot,
  NO_I6_REPAIR,
  ownFileRepair,
  restorableFilesOf,
  restorePlan,
  type I6Repair,
  type RestorePlan,
  type RestoreSourceRead,
} from "../../src/core/i6-restore-scope";
import { redThenGreenRemedy } from "../../src/core/implementation-brief";
import type { NonEmpty } from "../../src/core/orchestration-contract";
import type { Task } from "../../src/types";
import { classifiedFiles } from "../fixtures/classified-files";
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

const planOf = (owner: Task, roster: readonly Task[], source: RestoreSourceRead, files = owner.file_list ?? []): RestorePlan =>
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

describe("changedSinceProofBaseline: the predecessor's work in the Task's own files (ADR-0210)", () => {
  const changed = (owner: Task, roster: readonly Task[], found: SnapshotsByPath) => changedSinceProofBaseline(
    { taskId: owner.id, implementationFiles: owner.file_list ?? [], roster, proofBaseline: proofBaselineOf(owner) }, baselineOf(found));

  it("lists changed, created and deleted files in file-list order, and none that holds its baseline bytes", () => {
    const owner = task("T1", ["new.ts", "a.ts", "same.ts", "gone.ts"],
      { "a.ts": bytes("1"), "same.ts": bytes("1"), "gone.ts": bytes("1"), "new.ts": MISSING });
    expect(changed(owner, [owner], { "a.ts": bytes("2"), "same.ts": bytes("1"), "gone.ts": MISSING, "new.ts": bytes("3") }))
      .toEqual(["new.ts", "a.ts", "gone.ts"]);
    expect(changed(owner, [owner], { "a.ts": bytes("1"), "same.ts": bytes("1"), "gone.ts": bytes("1"), "new.ts": MISSING })).toBeNull();
  });

  it("property: reports exactly the files an attempt touched, whatever each was at the start", () => {
    const start = fc.constantFrom(MISSING, bytes("1"), link("1"));
    fc.assert(fc.property(fc.array(fc.record({ start, touched: fc.boolean() }), { minLength: 1, maxLength: 6 }), (files) => {
      const paths = files.map((_, index) => `f${index}.ts`);
      const owner = task("T1", paths, Object.fromEntries(files.map((file, index) => [`f${index}.ts`, file.start])));
      const found = Object.fromEntries(files.map((file, index) => [`f${index}.ts`, file.touched ? bytes("2") : file.start]));
      expect(changed(owner, [owner], found) ?? []).toEqual(paths.filter((_, index) => files[index]?.touched));
    }));
  });

  it("claims nothing it cannot tell: a shared file, a file no baseline records, and one not read", () => {
    const owner = task("T1", ["shared.ts", "unrecorded.ts", "unread.ts"], { "shared.ts": bytes("1"), "unread.ts": bytes("1") });
    expect(changed(owner, [owner, task("T2", ["shared.ts"])], { "shared.ts": bytes("2"), "unrecorded.ts": bytes("2") })).toBeNull();
  });
});

describe("the brief of an attempt that finds a predecessor's work (ADR-0210)", () => {
  const roster = [task("T12", ["a.test.ts", "a.ts", "new.ts"], { "a.ts": bytes("1"), "new.ts": MISSING })];
  const found = (source: RestoreSourceRead, files: NonEmpty<string> = ["a.ts", "new.ts"]): readonly string[] =>
    redThenGreenRemedy(roster[0] as Task, classifiedFiles(["a.test.ts", "a.ts", "new.ts"], { created: ["new.ts"] }),
      { repositoryRoot: ROOT, roster, i6Repair: { kind: "predecessor-work", files, source } });

  it("offers a failing test while work is missing, and otherwise the repair, red, the work written back and green", () => {
    const [blank, lead, missing, complete, restore, red, ...rest] = found(restoreSourceAt(START, { "a.ts": bytes("1"), "new.ts": MISSING }));
    expect(blank).toBe("");
    expect(lead).toBe("**Work an earlier attempt left (ADR-0210).** An earlier attempt of this Task never settled it, and these implementation files no longer hold " +
      "the bytes your Task started from: `a.ts`, `new.ts`. Read them first. Its red never counts for this attempt, so show the order yourself, in one of two ways:");
    expect(missing).toBe("- **Work is still missing.** Add a test that fails against the files as they are and that the missing work makes pass. " +
      "That is your red: leave the files alone until you have it, and do not run the call below.");
    expect(complete).toBe("- **The work is complete, so no honest test fails.** Take the files back to where your Task started and prove the work again:");
    expect(restore).toContain(baselineRestoreCommand(restoreFrom(START, ["a.ts"], ["new.ts"]), ROOT));
    expect(restore).toContain("Read each of these files before you run it: the call discards what they hold now, and Loom keeps no copy. ");
    expect(red).toMatch(/^2\. Run your tests and observe red: /);
    expect(rest).toEqual(["3. Then write the implementation back with your file tools, correcting what is wrong in it, and run your tests green. " +
      "Files put back by a shell copy show no implementation write.",
      "If neither way is open to you, write nothing, stop, and say so in your result: the operator decides what happens next. Never break a test or a file to get a red."]);
  });

  it("still offers the repair when it returns only some of the work, and says which file it leaves alone", () => {
    const text = found(UNREAD_RESTORE_SOURCE).join("\n");
    expect(text).toContain("in one of two ways:");
    expect(text).toContain(baselineRestoreCommand(deleteOnly(["new.ts"]), ROOT));
    expect(text).toContain("`a.ts` (the start commit could not be read (the fixture reads no commit))");
    // A file it leaves alone that holds no such work does not take the way away.
    expect(found(UNREAD_RESTORE_SOURCE, ["new.ts"]).join("\n")).toContain("in one of two ways:");
  });

  it("names no call and no second way when the repair returns none of the work, even if it would return another file", () => {
    expect(found(UNREAD_RESTORE_SOURCE, ["a.ts"])).toEqual([
      "",
      "**Work an earlier attempt left (ADR-0210).** An earlier attempt of this Task never settled it, and these implementation files no longer hold " +
        "the bytes your Task started from: `a.ts`. Read them first. Its red never counts for this attempt, so show the order yourself. " +
        "Add a test that fails against the files as they are and that the missing work makes pass. That is your red: leave the files alone until you have it.",
      "Loom cannot take these files back to where your Task started: `a.ts` (the start commit could not be read (the fixture reads no commit)). " +
        "They may hold work that predates your Task, so never restore, delete or rewrite one wholesale.",
      "If the work is complete, so that no honest test fails, write nothing, stop, and say so in your result: the operator decides what happens next. " +
        "Never break a test or a file to get a red.",
    ]);
    expect(found(restoreSourceAt(START, { "a.ts": bytes("2") }), ["a.ts"])[2]).toContain(`\`a.ts\` (\`${START}\` holds other bytes than your proof baseline records)`);
  });
});

describe("the I6 repair of a retry", () => {
  const afterI6Failure = (source: RestoreSourceRead): I6Repair =>
    ({ kind: "after-i6-failure", failures: ["proof:red-then-green-unproven:implementation-write-missing"], source });

  it("is introduced by the I6 failure, asks for the order afresh, and is absent without a failure or a predecessor's work", () => {
    const owner = task("T1", ["a.test.ts", "a.ts"], { "a.ts": bytes("1") });
    const lines = (i6Repair: I6Repair) => redThenGreenRemedy(owner, classifiedFiles(["a.test.ts", "a.ts"]), { repositoryRoot: ROOT, roster: [owner], i6Repair });
    expect(lines(NO_I6_REPAIR)).toEqual([]);
    const [blank, lead, , , last] = lines(afterI6Failure(restoreSourceAt(START, { "a.ts": bytes("1") })));
    expect([blank, lead, last]).toEqual(["",
      "**I6 repair for this retry.** The previous attempt failed I6 (`proof:red-then-green-unproven:implementation-write-missing`). " +
        "This attempt is judged on its own ledger epoch, so it must show the order afresh:",
      "3. Then implement, and run your tests green."]);
  });

  const remedy = (roster: readonly Task[], files: readonly string[], source: RestoreSourceRead, created: readonly string[] = []): string =>
    redThenGreenRemedy(roster[0] as Task, classifiedFiles(["a.test.ts", ...files], { created }),
      { repositoryRoot: ROOT, roster, i6Repair: afterI6Failure(source) }).join("\n");
  const AT_START = restoreSourceAt(START, { "a.ts": bytes("1"), "package.json": bytes("1"), "new.ts": MISSING, "earlier.ts": MISSING, "drift.ts": bytes("2") });

  it("restores only the unshared files and tells the agent to leave a shared one alone", () => {
    const roster = [task("T12", ["a.test.ts", "a.ts", "package.json"], { "a.ts": bytes("1"), "package.json": bytes("1") }), task("T1", ["package.json"])];
    const text = remedy(roster, ["a.ts", "package.json"], AT_START);
    expect(text).toContain(baselineRestoreCommand(restoreFrom(START, ["a.ts"]), ROOT));
    expect(text).toContain("`package.json` (also T1)");
    expect(text).toContain("never restore, delete or rewrite one wholesale");
    expect(text).toContain("Before your first write to a shared file, add a test that fails against its current bytes");
    expect(text).not.toContain("No start commit was recorded for this Task");
    expect(remedy(roster, ["a.ts"], restoreSourceAt("b".repeat(40), { "a.ts": bytes("1") })))
      .toContain(`\`a.ts\` (the start commit could not be read (the shell read ${"b".repeat(40)}, not the Task's start commit ${START}))`);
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

describe("issuedRestoreRoot: the one restore call an attempt may run (ADR-0221)", () => {
  const owner = task("T12", ["a.ts", "src/it's b.ts", "shared.ts", "a.test.ts"]);
  const distill = { ...task("T90", ["a.ts"]), agent: "distill-agent" } as Task;
  const roster = [owner, task("T13", ["shared.ts", "other.ts"]), distill];
  const restorable = restorableFilesOf(owner, roster);
  const issued = (steps: Parameters<typeof baselineRestoreCommand>[0], root = ROOT): string => baselineRestoreCommand(steps, root);

  it("may name the Task's own files from its start commit: not a co-owner's, and a Distill Task owns none", () => {
    expect(restorable).toEqual({ startSha: START, files: ["a.ts", "src/it's b.ts", "a.test.ts"] });
    expect(restorableFilesOf({ id: "T1" } as Task, [])).toEqual({ startSha: null, files: [] });
  });

  it("reads back the root of every call the brief can print, whatever the paths and the root hold", () => {
    const path = fc.string({ minLength: 1, maxLength: 12 }).filter((text) => !text.includes("\0"));
    const paths = fc.uniqueArray(path, { minLength: 1, maxLength: 4 });
    fc.assert(fc.property(paths, fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), path, (files, isDeleted, root) => {
      const restored = files.filter((_, index) => index === 0 || isDeleted[index] !== true);
      const deleted = files.filter((file) => !restored.includes(file));
      const command = issued(restoreFrom(START, restored, deleted), root);
      expect(issuedRestoreRoot(command, { startSha: START, files })).toBe(root);
      expect(issuedRestoreRoot(` ${command}\n`, { startSha: START, files })).toBe(root);
      expect(issuedRestoreRoot(command, { startSha: START, files: files.slice(1) })).toBeNull();
    }));
  });

  it("is null for another commit, unless none was recorded and a full commit id stands in", () => {
    const other = "b".repeat(40);
    expect(issuedRestoreRoot(issued(restoreFrom(other, ["a.ts"])), restorable)).toBeNull();
    expect(issuedRestoreRoot(issued(restoreFrom(other, ["a.ts"])), { ...restorable, startSha: null })).toBe(ROOT);
    expect(issuedRestoreRoot(issued(restoreFrom("HEAD", ["a.ts"])), { ...restorable, startSha: null })).toBeNull();
  });

  it("is null for a file that is not the Task's own, restored or deleted", () => {
    for (const steps of [restoreFrom(START, ["shared.ts"]), restoreFrom(START, ["a.ts", "other.ts"]), restoreFrom(START, ["a.ts"], ["shared.ts"])]) {
      expect(issuedRestoreRoot(issued(steps), restorable)).toBeNull();
    }
  });

  it("is null for any other text, however close", () => {
    const command = issued(restoreFrom(START, ["a.ts"], ["a.test.ts"]));
    const changed = [
      `${command} && git stash`,
      `git stash; ${command}`,
      `${command}\ngit stash`,
      command.replace("'a.ts'", "'a.ts' $(git stash)"),
      command.replace("'a.ts'", "a.ts"),
      command.replace(`--source '${START}'`, "--source 'HEAD'"),
      command.replace(`'${START}^0'`, "'HEAD^0'"),
      command.replace("git restore", "git restore --staged"),
      command.replace("|| exit 1", "|| git stash"),
      command.slice(1, -1),
      `git restore --source '${START}' -- 'a.ts'`,
      "",
    ];
    for (const text of changed) expect(issuedRestoreRoot(text, restorable), text).toBeNull();
  });
});
