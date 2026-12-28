/**
 * The collection probe over a real Git repository and a real runner process
 * (ADR-0175): the stand-in of `fixtures/collecting-runner`, then the installed
 * Vitest.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectingRunnerOf, UNLOADABLE_TEST, type CollectingRunner } from "../../src/core/test-collection";
import { createProbeCollection, probeCollection } from "../../src/orchestration/test-collection-probe";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { collectingRunnerSource, RUNNER_REPORT } from "../fixtures/collecting-runner";
import { mutationManifest } from "../fixtures/task-mutation";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A committed repository whose runner collects `apps/`, holding one test file it collects, `files` and `links` to absolute targets. */
function repository(files: Readonly<Record<string, string>> = {}, links: (root: string) => Readonly<Record<string, string>> = () => ({})): string {
  const root = canonicalTempDir("loom-collection-probe-");
  roots.push(root);
  const git = (...args: readonly string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  const contents: Readonly<Record<string, string>> = {
    ".gitignore": ".loom/completion-reports/\n",
    "runner.mjs": collectingRunnerSource(),
    "collect.json": '["apps/"]',
    "apps/existing.test.ts": "export {};\n",
    ...files,
  };
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const [path, target] of Object.entries(links(root))) symlinkSync(target, join(root, path));
  git("init", "--quiet");
  git("add", "--all");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--message", "base");
  return root;
}

function collecting(over: Readonly<{ cwd?: string; command?: readonly [string, ...string[]] }> = {}): CollectingRunner {
  const [executable, ...args] = over.command ?? ["node", "runner.mjs"];
  const runner = collectingRunnerOf(mutationManifest({
    affectedRunner: {
      executable, args: [...args, "{files}"], cwd: over.cwd ?? ".", timeoutMs: 30_000,
      report: { kind: "required-file", path: RUNNER_REPORT },
    },
  }), []);
  if (runner === null) throw new Error("fixture manifest declares a runner");
  return runner;
}

const worktrees = (root: string): number =>
  execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8" }).split("\n").filter((line) => line.startsWith("worktree ")).length;

