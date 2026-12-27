/**
 * `helper run-tests` as a shell (loom#198), over injected ports: a fake
 * runner, a fixed repository root, a runner lock and a clock, so each branch
 * it owns is pinned without a real runner:
 * - the command line: no `--files`, an unknown argument, an absolute or
 *   traversing path, or a repeated file is an error, and nothing runs;
 * - a TaskGraph whose manifest has no affectedRunner is an error;
 * - a finished run prints the summary, then the receipt as the last line,
 *   with the runner's output on stderr; the receipt round-trips, binds the
 *   canonical root and the frozen manifest, and carries the report;
 * - a runner that exits non-zero without a report yields a runner-crash
 *   receipt; one that exits 0 without one yields a receipt with no report;
 * - a timeout or a kill prints no receipt;
 * - a held lock is waited for, within the bound, and released after the run;
 * - the baseline arm (ADR-0118): a green run of a file the one executing Task
 *   owing new tests changed since its start_sha runs that file again at its
 *   start_sha bytes, and the receipt carries both arms' identities; a red
 *   run, a run with no report, a created or unchanged file and a Task that
 *   owes no new tests run none, and a baseline that cannot be read or run is
 *   recorded unobserved, with why on stderr.
 */

import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEngineTestRunReceipt } from "../../../src/core/engine-test-run";
import { REPORT_REMEDY } from "../../../src/core/missing-report";
import { isRecord } from "../../../src/core/plain-record";
import type { StopCheckCommand } from "../../../src/core/affected-stop-check-types";
import { createRunTestsHandler, PRODUCTION_RUN_TESTS_PORTS, RUNNER_LOCK_WAIT_MS, type RunTestsPorts } from "../../../src/handlers/helpers/run-tests";
import type { CompletionCheckRunnerResult } from "../../../src/orchestration/completion-check-runner";
import type { HookResult } from "../../../src/types";
import { parseCanonicalRepositoryRoot, type CanonicalRepositoryRoot } from "../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { stateFileJson, task, writeStateFile } from "../../fixtures/contract-status-fixtures";
import { AFFECTED_REPORT, affectedArgv, argvOf, observedRun, parsedRun } from "../../fixtures/stop-check-runners";
import { junitReport, mutationManifest, type MutationManifestOverrides } from "../../fixtures/task-mutation";
import { executingGraphFixture, graphFixture, pendingTaskProof, taskFixture } from "../../fixtures/task-lifecycle";
import { redThenGreenEra } from "../../../src/core/proof-obligations";
import type { MatrixTestRun } from "../../../src/core/owner-verification/types";
import { parseRunRoot } from "../../../src/core/report-run-root";
import { copyFileSync, readFileSync, unlinkSync } from "node:fs";
import { armImplementationAttestation } from "../../../src/core/implementation-lifecycle";
import { captureDeclaredArtifactBaseline } from "../../../src/utils/declared-artifact-snapshot";
import { engineRunTestEvidence, POPULATION_ADOPTION, testEvidencePolicyOf } from "../../../src/core/test-evidence-authority";
import { admitsTestRun } from "../../../src/core/test-evidence-policy";
import { resolveTestEvidence } from "../../../src/core/implementation-evidence";
import { extractEvidence } from "../../../src/machine/extract-evidence";
import { claudeCall } from "../../fixtures/claude-tool-call";
import { StateManager } from "../../../src/state-manager";
import type { Evidence } from "../../../src/machine/types";
import type { RunScope } from "../../../src/core/run-scope";

const IMPL = "src/ledger.ts";
const TEST = "src/ledger.test.ts";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  }
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
});

type Workspace = Readonly<{ root: CanonicalRepositoryRoot; statePath: string; manifestDigest: string }>;

function workspace(manifest: MutationManifestOverrides = {}, graph: (frozen: ReturnType<typeof mutationManifest>) => unknown = ownsNoNewTests): Workspace {
  const directory = canonicalTempDir("loom-run-tests-helper-");
  temporary.push(directory);
  const parsed = parseCanonicalRepositoryRoot(directory);
  if (!parsed.ok) throw new Error(`fixture root is not canonical: ${directory}`);
  const root = parsed.value;
  mkdirSync(dirname(join(root, TEST)), { recursive: true });
  writeFileSync(join(root, TEST), "// the Task's test\n");
  const frozen = mutationManifest(manifest);
  const statePath = writeStateFile(root, JSON.stringify(graph(frozen)));
  return { root, statePath, manifestDigest: frozen.manifestDigest };
}

