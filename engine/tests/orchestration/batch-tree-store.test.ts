import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PrintedStep, TreeFile } from "../../src/core/batch-tree";
import { observeRepositoryTree, settleBatchTree, type BatchRun, type ObserveTree } from "../../src/orchestration/batch-tree-store";
import { batchRequests, treeFile } from "../fixtures/batch-trees";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, git, write } from "../fixtures/git-repository";
import { refusal, value } from "../fixtures/parse-result";

const no = (message: string) => ({ ok: false, error: { message } }) as const;
const inRepository = () => ({ ok: true, value: "/repo/sub" }) as const;
const FINISHES: PrintedStep = { kind: "finishes" };
const WAITS: PrintedStep = { kind: "waits" };
const sends = (first: string, ...others: string[]): PrintedStep => ({ kind: "sends", requests: batchRequests(first, ...others) });

/** A run in memory over a tree the test changes by hand. Its artifacts are write-once, as a Run Directory's are. `fails` names what is refused. */
function memoryRun(...paths: string[]) {
  const artifacts = new Map<string, string>();
  const files = new Map(paths.map((path) => [path, treeFile(path)]));
  const observed: string[] = [];
  const fails: { read?: boolean; publish?: boolean; observe?: boolean } = {};
  const run: BatchRun = {
    runDirectory: "/runs/r",
    readArtifactBytes: (path) => {
      if (fails.read === true) return no("no artifact");
      const text = artifacts.get(path);
      return { ok: true, value: text === undefined ? null : new TextEncoder().encode(text) };
    },
    publishArtifactSet: async (staged) => {
      if (fails.publish === true) return no("no space");
      for (const { relativePath, bytes } of staged) {
        const text = Buffer.from(bytes).toString();
        if ((artifacts.get(relativePath) ?? text) !== text) return no("a different artifact already occupies this slot");
        artifacts.set(relativePath, text);
      }
      return { ok: true, value: null };
    },
  };
  const observe: ObserveTree = (start, runDirectory) => {
    observed.push(`${start} without ${runDirectory}`);
    return fails.observe === true ? { ok: false, error: "the tree drifted" } : { ok: true, value: { root: "/repo", files: [...files.values()] } };
  };
  const leave = (path: string) => { files.set(path, treeFile(path, "")); };
  const settle = (step: PrintedStep) => settleBatchTree(run, step, inRepository, observe);
  return { run, artifacts, files, observed, fails, leave, settle, observe };
}
const SILENT = { report: null, notKept: null };
const named = (path: string, ...ids: [string, ...string[]]) => ({ report: { changes: [{ path, change: "added" }], whileOut: batchRequests(...ids) }, notKept: null });

describe("the log of a run's batches", () => {
  it("compares each action with the last batch, and starts over at a batch with any new request", async () => {
    const { settle, leave, observed, artifacts } = memoryRun("a.ts");
    expect(await settle(sends("r1", "r2"))).toEqual(SILENT);
    leave("first.json");
    expect(await settle(WAITS)).toMatchObject(named("first.json", "r1", "r2"));
    expect(await settle(sends("r1", "r2"))).toMatchObject(named("first.json", "r1", "r2"));
    expect(artifacts.size).toBe(1);

    // r1 is still out while r2's retry r3 goes out with it.
    expect(await settle(sends("r1", "r3"))).toMatchObject(named("first.json", "r1", "r2"));
    expect(await settle(sends("r1", "r3"))).toEqual(SILENT);
    leave("second.json");
    expect(await settle(sends("r1"))).toMatchObject(named("second.json", "r1", "r3"));
    expect([...artifacts.keys()]).toEqual(["batch-trees/1.json", "batch-trees/2.json"]);
    expect(new Set(observed.slice(1))).toEqual(new Set(["/repo without /runs/r"]));
    expect(observed[0]).toBe("/repo/sub without /runs/r");
  });

  it("reads no tree before the first batch, nor once the run is finished", async () => {
    const { settle, leave, observed, artifacts } = memoryRun("a.ts");
    expect([await settle(WAITS), await settle(FINISHES)]).toEqual([SILENT, SILENT]);
    expect([observed, artifacts.size]).toEqual([[], 0]);

    await settle(sends("r1"));
    leave("page.json");
    expect(await settle(FINISHES)).toMatchObject(named("page.json", "r1"));
    const reads = observed.length;
    expect([await settle(FINISHES), await settle(sends("r2"))]).toEqual([SILENT, SILENT]);
    expect(observed).toHaveLength(reads);
  });
});

