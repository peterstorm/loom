import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { observeSpawnBatchGraph } from "../../../pi/spawn-graph";
import { locateDeclaredTaskGraph, locateRuntimeTaskGraph, taskGraphPath } from "../../src/config";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import { collectDiff, realDiffDepsAt } from "../../src/handlers/helpers/task-local-completion";

const roots: string[] = [];
const previousPiAgent = process.env.PI_CODING_AGENT;

/**
 * Pin the pi harness for `taskGraphRelatives()` so the relative candidates are
 * deterministic regardless of the ambient launcher environment (the unit
 * script explicitly unsets `PI_CODING_AGENT`). The set lives in `beforeEach`
 * — a module-scope set does not survive the first `afterEach` restore, and
 * the graph-dependent assertions need the pin before every test, not just the
 * first. Restored in `afterEach` to the captured original. Vitest isolates
 * each test file in its own worker, so the pin cannot leak into siblings.
 */
beforeEach(() => {
  process.env.PI_CODING_AGENT = "pi";
});

const graphless = (): string => {
  const root = canonicalTempDir("loom-spawn-graph-");
  roots.push(root);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "loom@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Loom Test"], { cwd: root });
  writeFileSync(join(root, "seed.txt"), "seed\n");
  writeFileSync(join(root, ".gitignore"), ".loom-state/\n");
  execFileSync("git", ["add", "seed.txt", ".gitignore"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "seed"], { cwd: root });
  return root;
};

const graphed = (): string => {
  const root = graphless();
  mkdirSync(join(root, ".pi", "state"), { recursive: true });
  writeFileSync(join(root, ".pi", "state", "active_task_graph.json"), "{}\n");
  return root;
};

/** A symlink elsewhere naming `root`. */
const aliasOf = (root: string): string => {
  const elsewhere = canonicalTempDir("loom-spawn-graph-alias-");
  roots.push(elsewhere);
  const alias = join(elsewhere, "repository");
  symlinkSync(root, alias, "dir");
  return alias;
};

const batch = (...cwds: readonly string[]) => ({
  tasks: cwds.map((cwd) => ({ agent: "code-implementer-agent", cwd })),
});