/** A pending Task that owes no new tests: no run of its files gets a baseline arm. */
function ownsNoNewTests(frozen: ReturnType<typeof mutationManifest>): unknown {
  const raw: unknown = JSON.parse(stateFileJson([taskFixture(task("T1", 1, [IMPL, TEST]))]));
  if (!isRecord(raw)) throw new Error("a State File is a JSON object");
  return { ...raw, verification_manifest: frozen };
}

const START_SHA = "b".repeat(40);

/** One executing Task that declares the test file, owes new tests and records a start_sha. */
function owesNewTests(frozen: ReturnType<typeof mutationManifest>): unknown {
  const { proof: _waived, ...declared } = task("T1", 1, [IMPL, TEST]);
  const owing = taskFixture({ ...declared, new_tests_required: true, start_sha: START_SHA });
  const graph = executingGraphFixture({ ...graphFixture([owing]), spec_trace_version: 2 }, ["T1"]);
  // The fixture graph freezes the pre-I6 manifest; under this one the Proof is the one its red-then-green era derives.
  const proof = pendingTaskProof([IMPL, TEST], true, redThenGreenEra(frozen));
  return { ...graph, tasks: graph.tasks.map((stored) => ({ ...stored, proof })), verification_manifest: frozen };
}

type Ran = Readonly<{ result: HookResult; stdout: string; stderr: string; launches: readonly StopCheckCommand[]; released: number }>;

type FakeRun = Readonly<{ bytes: Uint8Array | null; ending?: Parameters<typeof observedRun>[2] }>;

const RED = junitReport([{ file: TEST, name: "debits", outcome: "failed" }]);

async function helper(
  at: Workspace,
  args: readonly string[] = ["--files", TEST],
  run: FakeRun = { bytes: RED, ending: { ending: { exitCode: 1, timedOut: false, signal: null }, stdoutTail: "1 failing" } },
  overrides: Partial<RunTestsPorts> = {},
): Promise<Ran> {
  process.env.LOOM_STATE_PATH = at.statePath;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const launches: StopCheckCommand[] = [];
  const reports = new Map<string, Uint8Array>();
  let released = 0;
  const handler = createRunTestsHandler({
    write: (text) => { stdout.push(text); },
    writeDiagnostic: (text) => { stderr.push(text); },
    callerRoot: () => ({ ok: true, root: attemptRootAt(at.root) }),
    acquireRunner: () => ({ kind: "acquired", release: () => { released++; return null; } }),
    runCheck: async (command): Promise<CompletionCheckRunnerResult> => {
      launches.push(command);
      if (run.bytes !== null) reports.set(join(at.root, AFFECTED_REPORT), run.bytes);
      return observedRun(command, run.bytes, run.ending);
    },
    readReport: (path) => {
      const bytes = reports.get(path);
      if (bytes === undefined) throw new Error(`no report at ${path}`);
      return bytes;
    },
    sleep: async () => undefined,
    now: () => 0,
    fileAtRevision: () => { throw new Error("no baseline arm was planned"); },
    currentText: () => { throw new Error("no baseline arm was planned"); },
    runBaselineArm: async () => { throw new Error("no baseline arm was planned"); },
    // The workspace is real, so the scope is captured as production captures it.
    captureScope: PRODUCTION_RUN_TESTS_PORTS.captureScope,
    ...overrides,
  });
  return { result: await handler("", [...args]), stdout: stdout.join(""), stderr: stderr.join(""), launches, released };
}

