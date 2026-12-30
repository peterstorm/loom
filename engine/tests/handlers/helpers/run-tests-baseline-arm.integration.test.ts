/**
 * The baseline arm end to end (ADR-0118, loom#297), over a real Git
 * repository whose runner really executes the Task's test file:
 * `helper run-tests` with its production ports runs the file, runs it again
 * at the Task's `start_sha` bytes in an isolated worktree, and prints both
 * arms' testcase identities in its receipt; the recorder mints the receipt
 * into an engine-run TestRun; settlement's `collectNewTestEvidence` reads the
 * real diff and that fact.
 *
 * The test file's cases are entries of an exported array, a form no
 * source-text grammar knows. So these pin #297's two acceptance cases on the
 * real path: a case the runner executed beyond the baseline counts, and a
 * case it never executed does not. The stub guard stays source text, so the
 * counted case asserts in a form it knows (`assert.throws`).
 *
 * The production baseline arm's own failure arms are pinned over the same
 * repositories: a runner or path it refuses, a workspace it cannot make and a
 * run that throws each come back as a `spawn-failed` run, never a throw, so
 * a finished green run always keeps its receipt.
 */

import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEngineTestRunReceipt } from "../../../src/core/engine-test-run";
import { redThenGreenEra } from "../../../src/core/proof-obligations";
import { createRunTestsHandler, PRODUCTION_RUN_TESTS_PORTS } from "../../../src/handlers/helpers/run-tests";
import { collectNewTestEvidence, realDiffDepsAt } from "../../../src/handlers/helpers/task-local-completion";
import { extractEvidence } from "../../../src/machine/extract-evidence";
import type { Evidence } from "../../../src/machine/types";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { claudeCall } from "../../fixtures/claude-tool-call";
import { task, writeStateFile } from "../../fixtures/contract-status-fixtures";
import { executingGraphFixture, graphFixture, pendingTaskProof, taskFixture } from "../../fixtures/task-lifecycle";
import { mutationManifest } from "../../fixtures/task-mutation";
import { engineRunPolicy } from "../../fixtures/engine-run-policy";

const IMPL = "src/ledger.js";
const TEST = "src/ledger.test.js";
const RUNNER = "scripts/runner.mjs";
const REPORT = ".loom/completion-reports/affected.junit.xml";
const ENGINE_CLI = "/loom/engine/src/cli.ts";
const RUN_TESTS = `bun ${ENGINE_CLI} helper run-tests --files ${TEST}`;

/** Runs each named test file's exported cases (a skipped case is reported, never run) and writes a JUnit report. */
const RUNNER_SOURCE = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const REPORT = ${JSON.stringify(REPORT)};
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const testcases = [];
for (const file of process.argv.slice(2)) {
  const { cases } = await import(pathToFileURL(resolve(file)).href);
  for (const { name, run, skip } of cases) {
    if (skip) { testcases.push({ file, name, outcome: "skipped" }); continue; }
    let outcome = "passed";
    try { run(); } catch { outcome = "failed"; }
    testcases.push({ file, name, outcome });
  }
}
mkdirSync(dirname(REPORT), { recursive: true });
writeFileSync(REPORT, '<testsuites><testsuite name="ledger" tests="' + testcases.length + '">' +
  testcases.map(({ file, name, outcome }) => '<testcase classname="' + escape(file) + '" name="' + escape(name) + '">' +
    (outcome === "failed" ? "<failure/>" : outcome === "skipped" ? "<skipped/>" : "") + "</testcase>").join("") +
  "</testsuite></testsuites>");