describe("probeCollection", () => {
  it("tells collected files from uncollected ones, present or not, and leaves the repository as it was", async () => {
    const root = repository({ "lib/old.test.ts": "export {};\n" });
    const asked = ["apps/new.test.ts", "lib/new.test.ts", "lib/old.test.ts"];

    expect(await probeCollection(root, collecting(), asked))
      .toEqual({ kind: "observed", asked, uncollected: ["lib/new.test.ts", "lib/old.test.ts"] });

    expect(existsSync(join(root, "apps/new.test.ts"))).toBe(false);
    expect(readFileSync(join(root, "lib/old.test.ts"), "utf8")).not.toBe(UNLOADABLE_TEST);
    expect(execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
    expect(worktrees(root)).toBe(1);
  });

  it("shows by the repository's own test that a runner collecting none of the files works", async () => {
    expect(await probeCollection(repository(), collecting(), ["lib/new.test.ts"]))
      .toEqual({ kind: "observed", asked: ["lib/new.test.ts"], uncollected: ["lib/new.test.ts"] });
  });

  it("refuses no file when the runner's own setup fails, though its report is the same empty one", async () => {
    expect(await probeCollection(repository({ "fail-setup": "" }), collecting(), ["apps/new.test.ts"]))
      .toMatchObject({ kind: "undetermined", asked: ["apps/new.test.ts"], reason: expect.stringContaining("the runner itself may be failing") });
  });

  it("is undetermined when the runner leaves no report", async () => {
    expect(await probeCollection(repository({ "no-report": "" }), collecting(), ["apps/new.test.ts"]))
      .toMatchObject({ kind: "undetermined", reason: "the runner wrote no report (exit 1)" });
  });

  it("never reads an earlier run's report as a later run's", async () => {
    expect(await probeCollection(repository({ "one-report": "" }), collecting(), ["apps/new.test.ts", "lib/new.test.ts"]))
      .toMatchObject({ kind: "undetermined", reason: "the runner wrote no report (exit 1)" });
  });

  it("is undetermined, saying why, when it cannot name a file to the runner, or cannot read the repository", async () => {
    const root = repository({}, (at) => ({ itself: at }));
    const reasonOf = async (at: string, file: string) => {
      const seen = await probeCollection(at, collecting(), [file]);
      return seen.kind === "undetermined" ? seen.reason : seen.kind;
    };
    expect(await reasonOf(root, "apps/a\0b.test.ts")).toContain("the runner's command cannot be formed: ");
    expect(await reasonOf(join(root, "itself"), "apps/a.test.ts")).toBe(`the repository root ${join(root, "itself")} is not canonical`);
    writeFileSync(join(root, ".git", "config"), "not a configuration\n");
    expect(await reasonOf(root, "apps/a.test.ts")).toContain("cannot list the repository's files: ");
  });

  it("keeps a file outside the runner's directory uncollected when nothing can be told of the others", async () => {
    const root = repository({ "web/runner.mjs": collectingRunnerSource("../"), "web/collect.json": "[]", "web/no-report": "" });
    expect(await probeCollection(root, collecting({ cwd: "web" }), ["lib/a.test.ts", "web/b.test.ts"]))
      .toMatchObject({ kind: "undetermined", asked: ["lib/a.test.ts", "web/b.test.ts"], uncollected: ["lib/a.test.ts"] });
  });

  it("stops at its budget, whatever the runner's own limit", { timeout: 15_000 }, async () => {
    const root = repository({ slow: "" });
    for (const budgetMs of [0, 2_000]) {
      expect(await createProbeCollection(budgetMs)(root, collecting(), ["apps/new.test.ts"]))
        .toMatchObject({ kind: "undetermined", reason: "the runner did not finish in time" });
    }
    expect(worktrees(root)).toBe(1);
  });

  it("never writes through a link: a linked test file is replaced in the copy, one beneath a linked directory is not asked about", async () => {
    const root = repository({}, (at) => ({ "apps/link.test.ts": join(at, "apps/existing.test.ts"), linked: join(at, "apps") }));
    expect(await probeCollection(root, collecting(), ["apps/link.test.ts"]))
      .toEqual({ kind: "observed", asked: ["apps/link.test.ts"], uncollected: [] });
    expect(await probeCollection(root, collecting(), ["linked/sub/new.test.ts"]))
      .toMatchObject({ kind: "undetermined", reason: expect.stringContaining("linked, above linked/sub/new.test.ts, is a symbolic link") });
    expect(readFileSync(join(root, "apps/existing.test.ts"), "utf8")).toBe("export {};\n");
    expect(existsSync(join(root, "apps/sub"))).toBe(false);
  });

  it("is undetermined outside a Git repository", async () => {
    const root = canonicalTempDir("loom-collection-no-git-");
    roots.push(root);
    expect(await probeCollection(root, collecting(), ["apps/new.test.ts"])).toMatchObject({ kind: "undetermined", asked: ["apps/new.test.ts"] });
  });

  it("asks once about a file two Tasks declare, whose report path is relative to the runner's directory", async () => {
    const root = repository({ "web/runner.mjs": collectingRunnerSource("../"), "web/collect.json": '["apps/"]' });
    const asked = ["web/apps/a.test.ts", "web/lib/b.test.ts", "web/apps/a.test.ts"];
    expect(await probeCollection(root, collecting({ cwd: "web" }), asked))
      .toEqual({ kind: "observed", asked: ["web/apps/a.test.ts", "web/lib/b.test.ts"], uncollected: ["web/lib/b.test.ts"] });
  });

  it("calls a file outside the runner's directory uncollected without running anything", async () => {
    const root = canonicalTempDir("loom-collection-outside-");
    roots.push(root);
    expect(await probeCollection(root, collecting({ cwd: "web" }), ["website/a.test.ts"]))
      .toEqual({ kind: "observed", asked: ["website/a.test.ts"], uncollected: ["website/a.test.ts"] });
  });
});

/** `apps/` belongs to the primary runner, `scripts/` to a second one (ADR-0207), each with its own runner process. */
describe("probeCollection over two toolchains", () => {
  const SCRIPTS_REPORT = ".loom/completion-reports/scripts.junit.xml";
  const mixed = (() => {
    const runner = (cwd: string, path: string) => ({
      executable: "node", args: ["runner.mjs", "{files}"], cwd, timeoutMs: 30_000, report: { kind: "required-file" as const, path },
    });
    const collected = collectingRunnerOf(mutationManifest({
      affectedRunner: runner(".", RUNNER_REPORT),
      toolchains: [{ directory: "scripts", testFileSuffixes: [".check.ts"], affectedRunner: runner("scripts", SCRIPTS_REPORT) }],
    }), []);
    if (collected === null) throw new Error("fixture manifest declares runners");
    return collected;
  })();
  const twoRunners = (files: Readonly<Record<string, string>> = {}): string => repository({
    "scripts/runner.mjs": collectingRunnerSource("../", SCRIPTS_REPORT),
    "scripts/collect.json": '["unit/"]',
    "scripts/unit/existing.check.ts": "export {};\n",
    ...files,
  });

  it("observes nothing when asked about no file", async () => {
    expect(await probeCollection("/not/a/repository", mixed, [])).toEqual({ kind: "observed", asked: [], uncollected: [] });
  });

  it("asks each file's own runner, and joins what they say",{ timeout: 15_000 }, async () => {
    const asked = ["apps/new.test.ts", "scripts/unit/new.check.ts", "lib/new.test.ts", "scripts/e2e/new.check.ts"];
    expect(await probeCollection(twoRunners(), mixed, asked))
      .toEqual({ kind: "observed", asked, uncollected: ["lib/new.test.ts", "scripts/e2e/new.check.ts"] });
  });

  it("shows a runner works by a test of its own toolchain only", async () => {
    // The primary collects `apps/existing.test.ts`; that says nothing of the scripts runner, whose setup fails.
    expect(await probeCollection(twoRunners({ "scripts/fail-setup": "" }), mixed, ["scripts/unit/new.check.ts"]))
      .toMatchObject({ kind: "undetermined", uncollected: [], reason: expect.stringContaining("the runner itself may be failing") });
    expect(await probeCollection(twoRunners(), mixed, ["scripts/e2e/new.check.ts"]))
      .toEqual({ kind: "observed", asked: ["scripts/e2e/new.check.ts"], uncollected: ["scripts/e2e/new.check.ts"] });
  });

  it("keeps what one runner showed when the other cannot be told", { timeout: 15_000 }, async () => {
    const asked = ["apps/new.test.ts", "lib/new.test.ts", "scripts/unit/new.check.ts"];
    expect(await probeCollection(twoRunners({ "scripts/no-report": "" }), mixed, asked)).toEqual({
      kind: "undetermined", asked, uncollected: ["lib/new.test.ts"], untold: ["scripts/unit/new.check.ts"],
      reason: "the runner of the toolchain `scripts`: the runner wrote no report (exit 1)",
    });
  });
});

/**
 * The installed Vitest itself. `related` parses every file it is handed, and
 * a run that collects nothing leaves a report no summary comes from; a
 * stand-in shows neither.
 */
describe("probeCollection over the installed Vitest", () => {
  const INSTALLED = join(import.meta.dirname, "..", "..", "node_modules");

  it.each(["run", "related --run"])("tells what `vitest %s` leaves out of its include", { timeout: 60_000 }, async (mode) => {
    const root = repository({
      ".gitignore": ".loom/completion-reports/\nnode_modules\n",
      "vitest.config.mjs": 'export default { test: { include: ["apps/**/*.test.ts"] } };\n',
      "package.json": JSON.stringify({ scripts: { affected: `vitest ${mode} --reporter=junit --outputFile=${RUNNER_REPORT}` } }),
    });
    symlinkSync(INSTALLED, join(root, "node_modules"));
    const vitest = collecting({ command: ["npm", "run", "affected", "--"] });

    expect(await probeCollection(root, vitest, ["apps/new.test.ts", "lib/new.test.ts"]))
      .toEqual({ kind: "observed", asked: ["apps/new.test.ts", "lib/new.test.ts"], uncollected: ["lib/new.test.ts"] });
    expect(await probeCollection(root, vitest, ["lib/new.test.ts"]))
      .toEqual({ kind: "observed", asked: ["lib/new.test.ts"], uncollected: ["lib/new.test.ts"] });
  });
});