describe("helper run-tests: what it refuses", () => {
  it.each<[string, readonly string[], RegExp]>([
    ["no --files", [], /requires --files/],
    ["an unknown argument", ["--files", TEST, "--force"], /unknown or unconsumed argument\(s\): --force/],
    ["an absolute path", ["--files", "/etc/passwd"], /repository-relative/],
    ["a traversing path", ["--files", "../outside.test.ts"], /traversal/],
    ["a repeated file", ["--files", TEST, "--files", TEST], /more than once/],
  ])("refuses %s, running nothing", async (_label, args, message) => {
    const { result, stdout, launches } = await helper(workspace(), args);
    expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(message) });
    expect(stdout).toBe("");
    expect(launches).toEqual([]);
  });

  it("refuses a TaskGraph whose frozen manifest has no affectedRunner", async () => {
    const { result, launches } = await helper(workspace({ affectedRunner: undefined }));
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("declares no affectedRunner") });
    expect(launches).toEqual([]);
  });
});

describe("helper run-tests: a finished run", () => {
  it("runs the frozen runner over the named files and prints the receipt last, the runner's output on stderr", async () => {
    const at = workspace();
    const { result, stdout, stderr, launches, released } = await helper(at);
    expect(result).toEqual({ kind: "passthrough" });
    expect(launches.map(argvOf)).toEqual([affectedArgv(TEST)]);
    expect(stderr).toContain("1 failing");
    expect(stdout).not.toContain("1 failing");
    const lines = stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^run-tests: exit 1 — 1 tests, 1 failed \(junit-xml\) over 1 file\(s\)$/);
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt).toMatchObject({ ok: true, value: { repositoryRoot: at.root, manifestDigest: at.manifestDigest, files: [TEST], exit: 1 } });
    expect(receipt.ok && receipt.value.report).toMatchObject({ source: "junit-xml", failed: 1 });
    expect(released).toBe(1);
  });

  it("a runner that exits non-zero without a report yields a runner-crash receipt", async () => {
    const { stdout } = await helper(workspace(), undefined, { bytes: null, ending: { ending: { exitCode: 2, timedOut: false, signal: null } } });
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.report).toMatchObject({ source: "runner-crash", total: 1, failed: 1 });
  });

  it("a runner that exits 0 without a report yields a receipt with no report, and stderr names the path it must write", async () => {
    const { stdout, stderr } = await helper(workspace(), undefined, { bytes: null });
    expect(parseEngineTestRunReceipt(stdout)).toMatchObject({ ok: true, value: { exit: 0, report: null } });
    expect(stderr).toContain(`run-tests: the runner wrote no report: no new report is at ${AFFECTED_REPORT}; `);
    expect(stderr).toContain(`${REPORT_REMEDY}\n`);
  });

  it.each<[string, object, string]>([
    ["cannot be read", { kind: "unreadable", path: AFFECTED_REPORT, message: "EACCES" }, "run-tests: the runner's report could not be read: EACCES"],
    ["was never asked for", { kind: "not-required" }, "run-tests: the runner was asked for no report; a run without its report proves nothing"],
  ])("a run whose report %s is refused, with no receipt", async (_label, report, message) => {
    const { result, stdout } = await helper(workspace(), undefined, undefined, {
      runCheck: async (command) => parsedRun({
        checkId: command.checkId, scope: "wave", outcome: { kind: "observed", exitCode: 0, timedOut: false, signal: null, report },
      }),
    });
    expect(result).toEqual({ kind: "error", message });
    expect(stdout).toBe("");
  });

  it("a report that is not well-formed XML is named on stderr, defect and place, and the run counts as having no readable report", async () => {
    const malformed = new TextEncoder().encode(
      `<testsuite tests="1">\n<testcase classname="${TEST}" name="debits"><system-out>￿</system-out></testcase>\n</testsuite>`,
    );
    const { result, stdout, stderr } = await helper(workspace(), undefined, { bytes: malformed });
    expect(result).toEqual({ kind: "passthrough" });
    expect(stderr).toContain("run-tests: the runner's report is not well-formed XML: U+FFFF at line 2, column ");
    expect(stderr).toContain("is not an XML 1.0 character; the run counts as having no readable report\n");
    expect(stdout).toContain("no readable report");
    expect(parseEngineTestRunReceipt(stdout)).toMatchObject({ ok: true, value: { exit: 0, report: null } });
  });

  it("a report that is not well-formed XML from a runner that exited non-zero counts as a runner crash, and says why", async () => {
    const malformed = new TextEncoder().encode('<testsuite tests="1"><testcase name="a\u0001"/></testsuite>');
    const { stdout, stderr } = await helper(workspace(), undefined, {
      bytes: malformed,
      ending: { ending: { exitCode: 1, timedOut: false, signal: null } },
    });
    expect(stderr).toContain(
      "run-tests: the runner's report is not well-formed XML: U+0001 at line 1, column 39 is not an XML 1.0 character; " +
      "the run counts as a runner crash\n",
    );
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.report).toMatchObject({ source: "runner-crash" });
  });

  it("a report it summarizes adds no report notice on stderr", async () => {
    const { stderr } = await helper(workspace());
    expect(stderr).not.toContain("the runner's report");
  });

  it("a report rewritten after the runner produced it prints no receipt: it is never a crash red", async () => {
    const { result, stdout } = await helper(workspace(), undefined, {
      bytes: RED,
      ending: { ending: { exitCode: 1, timedOut: false, signal: null }, digestOf: new TextEncoder().encode("other bytes") },
    });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("changed after the runner produced it") });
    expect(stdout).toBe("");
  });

  it("a report the runner wrote but that cannot be read back prints no receipt", async () => {
    const { result, stdout } = await helper(workspace(), undefined, undefined, {
      readReport: () => { throw new Error("EACCES"); },
    });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("could not be read back: EACCES") });
    expect(stdout).toBe("");
  });
});