process.exit(testcases.some(({ outcome }) => outcome === "failed") ? 1 : 0);
`;

const IMPL_SOURCE = "export function debit(balance, amount) {\n  if (amount <= 0) throw new RangeError();\n  return balance - amount;\n}\n";

const testFile = (...cases: readonly string[]): string => [
  'import assert from "node:assert";',
  'import { debit } from "./ledger.js";',
  'const equal = (actual, expected) => { if (actual !== expected) throw new Error("expected " + expected); };',
  "export const cases = [",
  '  { name: "debits", run: () => equal(debit(10, 3), 7) },',
  ...cases,
  "];",
  "",
].join("\n");

const roots: string[] = [];
const savedStatePath = process.env.LOOM_STATE_PATH;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
});

const git = (root: string, ...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

type Repository = Readonly<{ root: CanonicalRepositoryRoot; base: string; manifestDigest: string }>;

/** The frozen manifest: the repository's own runner over the named files, writing JUnit to `REPORT`. */
const manifest = (cwd = ".") => mutationManifest({
  affectedRunner: { executable: "node", args: [RUNNER, "{files}"], cwd, timeoutMs: 30_000, report: { kind: "required-file", path: REPORT } },
  testFileSuffixes: [".test.js"],
});

/** The frozen affected runner, which a manifest that declares none would be a broken fixture. */
function affectedRunnerOf(frozen: ReturnType<typeof manifest>) {
  if (frozen.affectedRunner === undefined) throw new Error("fixture manifest declares an affected runner");
  return frozen.affectedRunner;
}

/** The base commit holds the implementation and a one-case test file; T1 executes from it, owing new tests. */
function repository(): Repository {
  const directory = canonicalTempDir("loom-baseline-arm-");
  roots.push(directory);
  const parsed = parseCanonicalRepositoryRoot(directory);
  if (!parsed.ok) throw new Error(`fixture root is not canonical: ${directory}`);
  const root = parsed.value;
  git(root, "init", "-q");
  git(root, "config", "user.email", "loom-tests@example.invalid");
  git(root, "config", "user.name", "Loom Tests");
  put(root, ".gitignore", ".loom/\n");
  put(root, "package.json", '{ "type": "module" }\n');
  put(root, RUNNER, RUNNER_SOURCE);
  put(root, IMPL, IMPL_SOURCE);
  put(root, TEST, testFile());
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");

  const frozen = manifest();
  const { proof: _waived, ...declared } = task("T1", 1, [IMPL, TEST]);
  const owing = taskFixture({ ...declared, new_tests_required: true, start_sha: base });
  const graph = executingGraphFixture({ ...graphFixture([owing]), spec_trace_version: 2 }, ["T1"]);
  // The fixture graph freezes the pre-I6 manifest; under this one the Proof is the one its red-then-green era derives.
  const proof = pendingTaskProof([IMPL, TEST], true, redThenGreenEra(frozen));
  writeStateFile(root, JSON.stringify({ ...graph, tasks: graph.tasks.map((stored) => ({ ...stored, proof })), verification_manifest: frozen }));
  return { root, base, manifestDigest: frozen.manifestDigest };
}

/** Run the helper with its production ports; returns its stdout and the engine-run TestRun the recorder mints from it. */
async function runTests(at: Repository): Promise<Readonly<{ stdout: string; minted: Evidence }>> {
  process.env.LOOM_STATE_PATH = join(at.root, ".loom", "active_task_graph.json");
  const printed: string[] = [];
  const handler = createRunTestsHandler({
    ...PRODUCTION_RUN_TESTS_PORTS,
    write: (text) => { printed.push(text); },
    writeDiagnostic: () => undefined,
  });
  expect(await handler("", ["--files", TEST])).toEqual({ kind: "passthrough" });
  const stdout = printed.join("");
  const [minted] = extractEvidence(claudeCall("Bash", { command: RUN_TESTS }, { exit_code: 0, stdout }), () => null, (word) => word === ENGINE_CLI)
    .events.filter((event) => event.kind === "TestRun" && event.origin.kind === "engine-run");
  if (minted === undefined) throw new Error(`no engine run was minted from:\n${stdout}`);
  return { stdout, minted };
}

const settle = (at: Repository, events: readonly Evidence[]) => collectNewTestEvidence(
  [IMPL, TEST],
  { kind: "required" },
  at.base,
  realDiffDepsAt(at.root),
  { events, repositoryRoot: at.root, policy: engineRunPolicy(at.root, at.manifestDigest) },
);

describe("the baseline arm over a real repository (ADR-0118, loom#297)", () => {
  it("counts a case in a form no grammar knows when the runner executed it beyond the baseline run", async () => {
    const at = repository();
    put(at.root, TEST, testFile('  { name: "refuses zero", run: () => assert.throws(() => debit(10, 0)) },'));
    // Without the baseline arm, source text sees no test declaration in the file.
    expect(collectNewTestEvidence([IMPL, TEST], { kind: "required" }, at.base, realDiffDepsAt(at.root), null))
      .toMatchObject({ ok: true, value: { written: false, evidence: "no test declarations found in modified files" } });

    const { stdout, minted } = await runTests(at);
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.testcases).toEqual([{
      file: TEST,
      baselineRevision: at.base,
      baseline: { kind: "observed", testcases: [{ identity: `${TEST}#debits`, outcome: "passed" }] },
      current: {
        kind: "observed",
        testcases: [{ identity: `${TEST}#debits`, outcome: "passed" }, { identity: `${TEST}#refuses zero`, outcome: "passed" }],
      },
    }]);
    // The real workspace is only read: the isolated worktree is gone, and the test file keeps its new bytes.
    expect(git(at.root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
    expect(existsSync(join(at.root, TEST))).toBe(true);

    expect(settle(at, [{ kind: "FileWrite", path: join(at.root, TEST), via: "tool" }, minted])).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: `1 new testcases ran and passed in a trusted run (${TEST}: 1 beyond its baseline run (${TEST}#refuses zero)), 1 assertions`,
      },
    });
  });

  it("does not count a case the runner never executed", async () => {
    const at = repository();
    put(at.root, TEST, testFile('  { name: "later", skip: true, run: () => equal(debit(10, 0), 10) },'));
    const { minted } = await runTests(at);
    expect(settle(at, [minted])).toEqual({
      ok: true,
      value: {
        kind: "not-written",
        written: false,
        evidence: "no test declarations found in modified files outside those a trusted run compared; " +
          `the trusted run compared each with its baseline run and found no new testcase it ran: ${TEST} (1 testcases ran at the baseline, 1 now)`,
      },
    });
  });
});

