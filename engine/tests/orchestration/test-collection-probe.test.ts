/**
 * The collection probe over a real Git repository and a real runner process
 * (ADR-0175). The runner stands in for a test framework: `collect.json` holds
 * the path prefixes it collects, it reports every collected file it cannot
 * load as one failed testcase, and `fail-setup` makes its own setup fail,
 * which writes the same empty report as collecting nothing (as Vitest does).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectingRunnerOf, UNLOADABLE_TEST, type CollectingRunner } from "../../src/core/test-collection";
import { probeCollection } from "../../src/orchestration/test-collection-probe";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { mutationManifest } from "../fixtures/task-mutation";
import { VITEST_COLLECTED_NOTHING } from "../fixtures/test-collection";

const REPORT = ".loom/completion-reports/affected.junit.xml";
const RUNNER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const files = process.argv.slice(2);
const prefixes = JSON.parse(readFileSync("collect.json", "utf8"));
const collected = existsSync("fail-setup") ? [] : files.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)));
if (existsSync("no-report")) process.exit(1);
const cases = collected.map((file) => {
  const loads = !readFileSync(file, "utf8").includes("loom collection probe");
  return '<testcase classname="' + file + '" name="load">' + (loads ? "" : "<failure/>") + "</testcase>";
});
writeFileSync("${REPORT}", cases.length === 0 ? ${JSON.stringify(VITEST_COLLECTED_NOTHING)} :
  '<?xml version="1.0"?><testsuites><testsuite name="s" tests="' + cases.length + '">' + cases.join("") + "</testsuite></testsuites>");
process.exit(1);
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A committed repository whose runner collects `apps/`, holding one test file it collects and `files`. */
function repository(files: Readonly<Record<string, string>> = {}): string {
  const root = canonicalTempDir("loom-collection-probe-");
  roots.push(root);
  const git = (...args: readonly string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  const contents: Readonly<Record<string, string>> = {
    ".gitignore": ".loom/completion-reports/\n",
    "runner.mjs": RUNNER,
    "collect.json": '["apps/"]',
    "apps/existing.test.ts": "export {};\n",
    ...files,
  };
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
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
      report: { kind: "required-file", path: REPORT },
    },
  }));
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
      .toMatchObject({ kind: "undetermined", reason: "the runner wrote no report" });
  });

  it("is undetermined outside a Git repository", async () => {
    const root = canonicalTempDir("loom-collection-no-git-");
    roots.push(root);
    expect(await probeCollection(root, collecting(), ["apps/new.test.ts"])).toMatchObject({ kind: "undetermined", asked: ["apps/new.test.ts"] });
  });

  it("asks once about a file two Tasks declare, whose report path is relative to the runner's directory", async () => {
    const root = repository({ "web/runner.mjs": RUNNER.replace(REPORT, `../${REPORT}`), "web/collect.json": '["apps/"]' });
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
      "package.json": JSON.stringify({ scripts: { affected: `vitest ${mode} --reporter=junit --outputFile=${REPORT}` } }),
    });
    symlinkSync(INSTALLED, join(root, "node_modules"));
    const vitest = collecting({ command: ["npm", "run", "affected", "--"] });

    expect(await probeCollection(root, vitest, ["apps/new.test.ts", "lib/new.test.ts"]))
      .toEqual({ kind: "observed", asked: ["apps/new.test.ts", "lib/new.test.ts"], uncollected: ["lib/new.test.ts"] });
    expect(await probeCollection(root, vitest, ["lib/new.test.ts"]))
      .toEqual({ kind: "observed", asked: ["lib/new.test.ts"], uncollected: ["lib/new.test.ts"] });
  });
});