describe("helper run-tests: a run that did not finish proves nothing", () => {
  it.each<[string, FakeRun, RegExp]>([
    ["a timeout", { bytes: RED, ending: { ending: { exitCode: null, timedOut: true, signal: null } } }, /timed out/],
    ["a kill", { bytes: RED, ending: { ending: { exitCode: null, timedOut: false, signal: "SIGKILL" } } }, /killed by SIGKILL/],
  ])("prints no receipt after %s", async (_label, run, message) => {
    const { result, stdout, released } = await helper(workspace(), undefined, run);
    expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(message) });
    expect(stdout).toBe("");
    expect(released).toBe(1);
  });
});

describe("helper run-tests: the runner lock", () => {
  it("waits for a held lock and runs once it is free", async () => {
    let attempts = 0;
    const { result, launches } = await helper(workspace(), undefined, undefined, {
      acquireRunner: () => (++attempts < 3 ? { kind: "held", reason: "a stop check holds it" } : { kind: "acquired", release: () => null }),
    });
    expect(result).toEqual({ kind: "passthrough" });
    expect(attempts).toBe(3);
    expect(launches).toHaveLength(1);
  });

  it("gives up once the lock stays held past the bound, running nothing", async () => {
    let clock = 0;
    const { result, launches } = await helper(workspace(), undefined, undefined, {
      acquireRunner: () => ({ kind: "held", reason: "a stop check holds it" }),
      now: () => clock,
      sleep: async () => { clock += RUNNER_LOCK_WAIT_MS; },
    });
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining("runner lock stayed held") });
    expect(launches).toEqual([]);
  });
});

describe("helper run-tests: only the frozen classification's test files", () => {
  it("refuses a source file, naming it, and runs nothing (loom#198, Cause 3)", async () => {
    const { result, launches } = await helper(workspace(), ["--files", TEST, "--files", IMPL]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(`${IMPL} is not a test file`) });
    expect(launches).toEqual([]);
  });

  it("names every source file in one refusal", async () => {
    const { result, launches } = await helper(workspace(), ["--files", IMPL, "--files", "src/other.ts"]);
    expect(result).toMatchObject({ kind: "error", message: expect.stringContaining(`${IMPL}, src/other.ts are not a test file`) });
    expect(launches).toEqual([]);
  });
});

