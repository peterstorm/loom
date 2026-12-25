import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { TreeFile } from "../../src/core/batch-tree";
import { sha256Hex } from "../../src/core/digest";
import {
  changesSinceBatch, closeBatchTrees, keepBatchTree, observeRepositoryTree, type BatchRun, type ObserveTree,
} from "../../src/orchestration/batch-tree-store";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, write } from "../fixtures/git-repository";
import { refusal, value } from "../fixtures/parse-result";

const no = (message: string) => ({ ok: false, error: { message } }) as const;

/** A Run Directory in memory. `fails` names the operation that is refused, and may narrow it to reads of a record or of the closed marker. */
function memoryRun(issued: string[], fails: { operation?: keyof BatchRun; read?: RegExp } = {}) {
  const artifacts = new Map<string, Uint8Array>();
  const run: BatchRun = {
    readIssuedRequests: () => fails.operation === "readIssuedRequests" ? no("no roster") : { ok: true, value: issued.map((requestId) => ({ requestId })) },
    readArtifactBytes: (path) => fails.operation === "readArtifactBytes" && (fails.read ?? /./).test(path) ? no("no artifact") : { ok: true, value: artifacts.get(path) ?? null },
    publishArtifactSet: async (staged) => {
      if (fails.operation === "publishArtifactSet") return no("no space");
      for (const { relativePath, bytes } of staged) artifacts.set(relativePath, Uint8Array.from(bytes));
      return { ok: true, value: null };
    },
  };
  return { run, artifacts, issued, fails };
}

/** A tree the test changes by hand. */
function memoryTree(...paths: string[]) {
  const files = new Map(paths.map((path) => [path, sha256Hex(path)]));
  const observed: string[] = [];
  const observe: ObserveTree = (root) => {
    observed.push(root);
    return { ok: true, value: { root: "/repo", files: [...files].map(([path, digest]): TreeFile => ({ path, digest })) } };
  };
  return { files, observe, observed };
}
const requests = (...ids: string[]) => ids.map((requestId) => ({ requestId, role: "code-reviewer" }));
const unreadable: ObserveTree = () => ({ ok: false, error: "the tree drifted" });

describe("the tree a run's batches read", () => {
  it("is kept once per batch, and a later batch starts a comparison of its own", async () => {
    const { run, artifacts, issued } = memoryRun(["r1", "r2"]);
    const tree = memoryTree("a.ts");
    expect(changesSinceBatch(run, tree.observe)).toBeNull();
    expect(tree.observed).toEqual([]);

    expect(await keepBatchTree(run, requests("r1", "r2"), "/repo/sub", tree.observe)).toBeNull();
    tree.files.set("first.json", sha256Hex(""));
    expect(await keepBatchTree(run, requests("r2"), "/repo/sub", tree.observe)).toBeNull();
    expect(changesSinceBatch(run, tree.observe)).toMatchObject({ changes: [{ path: "first.json", change: "added" }], whileOut: requests("r1", "r2") });
    expect(tree.observed).toEqual(["/repo/sub", "/repo"]);
    expect(artifacts.size).toBe(1);

    issued.push("r3");
    expect(await keepBatchTree(run, requests("r3"), "/repo/sub", tree.observe)).toBeNull();
    expect(changesSinceBatch(run, tree.observe)).toBeNull();
    tree.files.delete("a.ts");
    expect(changesSinceBatch(run, tree.observe)).toMatchObject({ changes: [{ path: "a.ts", change: "removed" }], whileOut: requests("r3") });
  });

  it("is not compared once the run is closed", async () => {
    const { run } = memoryRun(["r1"]);
    const tree = memoryTree("a.ts");
    await keepBatchTree(run, requests("r1"), "/repo", tree.observe);
    tree.files.clear();
    expect(changesSinceBatch(run, tree.observe)).toMatchObject({ kind: "changed" });
    expect(await closeBatchTrees(run)).toBeNull();
    expect(changesSinceBatch(run, tree.observe)).toBeNull();
  });

  it("keeps nothing for a batch of no request", async () => {
    const { run, artifacts } = memoryRun(["r1"]);
    expect(await keepBatchTree(run, [], "/repo", unreadable)).toBeNull();
    expect(artifacts.size).toBe(0);
  });
});

describe("a tree that cannot be kept or compared", () => {
  it.each([
    ["readIssuedRequests", undefined, "no roster"],
    ["readArtifactBytes", /closed/, "no artifact"],
    ["readArtifactBytes", /[0-9a-f]{64}/, "no artifact"],
  ] as const)("says why when %s fails for %s", async (operation, read, reason) => {
    const { run } = memoryRun(["r1"], { operation, read });
    const tree = memoryTree();
    expect(changesSinceBatch(run, tree.observe)).toEqual({ kind: "not-compared", reason });
    expect(await keepBatchTree(run, requests("r1"), "/repo", tree.observe)).toBe(reason);
  });

  it("says why when the record cannot be written, or the tree cannot be read", async () => {
    const { run, fails } = memoryRun(["r1"], { operation: "publishArtifactSet" });
    const { observe } = memoryTree();
    expect(await keepBatchTree(run, requests("r1"), "/repo", observe)).toBe("no space");
    expect(await closeBatchTrees(run)).toBe("no space");
    delete fails.operation;
    expect(await keepBatchTree(run, requests("r1"), "/repo", unreadable)).toBe("the tree drifted");
    expect(await keepBatchTree(run, requests("r1"), "/repo", observe)).toBeNull();
    expect(changesSinceBatch(run, unreadable)).toEqual({ kind: "not-compared", reason: "the tree drifted" });
  });

  it.each([
    ["{", "is not JSON"],
    ["null", "is not a batch tree"],
    [JSON.stringify({ schemaVersion: 1, kind: "batch-tree", root: "/repo", issued: 1, requests: [], files: [] }), "is not a batch tree"],
    [JSON.stringify({ schemaVersion: 1, kind: "batch-tree", root: "/repo", issued: 1, requests: requests("r1"), files: [{ path: "a.ts", digest: "short" }] }), "is not a batch tree"],
  ])("names a record it cannot read: %s", async (bytes, reason) => {
    const { run, artifacts } = memoryRun(["r1"]);
    const { observe } = memoryTree();
    await keepBatchTree(run, requests("r1"), "/repo", observe);
    const [path] = artifacts.keys();
    artifacts.set(path ?? "", new TextEncoder().encode(bytes));
    expect(changesSinceBatch(run, observe)).toEqual({ kind: "not-compared", reason: expect.stringContaining(`${path} ${reason}`) });
  });
});

describe("the repository's files as observed", () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it("are every file Git shows, tracked or not, each with a digest of its own bytes", () => {
    const root = committedRepository(canonicalTempDir("loom-batch-tree-"), { ".gitignore": "ignored\n", "a.ts": "one\n" });
    roots.push(root);
    write(root, "ignored", "x");
    write(root, "deep/new.json", "");
    const before = value(observeRepositoryTree(root));
    expect(before.root).toBe(root);
    expect(before.files.map(({ path }) => path)).toEqual([".gitignore", "a.ts", "deep/new.json"]);
    write(root, "a.ts", "two\n");
    const after = value(observeRepositoryTree(root));
    expect(after.files.map(({ digest }, index) => digest === before.files[index]?.digest)).toEqual([true, false, true]);
  });

  it("are refused, with a reason, outside a repository", () => {
    expect(refusal(observeRepositoryTree("/"))).toMatch(/Git resolve-root (failed|returned invalid output)|repository root/);
  });
});