describe("a tree that cannot be compared or kept", () => {
  const notCompared = (reason: string) => ({ kind: "not-compared", reason });

  it("says why: the log, the tree, or where the repository is", async () => {
    const { settle, fails, run, observe } = memoryRun();
    expect(await settleBatchTree(run, sends("r1"), () => ({ ok: false, error: "no registration" }), observe)).toEqual({ report: notCompared("no registration"), notKept: null });
    fails.observe = true;
    expect(await settle(sends("r1"))).toEqual({ report: notCompared("the tree drifted"), notKept: null });
    fails.read = true;
    expect(await settle(WAITS)).toEqual({ report: notCompared("no artifact"), notKept: null });
  });

  it("warns of an entry that was not kept, and still names what changed before it", async () => {
    const { settle, fails, leave } = memoryRun();
    fails.publish = true;
    expect(await settle(sends("r1"))).toEqual({ report: notCompared("what changes from now on cannot be told: no space"), notKept: "no space" });
    fails.publish = false;
    await settle(sends("r1"));
    fails.publish = true;
    leave("page.json");
    expect(await settle(sends("r2"))).toMatchObject({ ...named("page.json", "r1"), notKept: "no space" });
  });

  it.each([
    ["{", "is not JSON"],
    ["null", "is not a batch tree"],
    [JSON.stringify({ schemaVersion: 1, kind: "batch-tree", root: "/repo", requests: [], files: [] }), "is not a batch tree"],
    [JSON.stringify({ schemaVersion: 1, kind: "batch-tree", root: "/repo", requests: batchRequests("r1"), files: [{ path: "a.ts", digest: "short" }] }), "not a SHA-256 digest"],
    [JSON.stringify({ schemaVersion: 1, kind: "batch-tree", root: "/repo", requests: batchRequests("r1"), files: [{ ...treeFile("a.ts"), path: "../a.ts" }] }), "not a path in a repository"],
  ])("names an entry it cannot read: %s", async (bytes, reason) => {
    const { settle, artifacts } = memoryRun();
    await settle(sends("r1"));
    artifacts.set("batch-trees/1.json", bytes);
    const { report } = await settle(WAITS);
    expect(report).toEqual(notCompared(expect.stringContaining("batch-trees/1.json is not")));
    expect(report).toEqual(notCompared(expect.stringContaining(reason)));
  });
});

describe("the repository's files as observed", () => {
  const roots: string[] = [];
  const repository = (files: Readonly<Record<string, string>>): string => {
    const root = committedRepository(canonicalTempDir("loom-batch-tree-"), files);
    roots.push(root);
    return root;
  };
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const observed = (root: string, runDirectory = root): readonly TreeFile[] => value(observeRepositoryTree(root, runDirectory)).files;
  const pathsOf = (files: readonly TreeFile[]) => files.map(({ path }) => String(path));

  it("are every file on disk that Git shows, tracked or not, each with a digest of its own bytes", () => {
    const root = repository({ ".gitignore": "ignored\n", "a.ts": "one\n", "gone.ts": "" });
    write(root, "ignored", "x");
    write(root, "deep/new.json", "");
    rmSync(join(root, "gone.ts"));
    const before = observed(root);
    expect(pathsOf(before)).toEqual([".gitignore", "a.ts", "deep/new.json"]);
    write(root, "a.ts", "two\n");
    expect(observed(root).map(({ digest }, index) => digest === before[index]?.digest)).toEqual([true, false, true]);
  });

  it("leave out the runs beside the run's own, wherever they are kept, and agents' worktrees", () => {
    const root = repository({ "a.ts": "" });
    for (const path of ["odd/runs/r1/result.json", "odd/runs/r2/result.json", "odd/other.json"]) write(root, path, "");
    mkdirSync(join(root, ".claude/worktrees"), { recursive: true });
    git(root, ["worktree", "add", "-q", "--detach", ".claude/worktrees/agent-1"]);
    expect(pathsOf(observed(root, join(root, "odd/runs/r1")))).toEqual(["a.ts", "odd/other.json"]);
  });

  it("are all there when the runs are kept at the root or outside the repository", () => {
    const root = repository({ "a.ts": "" });
    write(root, "r1/result.json", "");
    expect(pathsOf(observed(root, join(root, "r1")))).toEqual(["a.ts"]);
    expect(pathsOf(observed(root, canonicalTempDir("loom-batch-tree-runs-")))).toEqual(["a.ts", "r1/result.json"]);
  });

  it("are refused, with a reason, outside a repository", () => {
    expect(refusal(observeRepositoryTree("/", "/"))).toContain("Git resolve-root failed");
  });
});