describe("helper run-tests: the baseline arm (ADR-0118)", () => {
  const GREEN = junitReport([{ file: TEST, name: "debits", outcome: "passed" }, { file: TEST, name: "credits", outcome: "passed" }]);
  const GREEN_RUN: FakeRun = { bytes: GREEN, ending: { ending: { exitCode: 0, timedOut: false, signal: null } } };
  const BASELINE_TEXT = "// the test as it was at the start\n";

  /** The receipt on stdout compared no file: it carries no `testcases` at all. */
  const comparedNothing = (stdout: string): void => {
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok).toBe(true);
    expect(receipt.ok && receipt.value).not.toHaveProperty("testcases");
  };

  type Arm = Readonly<{ root: string; file: string; text: string }>;

  /** Ports that read the file at the start_sha as `atRevision` says and run its arm once, recording the call. */
  function baselinePorts(arms: Arm[], atRevision: string | null, run?: MatrixTestRun): Partial<RunTestsPorts> {
    return {
      fileAtRevision: (_root, revision, file) => {
        expect([revision, file]).toEqual([START_SHA, TEST]);
        return { ok: true, value: atRevision };
      },
      currentText: () => "// the test now\n",
      runBaselineArm: async (root, _runner, file, text) => {
        arms.push({ root, file, text });
        if (run !== undefined) return run;
        const worktree = parseRunRoot("/tmp/loom-isolated-worktree");
        if (!worktree.ok) throw new Error(worktree.error);
        return {
          kind: "exited",
          exitCode: 0,
          signal: null,
          report: { kind: "produced", bytes: junitReport([{ file: TEST, name: "debits", outcome: "passed" }]), runRoot: worktree.value },
        };
      },
    };
  }

  it("runs a passed file the executing Task changed once more at its start_sha bytes, and the receipt carries both arms", async () => {
    const at = workspace({}, owesNewTests);
    const arms: Arm[] = [];
    const { result, stdout, stderr } = await helper(at, undefined, GREEN_RUN, baselinePorts(arms, BASELINE_TEXT));
    expect(result).toEqual({ kind: "passthrough" });
    expect(arms).toEqual([{ root: at.root, file: TEST, text: BASELINE_TEXT }]);
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.testcases).toEqual([{
      file: TEST,
      baselineRevision: START_SHA,
      baseline: { kind: "observed", testcases: [{ identity: `${TEST}#debits`, outcome: "passed" }] },
      current: {
        kind: "observed",
        testcases: [{ identity: `${TEST}#debits`, outcome: "passed" }, { identity: `${TEST}#credits`, outcome: "passed" }],
      },
    }]);
    expect(stdout).toContain("1 compared with their baseline run");
    expect(stderr).toContain(`${TEST} against its baseline at ${START_SHA}: 1 testcases then, 2 testcases now`);
  });

  it("runs no baseline arm for a red run: it proves nothing to compare", async () => {
    const arms: Arm[] = [];
    const { stdout } = await helper(workspace({}, owesNewTests), undefined, undefined, baselinePorts(arms, BASELINE_TEXT));
    expect(arms).toEqual([]);
    comparedNothing(stdout);
  });

  it("runs no baseline arm for a file absent at the start_sha: the created-file rule decides it", async () => {
    const arms: Arm[] = [];
    const { stdout } = await helper(workspace({}, owesNewTests), undefined, GREEN_RUN, baselinePorts(arms, null));
    expect(arms).toEqual([]);
    comparedNothing(stdout);
  });

  it("runs no baseline arm for a file unchanged since the start_sha", async () => {
    const arms: Arm[] = [];
    const { stdout } = await helper(workspace({}, owesNewTests), undefined, GREEN_RUN, baselinePorts(arms, "// the test now\n"));
    expect(arms).toEqual([]);
    comparedNothing(stdout);
  });

  it("runs no baseline arm for a Task that owes no new tests", async () => {
    const { result, stdout } = await helper(workspace(), undefined, GREEN_RUN);
    expect(result).toEqual({ kind: "passthrough" });
    comparedNothing(stdout);
  });

  it("runs no baseline arm for a green run that left no report: it passed no file, so the current arm is never unread", async () => {
    const arms: Arm[] = [];
    const { result, stdout } = await helper(workspace({}, owesNewTests), undefined, { bytes: null }, baselinePorts(arms, BASELINE_TEXT));
    expect(result).toEqual({ kind: "passthrough" });
    expect(arms).toEqual([]);
    expect(parseEngineTestRunReceipt(stdout)).toMatchObject({ ok: true, value: { exit: 0, report: null } });
    comparedNothing(stdout);
  });

  it("records a baseline arm that could not run as unobserved, names why on stderr, and still prints the receipt", async () => {
    const arms: Arm[] = [];
    const { result, stdout, stderr } = await helper(
      workspace({}, owesNewTests),
      undefined,
      GREEN_RUN,
      baselinePorts(arms, BASELINE_TEXT, { kind: "spawn-failed", message: "worktree-failed: no space left" }),
    );
    expect(result).toEqual({ kind: "passthrough" });
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.testcases?.[0]?.baseline).toEqual({ kind: "unobserved", reason: "run-failed" });
    expect(stderr).toContain(`the baseline arm of ${TEST} at ${START_SHA} did not finish: it could not run: worktree-failed: no space left`);
  });

  it.each<[string, MatrixTestRun, string]>([
    ["timed out", { kind: "timed-out", elapsedMs: 30_000 }, "it exceeded its time limit after 30000 ms"],
    ["was killed", { kind: "exited", exitCode: null, signal: "SIGTERM", report: { kind: "missing" } }, "it was killed by SIGTERM"],
    ["left no report", { kind: "exited", exitCode: 0, signal: null, report: { kind: "missing" } }, "it wrote no report"],
  ])("names on stderr a baseline arm that %s, recording it run-failed", async (_label, run, cause) => {
    const { stdout, stderr } = await helper(workspace({}, owesNewTests), undefined, GREEN_RUN, baselinePorts([], BASELINE_TEXT, run));
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.testcases?.[0]?.baseline).toEqual({ kind: "unobserved", reason: "run-failed" });
    expect(stderr).toContain(`did not finish: ${cause}`);
  });

  it("records baseline bytes that cannot be read as an unobserved arm, running nothing", async () => {
    const arms: Arm[] = [];
    const { stdout, stderr } = await helper(workspace({}, owesNewTests), undefined, GREEN_RUN, {
      ...baselinePorts(arms, BASELINE_TEXT),
      fileAtRevision: () => ({ ok: false, error: "bad object" }),
    });
    expect(arms).toEqual([]);
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.testcases?.[0]?.baseline).toEqual({ kind: "unobserved", reason: "run-failed" });
    expect(stderr).toContain("cannot be read: bad object");
  });
});