describe("the production baseline arm never throws: every fault is a run that could not start (ADR-0118)", () => {
  const runArm = PRODUCTION_RUN_TESTS_PORTS.runBaselineArm;

  it("refuses a file outside the runner's cwd before making any workspace", async () => {
    const at = repository();
    expect(await runArm(attemptRootAt(at.root), affectedRunnerOf(manifest("pkg")), TEST, testFile())).toEqual({
      kind: "spawn-failed",
      message: expect.stringContaining(`affectedRunner.cwd pkg does not contain ${TEST}`),
    });
  });

  it("refuses a path that is no repository-relative review path", async () => {
    const at = repository();
    expect(await runArm(attemptRootAt(at.root), affectedRunnerOf(manifest()), "../outside.test.js", testFile())).toEqual({
      kind: "spawn-failed",
      message: expect.stringContaining("traversal"),
    });
  });

  it("returns a workspace it cannot make as spawn-failed, naming the worktree failure", async () => {
    const directory = canonicalTempDir("loom-baseline-arm-no-repository-");
    roots.push(directory);
    const parsed = parseCanonicalRepositoryRoot(directory);
    if (!parsed.ok) throw new Error(`fixture root is not canonical: ${directory}`);
    expect(await runArm(attemptRootAt(parsed.value), affectedRunnerOf(manifest()), TEST, testFile())).toEqual({
      kind: "spawn-failed",
      message: expect.stringMatching(/^worktree-failed: the isolated copy could not be made/),
    });
  });

  it("returns a run that throws as spawn-failed, and leaves no isolated copy behind", async () => {
    const at = repository();
    // The baseline file's parent is a committed file, so writing its bytes into the copy throws.
    const nested = `${IMPL}/inner.test.js`;
    const run = await runArm(attemptRootAt(at.root), affectedRunnerOf(manifest()), nested, testFile());
    expect(run).toMatchObject({ kind: "spawn-failed", message: expect.stringMatching(/EEXIST|ENOTDIR/) });
    expect(git(at.root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
  });
});
