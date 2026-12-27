import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isProjectPath, MAX_REPORTED_CHANGES, settleTree, treeChanges, type BatchTree, type TreeFile } from "../../src/core/batch-tree";
import { batchRequests, treeFile } from "../fixtures/batch-trees";

const out = (files: readonly TreeFile[] = [treeFile("a.ts")]): BatchTree => ({ kind: "batch-tree", root: "/repo", requests: batchRequests("r1", "r2"), files });
const now = (...files: readonly TreeFile[]) => ({ ok: true, value: { root: "/repo", files } }) as const;
const LEFT = treeFile("page.json", "");

const trees = fc.dictionary(fc.constantFrom("a.ts", "b/c.ts", "b/d.ts", "e"), fc.constantFrom("one", "two"), { noNullPrototype: true })
  .map((entries) => Object.entries(entries).map(([path, text]) => treeFile(path, text)));

describe("what changed between two trees", () => {
  it("names a file that was added, changed or removed, in path order, and none that stayed", () => {
    expect(treeChanges([treeFile("kept.ts"), treeFile("gone.ts"), treeFile("b.ts")], [LEFT, treeFile("b.ts", "other"), treeFile("kept.ts")])).toEqual([
      { path: "b.ts", change: "changed" }, { path: "gone.ts", change: "removed" }, { path: "page.json", change: "added" },
    ]);
  });

  it("finds nothing in a tree compared with itself, whatever the order of its files", () => {
    fc.assert(fc.property(trees, (tree) => { expect(treeChanges(tree, [...tree].reverse())).toEqual([]); }));
  });

  it("names the same paths both ways, with added and removed swapped", () => {
    const swapped = { added: "removed", removed: "added", changed: "changed" } as const;
    fc.assert(fc.property(trees, trees, (before, after) => {
      expect(treeChanges(after, before)).toEqual(treeChanges(before, after).map(({ path, change }) => ({ path, change: swapped[change] })));
    }));
  });

  it("is asked of the project's own paths, not of what the engine writes or an agent's own worktree", () => {
    const engine = [".claude/reviews/wave-gate-runs/r/authority.json", ".claude/state/subagents/x", ".loom/completion-reports/r.xml", ".claude/worktrees/agent-1", ".claude/worktrees/agent-1/a.ts", ".pi/state/y"];
    expect(engine.filter(isProjectPath)).toEqual([]);
    expect([".claude/settings.json", "src/a.ts"].filter(isProjectPath)).toHaveLength(2);
  });
});

describe("what a printed action says of the tree", () => {
  it("is nothing when nothing changed, and names the batch that was out otherwise, whatever the action", () => {
    for (const step of [{ kind: "waits" }, { kind: "finishes" }, { kind: "sends", requests: batchRequests("r3") }] as const) {
      expect(settleTree(out(), step, now(treeFile("a.ts"))).report).toBeNull();
      expect(settleTree(out(), step, now(treeFile("a.ts"), LEFT)).report).toEqual({
        kind: "changed", whileOut: batchRequests("r1", "r2"), changes: [{ path: "page.json", change: "added" }], notListed: 0,
        advice: expect.stringContaining("undo what nobody meant to change before you resume"),
      });
    }
  });

  it("counts the changes past the most it names", () => {
    const many = Array.from({ length: MAX_REPORTED_CHANGES + 3 }, (_, index) => treeFile(`new-${index}.ts`));
    const { report } = settleTree(out([]), { kind: "waits" }, now(...many));
    expect(report).toMatchObject({ kind: "changed", notListed: 3 });
    expect(report?.kind === "changed" && report.changes).toHaveLength(MAX_REPORTED_CHANGES);
  });

  it("is why, when the tree cannot be read, and then only the end of the run is logged", () => {
    const unread = { ok: false, error: "it drifted" } as const;
    const report = { kind: "not-compared", reason: "it drifted" };
    expect(settleTree(out(), { kind: "waits" }, unread)).toEqual({ report, entry: null });
    expect(settleTree(null, { kind: "sends", requests: batchRequests("r1") }, unread)).toEqual({ report, entry: null });
    expect(settleTree(out(), { kind: "finishes" }, unread)).toEqual({ report, entry: { kind: "closed" } });
  });
});

describe("what a printed action adds to the log", () => {
  it("is the tree as it is now for a batch with any new request, and nothing for one printed again", () => {
    const entryFor = (first: string, ...others: string[]) => settleTree(out(), { kind: "sends", requests: batchRequests(first, ...others) }, now(LEFT)).entry;
    expect([entryFor("r1", "r2"), entryFor("r2")]).toEqual([null, null]);
    for (const ids of [["r3"], ["r1", "r3"], ["r3", "r2"]] as const) {
      const [first, ...others] = ids;
      expect(entryFor(first, ...others)).toEqual({ kind: "batch-tree", root: "/repo", requests: batchRequests(first, ...others), files: [LEFT] });
    }
    expect(settleTree(null, { kind: "sends", requests: batchRequests("r1") }, now(LEFT))).toMatchObject({ report: null, entry: { files: [LEFT] } });
  });

  it("is nothing for an action that waits, and the end for one that finishes the run", () => {
    expect(settleTree(out(), { kind: "waits" }, now(LEFT)).entry).toBeNull();
    expect(settleTree(out(), { kind: "finishes" }, now(LEFT)).entry).toEqual({ kind: "closed" });
  });
});