describe("helper run-tests: the Run Scope (ADR-0127, loom#323)", () => {
  const ORIGINAL = "export const debit = (balance, amount) => balance - amount;\n";
  const GREEN = junitReport([{ file: TEST, name: "debits", outcome: "passed" }]);
  const GREEN_RUN: FakeRun = { bytes: GREEN, ending: { ending: { exitCode: 0, timedOut: false, signal: null } } };
  const RED_RUN: FakeRun = { bytes: RED, ending: { ending: { exitCode: 1, timedOut: false, signal: null } } };
  const ENGINE_CLI = "/loom/engine/src/cli.ts";
  const RUN_TESTS = `bun ${ENGINE_CLI} helper run-tests --files ${TEST}`;

  /**
   * A workspace whose T1 is executing with its attempt baseline captured over
   * the real bytes of its declared files: armed for attestation when
   * `attesting`, implementing otherwise.
   */
  function liveAttempt(attesting: boolean): Workspace {
    const directory = canonicalTempDir("loom-run-tests-scope-");
    temporary.push(directory);
    const parsed = parseCanonicalRepositoryRoot(directory);
    if (!parsed.ok) throw new Error(`fixture root is not canonical: ${directory}`);
    const root = parsed.value;
    mkdirSync(dirname(join(root, TEST)), { recursive: true });
    writeFileSync(join(root, IMPL), ORIGINAL);
    writeFileSync(join(root, TEST), "// the Task's test\n");
    const frozen = mutationManifest();
    const declared = taskFixture(task("T1", 1, [IMPL, TEST]));
    const armed = armImplementationAttestation(declared, { executing: false });
    if (attesting && !armed.ok) throw new Error(`fixture Task cannot be armed: ${armed.error.kind}`);
    const subject = attesting && armed.ok ? armed.value.task : declared;
    const graph = executingGraphFixture(
      { ...graphFixture([subject]), spec_trace_version: 2 },
      ["T1"],
      undefined,
      (scope) => captureDeclaredArtifactBaseline(root, scope),
    );
    const statePath = writeStateFile(root, JSON.stringify({ ...graph, verification_manifest: frozen }));
    return { root, statePath, manifestDigest: frozen.manifestDigest };
  }

  /** The engine-run TestRun the recorder mints from one helper call's stdout. */
  function minted(stdout: string): Extract<Evidence, { kind: "TestRun" }> {
    const run = extractEvidence(claudeCall("Bash", { command: RUN_TESTS }, { exit_code: 0, stdout }), () => null, (word) => word === ENGINE_CLI)
      .find((event) => event.kind === "TestRun" && event.origin.kind === "engine-run");
    if (run?.kind !== "TestRun") throw new Error(`no engine run was minted from:\n${stdout}`);
    return run;
  }

  /** The Run Scope an engine run's origin carries. */
  function scopeOf(run: Extract<Evidence, { kind: "TestRun" }>): RunScope {
    if (run.origin.kind !== "engine-run") throw new Error("an engine run's origin carries its scope");
    return run.origin.scope;
  }

  /** A scope capture that throws on the calls `failing` names (1-based), and captures for real otherwise. */
  function capturesFailingOn(...failing: readonly number[]): RunTestsPorts["captureScope"] {
    let calls = 0;
    return (root, artifacts) => {
      calls += 1;
      if (failing.includes(calls)) throw new Error(`EACCES on capture ${calls}`);
      return PRODUCTION_RUN_TESTS_PORTS.captureScope(root, artifacts);
    };
  }

  /** The admission policy settlement applies to T1 of the State File at `at`. */
  function policyAt(at: Workspace) {
    const graph = new StateManager(at.statePath).load();
    const t1 = graph.tasks.find((candidate) => candidate.id === "T1");
    const mode = engineRunTestEvidence(graph.verification_manifest, POPULATION_ADOPTION);
    if (t1 === undefined || !mode.ok) throw new Error("fixture graph must hold T1 under an engine runner");
    return testEvidencePolicyOf(mode.value, at.root, t1);
  }

  it("records a steady scope over every live attempt's declared bytes when nothing moved", async () => {
    const at = liveAttempt(true);
    const { stdout, stderr } = await helper(at, undefined, GREEN_RUN);
    const receipt = parseEngineTestRunReceipt(stdout);
    expect(receipt.ok && receipt.value.scope).toMatchObject({ kind: "steady", artifacts: [{ artifact: IMPL }, { artifact: TEST }] });
    expect(stderr).not.toContain("is no evidence for");
  });

  it("loom#323: refuses the red over a deleted scope file and admits the green over its restored bytes", async () => {
    const at = liveAttempt(true);
    const aside = join(at.root, "impl.aside");
    // The exact sequence: copy the file away, delete it, run-tests, restore it, run-tests.
    copyFileSync(join(at.root, IMPL), aside);
    unlinkSync(join(at.root, IMPL));
    const red = await helper(at, undefined, RED_RUN);
    copyFileSync(aside, join(at.root, IMPL));
    expect(readFileSync(join(at.root, IMPL), "utf-8")).toBe(ORIGINAL);
    const green = await helper(at, undefined, GREEN_RUN);

    const policy = policyAt(at);
    const [redRun, greenRun] = [minted(red.stdout), minted(green.stdout)];
    expect(scopeOf(redRun)).toMatchObject({ kind: "steady", artifacts: expect.arrayContaining([{ artifact: IMPL, snapshot: { kind: "missing" } }]) });
    expect(admitsTestRun(policy, redRun)).toBe(false);
    expect(admitsTestRun(policy, greenRun)).toBe(true);
    expect(resolveTestEvidence([redRun, greenRun], policy, "", false).result).toEqual({ verdict: "trusted-pass" });
    // The helper says so at the red, before the Agent reports it.
    expect(red.stderr).toContain(`this run is no evidence for attesting Task T1: ${IMPL} differs from its attempt baseline`);
    expect(green.stderr).not.toContain("is no evidence for");
  });

  it("records a moved scope when a declared file changes while the runner runs, and the run counts for no attesting attempt", async () => {
    const at = liveAttempt(true);
    const { stdout, stderr } = await helper(at, undefined, GREEN_RUN, {
      runCheck: async (command) => {
        // Something rewrites the file while the runner runs: which bytes the run saw is unknowable.
        writeFileSync(join(at.root, IMPL), "export const debit = () => 0;\n");
        return observedRun(command, GREEN, GREEN_RUN.ending);
      },
      readReport: () => GREEN,
    });
    const run = minted(stdout);
    const scope = scopeOf(run);
    expect(scope).toMatchObject({ kind: "moved", artifacts: [IMPL] });
    // Every other live artifact held still, and is shown at its bytes; the moved one is not.
    expect(scope.kind === "moved" && scope.held.map(({ artifact }) => artifact)).not.toContain(IMPL);
    expect(admitsTestRun(policyAt(at), run)).toBe(false);
    expect(stderr).toContain("is no evidence for attesting Task T1");
  });

  it("records an unobserved scope, with why, when the scope cannot be captured: the run still prints its receipt", async () => {
    const at = liveAttempt(true);
    const { result, stdout } = await helper(at, undefined, GREEN_RUN, {
      captureScope: () => { throw new Error("EACCES"); },
    });
    expect(result).toEqual({ kind: "passthrough" });
    expect(scopeOf(minted(stdout))).toEqual({ kind: "unobserved", reason: "the attempt scope could not be captured: EACCES" });
  });

  it.each([
    ["the capture after the run fails, the one before succeeded", [2], "EACCES on capture 2"],
    ["the capture before the run fails, the one after succeeds", [1], "EACCES on capture 1"],
    ["both captures fail: the first failure is named", [1, 2], "EACCES on capture 1"],
  ])("records an unobserved scope when %s, and the run counts for no attesting Task (pr-test-analyzer-3)", async (_label, failing, cause) => {
    const at = liveAttempt(true);
    const { stdout } = await helper(at, undefined, GREEN_RUN, { captureScope: capturesFailingOn(...failing) });
    const run = minted(stdout);
    expect(scopeOf(run)).toEqual({ kind: "unobserved", reason: `the attempt scope could not be captured: ${cause}` });
    expect(admitsTestRun(policyAt(at), run)).toBe(false);
  });

  it("names an unobserved scope's reason on stderr, with its own notice, never a false list of differing files (silent-failure-hunter-1)", async () => {
    const at = liveAttempt(true);
    const { stderr } = await helper(at, undefined, GREEN_RUN, { captureScope: capturesFailingOn(2) });
    expect(stderr).toContain("run-tests: this run's scope bytes were not observed (the attempt scope could not be captured: EACCES on capture 2)");
    expect(stderr).toContain("no evidence for attesting Task T1");
    expect(stderr).not.toContain("differ");
  });

  it("names an unobserved scope to an implementing Task too: its red cannot count as the I6 red", async () => {
    const at = liveAttempt(false);
    const { stderr } = await helper(at, undefined, RED_RUN, { captureScope: capturesFailingOn(1) });
    expect(stderr).toContain("this run's scope bytes were not observed (the attempt scope could not be captured: EACCES on capture 1)");
    expect(stderr).toContain("cannot count as an implementing Task's I6 red");
    expect(stderr).not.toContain("attesting Task");
  });

  it("binds an implementing attempt's red to its implementation as the attempt began", async () => {
    const at = liveAttempt(false);
    unlinkSync(join(at.root, IMPL));
    const { stdout, stderr } = await helper(at, undefined, RED_RUN);
    const run = minted(stdout);
    const policy = policyAt(at);
    // Admitted (a red over moved code is not a lie about the test result) but never this Task's I6 red.
    expect(admitsTestRun(policy, run)).toBe(true);
    expect(policy.kind === "engine-run" && policy.attempt.kind).toBe("implementing");
    expect(stderr).not.toContain("is no evidence for");
  });
});
