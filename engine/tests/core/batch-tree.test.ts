import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isPrintedAgain, isProjectPath, latestBatch, MAX_REPORTED_CHANGES, reportChanges, treeChanges, type BatchTree, type TreeFile,
} from "../../src/core/batch-tree";
import { sha256Hex } from "../../src/core/digest";

const file = (path: string, text = path): TreeFile => ({ path, digest: sha256Hex(text) });
const batch = (over: Partial<BatchTree> = {}): BatchTree => ({
  root: "/repo", issued: 1, requests: [{ requestId: "request:1", role: "code-reviewer" }], files: [file("a.ts")], ...over,
});

const trees = fc.dictionary(fc.constantFrom("a.ts", "b/c.ts", "b/d.ts", "e"), fc.constantFrom("one", "two"), { noNullPrototype: true })
  .map((entries) => Object.entries(entries).map(([path, text]) => file(path, text)));

describe("what changed between two trees", () => {
  it("names a file that was added, changed or removed, in path order, and none that stayed", () => {
    expect(treeChanges([file("kept.ts"), file("gone.ts"), file("b.ts")], [file("page.json"), file("b.ts", "other"), file("kept.ts")])).toEqual([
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

  it("leaves out what the engine writes and an agent's own worktree", () => {
    const engine = [".claude/reviews/wave-gate-runs/r/authority.json", ".claude/state/subagents/x", ".loom/completion-reports/r.xml", ".claude/worktrees/agent-1/a.ts", ".pi/state/y"];
    expect(engine.filter(isProjectPath)).toEqual([]);
    expect(treeChanges([], [...engine, ".claude/settings.json"].map((path) => file(path)))).toEqual([{ path: ".claude/settings.json", change: "added" }]);
  });
});

describe("the report an action carries", () => {
  it("is absent when nothing changed, and names the batch that was out otherwise", () => {
    expect(reportChanges(batch(), [file("a.ts")])).toBeNull();
    expect(reportChanges(batch(), [file("a.ts"), file("page.json", "")])).toEqual({
      kind: "changed", whileOut: [{ requestId: "request:1", role: "code-reviewer" }], changes: [{ path: "page.json", change: "added" }], notListed: 0,
      advice: expect.stringContaining("undo what nobody meant to change before you resume"),
    });
  });

  it("counts the changes past the most it names", () => {
    const many = Array.from({ length: MAX_REPORTED_CHANGES + 3 }, (_, index) => file(`new-${index}.ts`));
    const report = reportChanges(batch({ files: [] }), many);
    expect(report).toMatchObject({ kind: "changed", notListed: 3 });
    expect(report?.kind === "changed" && report.changes).toHaveLength(MAX_REPORTED_CHANGES);
  });
});

describe("the batch a run is compared with", () => {
  it("is the one printed when the most requests were issued, in whatever order they are read", () => {
    const [first, second] = [batch({ issued: 3 }), batch({ issued: 5 })];
    expect(latestBatch([])).toBeNull();
    expect(latestBatch([first, second])).toBe(second);
    expect(latestBatch([second, first])).toBe(second);
  });

  it("stays the same while only its own requests are printed again", () => {
    const two = batch({ requests: [{ requestId: "request:1", role: "a" }, { requestId: "request:2", role: "b" }] });
    expect(isPrintedAgain(two, [{ requestId: "request:2", role: "b" }])).toBe(true);
    expect(isPrintedAgain(two, [{ requestId: "request:2", role: "b" }, { requestId: "request:3", role: "c" }])).toBe(false);
  });
});