afterEach(() => {
  if (previousPiAgent === undefined) delete process.env.PI_CODING_AGENT;
  else process.env.PI_CODING_AGENT = previousPiAgent;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("spawn batch graph observation", () => {
  it("classifies an all-absent batch as the runtime polarity", () => {
    const a = graphless();
    const b = graphless();
    expect(observeSpawnBatchGraph(batch(a, b), "/tmp")).toEqual(success({ kind: "runtime" }));
  });

  it("classifies a single-graph batch as spawn targeting that graph", () => {
    const a = graphed();
    const graphPath = join(a, ".pi", "state", "active_task_graph.json");
    expect(observeSpawnBatchGraph(batch(a, a), "/tmp")).toEqual(success({ kind: "spawn", graphPath }));
  });

  it("refuses a batch whose items resolve to two different graphs", () => {
    const a = graphed();
    const b = graphed();
    expect(observeSpawnBatchGraph(batch(a, b), "/tmp")).toMatchObject({ ok: false, error: { kind: "diverged" } });
  });

  it("refuses an absence-first batch whose later item carries a graph", () => {
    // The fixed branch: null is both the not-yet-assigned sentinel and the
    // legitimate no-graph answer, so the collapsed `graphPath === null` guard
    // used to adopt the later graph here via the assignment branch
    // (order-dependent) instead of returning the documented diverged refusal.
    const absent = graphless();
    const withGraph = graphed();
    expect(observeSpawnBatchGraph(batch(absent, withGraph), "/tmp")).toMatchObject({ ok: false, error: { kind: "diverged" } });
  });

  it("refuses a graph-first batch whose later item proves absence", () => {
    const withGraph = graphed();
    const absent = graphless();
    expect(observeSpawnBatchGraph(batch(withGraph, absent), "/tmp")).toMatchObject({ ok: false, error: { kind: "diverged" } });
  });

  it("resolves a malformed batch to the runtime polarity", () => {
    expect(observeSpawnBatchGraph("not-an-object", "/tmp")).toEqual(success({ kind: "runtime" }));
    expect(observeSpawnBatchGraph(null, "/tmp")).toEqual(success({ kind: "runtime" }));
  });

  it("resolves a well-formed batch with an omitted harness cwd to the runtime polarity", () => {
    // The fixed branch: a non-string defaultCwd is a malformed CALL (a harness
    // context that omits cwd), not a malformed batch — extractSpawnBatchCwds
    // crashed on resolve(undefined, ...) instead of returning the documented
    // unresolved → runtime polarity, which crashed 60 spawn-batch parses,
    // blocked 29 integration batches fail-closed, and failed the suite
    // 146→117 in the delivered tree (standalone-review:pr-test-analyzer-1;
    // the pre-PR tree passed 146/146 at 8357cda).
    expect(observeSpawnBatchGraph({ agent: "review-verifier-agent", task: "adjudicate" }, undefined)).toEqual(success({ kind: "runtime" }));
    const a = graphed();
    expect(observeSpawnBatchGraph(batch(a, a), undefined)).toEqual(success({ kind: "runtime" }));
  });

  // loom#296 (ADR-0116): an item's cwd is resolved to its real base before
  // its graph is located, so a repository named through a symlink observes the
  // canonical graph, not a logical spelling of it.
  it("observes the canonical graph for an item whose cwd is reached through a symlink", () => {
    const a = graphed();
    const graphPath = join(a, ".pi", "state", "active_task_graph.json");
    expect(observeSpawnBatchGraph(batch(aliasOf(a)), "/tmp")).toEqual(success({ kind: "spawn", graphPath }));
  });

  it("observes one graph when two items spell one repository differently", () => {
    const a = graphed();
    const graphPath = join(a, ".pi", "state", "active_task_graph.json");
    expect(observeSpawnBatchGraph(batch(aliasOf(a), a), "/tmp")).toEqual(success({ kind: "spawn", graphPath }));
  });

  it("refuses an item whose cwd cannot be resolved, naming it", () => {
    const a = graphed();
    const missing = join(aliasOf(a), "missing");
    expect(observeSpawnBatchGraph(batch(a, missing), "/tmp")).toEqual(failure({
      kind: "unresolvable-cwd",
      reason: `declared working directory ${missing} cannot be resolved: ENOENT: no such file or directory, realpath '${missing}'`,
    }));
  });

  it("refuses an item whose repository Git cannot observe, instead of throwing", () => {
    const a = graphed();
    const broken = unobservable();
    expect(observeSpawnBatchGraph(batch(a, broken), "/tmp")).toEqual(failure({
      kind: "git-unobservable",
      reason: expect.stringContaining(`the repository holding ${broken} cannot be observed: git rev-parse failed`),
    }));
  });
});

/** A directory Git cannot observe: its `.git` is a file in no gitfile format, so `rev-parse` fails outright. */
const unobservable = (): string => {
  const root = canonicalTempDir("loom-spawn-graph-unobservable-");
  roots.push(root);
  writeFileSync(join(root, ".git"), "not a gitfile\n");
  return root;
};

/** The one entry point from a declared working directory to its TaskGraph
 *  (ADR-0116): registration, its rollback, Pi's observation and the runtime's
 *  own graph all ask it, so this contract is pinned once, here. */
describe("locateDeclaredTaskGraph", () => {
  const graphAt = (root: string): string => join(root, ".pi", "state", "active_task_graph.json");

  it("returns the repository-root graph for a subdirectory cwd, from its resolved base", () => {
    const root = graphed();
    const sub = join(root, "packages", "sub");
    mkdirSync(sub, { recursive: true });
    expect(locateDeclaredTaskGraph(sub)).toEqual(success({ base: sub, graphPath: graphAt(root) }));
  });

  it("returns the harness-native creation path when the repository proves no graph", () => {
    const root = graphless();
    expect(locateDeclaredTaskGraph(root)).toEqual(success({ base: root, graphPath: graphAt(root) }));
  });

  it("resolves a symlinked spelling to the physical base and graph", () => {
    const root = graphed();
    expect(locateDeclaredTaskGraph(aliasOf(root))).toEqual(success({ base: root, graphPath: graphAt(root) }));
  });

  it("refuses a directory that cannot be resolved, naming its errno once", () => {
    const missing = join(graphless(), "missing");
    const located = locateDeclaredTaskGraph(missing);
    expect(located).toEqual(failure({
      kind: "unresolvable-cwd",
      reason: `declared working directory ${missing} cannot be resolved: ENOENT: no such file or directory, realpath '${missing}'`,
    }));
    if (!located.ok) expect(located.error.reason.match(/ENOENT/g)).toHaveLength(1);
  });

  it("returns a Git observation failure as its typed refusal, never a throw", () => {
    const broken = unobservable();
    expect(locateDeclaredTaskGraph(broken)).toEqual(failure({
      kind: "git-unobservable",
      reason: expect.stringContaining(`the repository holding ${broken} cannot be observed: git rev-parse failed`),
    }));
  });
});

describe("the runtime TaskGraph of a removed working directory", () => {
  it("is a named refusal, and taskGraphPath() throws it by name", () => {
    const previousCwd = process.cwd();
    const previousStatePath = process.env.LOOM_STATE_PATH;
    delete process.env.LOOM_STATE_PATH;
    const removed = mkdtempSync(join(canonicalTempDir("loom-removed-cwd-"), "cwd-"));
    roots.push(dirname(removed));
    process.chdir(removed);
    try {
      rmSync(removed, { recursive: true });
      const located = locateRuntimeTaskGraph();
      expect(located).toEqual(failure({
        kind: "unresolvable-cwd",
        reason: expect.stringMatching(/^the process working directory cannot be observed: ENOENT/),
      }));
      expect(() => taskGraphPath()).toThrow(/^loom: cannot locate the TaskGraph: the process working directory cannot be observed: ENOENT/);
    } finally {
      process.chdir(previousCwd);
      if (previousStatePath !== undefined) process.env.LOOM_STATE_PATH = previousStatePath;
    }
  });
});

describe("root-explicit settlement diff deps", () => {
  it("keeps a worktree-only untracked file in the untracked arm when the settlement process is rooted elsewhere", () => {
    // The fixed branch: the presence check resolved repository-relative paths
    // against process.cwd(), so a file present only in the rooted repository
    // was classified absent and its bytes silently dropped from new-test
    // evidence — a false `new-tests-not-observed` verdict on real bytes.
    const root = graphless();
    writeFileSync(join(root, "spawned-new.test.ts"), 'it("spawned work", () => { expect(1).toBe(1); });\n');
    const observed = collectDiff(["spawned-new.test.ts"], realDiffDepsAt(root));
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;
    expect(observed.value).toContain('it("spawned work"');
  });

  it("drops an untracked file that exists nowhere", () => {
    const root = graphless();
    const observed = collectDiff(["missing-new.test.ts"], realDiffDepsAt(root));
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;
    // No untracked arm entry: the `--no-index` patch against /dev/null never
    // runs, so the joined diff carries only the empty tracked-diff joins.
    expect(observed.value).not.toContain("/dev/null");
  });
});
