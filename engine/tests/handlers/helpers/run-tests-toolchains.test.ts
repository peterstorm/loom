/**
 * `helper run-tests` in a repository of two toolchains (loom#322, ADR-0207),
 * over injected ports: each named test goes to the runner that owns it, and
 * one receipt carries every runner's report.
 */

import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StopCheckCommand } from "../../../src/core/affected-stop-check-types";
import { parseEngineTestRunReceipt } from "../../../src/core/engine-test-run";
import { runPassesTestFiles } from "../../../src/core/test-files-run-verdict";
import type { FrozenVerificationManifest } from "../../../src/core/verification-manifest";
import { createRunTestsHandler, PRODUCTION_RUN_TESTS_PORTS, type RunTestsPorts } from "../../../src/handlers/helpers/run-tests";
import { redThenGreenEra } from "../../../src/core/proof-obligations";
import { parseRunRoot } from "../../../src/core/report-run-root";
import { parseCanonicalRepositoryRoot } from "../../../src/utils/workspace-digest";
import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { task, writeStateFile } from "../../fixtures/contract-status-fixtures";
import { BUN, MAVEN, mixedManifest, SCRIPTS } from "../../fixtures/second-toolchain";
import { argvOf, CLEAN_EXIT, FAILED_EXIT, observedRun, type RunEnding } from "../../fixtures/stop-check-runners";
import { junitReport, type JunitCase } from "../../fixtures/task-mutation";
import { executingGraphFixture, graphFixture, pendingTaskProof, taskFixture } from "../../fixtures/task-lifecycle";

const JAVA = "src/test/java/a/AlertTest.java";
const SCRIPT = "scripts/find-tests.test.ts";
const START_SHA = "b".repeat(40);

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

type Left = Readonly<{ cases: readonly JunitCase[] | null; ending?: RunEnding }>;
const passed = (file: string, name = "works"): JunitCase => ({ file, name, outcome: "passed" });

/** Run the helper over `files`, each runner leaving what `runners` says under its executable. */
async function run(
  files: readonly string[],
  runners: Readonly<Record<string, Left>>,
  { manifest = mixedManifest(), ports = {} }: Readonly<{ manifest?: FrozenVerificationManifest; ports?: Partial<RunTestsPorts> }> = {},
) {
  const root = parseCanonicalRepositoryRoot(canonicalTempDir("loom-run-tests-toolchains-"));
  if (!root.ok) throw new Error("the fixture root is not canonical");
  temporary.push(root.value);
  const declared = ["src/main/java/a/Alert.java", JAVA, "scripts/find-tests.ts", SCRIPT];
  const { proof: _waived, ...stored } = task("T1", 1, declared);
  const owing = taskFixture({ ...stored, new_tests_required: true, start_sha: START_SHA });
  const graph = executingGraphFixture({ ...graphFixture([owing]), spec_trace_version: 2 }, ["T1"]);
  const proof = pendingTaskProof(declared, true, redThenGreenEra(manifest));
  process.env.LOOM_STATE_PATH = writeStateFile(root.value, JSON.stringify({
    ...graph, tasks: graph.tasks.map((entry) => ({ ...entry, proof })), verification_manifest: manifest,
  }));
  const launches: StopCheckCommand[] = [];
  const reports = new Map<string, Uint8Array>();
  const stdout: string[] = [];
  const stderr: string[] = [];
  let released = 0;
  const result = await createRunTestsHandler({
    write: (text) => { stdout.push(text); },
    writeDiagnostic: (text) => { stderr.push(text); },
    callerRoot: () => ({ ok: true, root: attemptRootAt(root.value) }),
    acquireRunner: () => ({ kind: "acquired", release: () => { released++; return null; } }),
    runCheck: async (command) => {
      launches.push(command);
      expect(released).toBe(0);
      const left = runners[command.executable];
      if (left === undefined) throw new Error(`${command.executable} was not expected to run`);
      const bytes = left.cases === null ? null : junitReport(left.cases);
      if (bytes !== null && command.reportPolicy.kind === "required-file") reports.set(join(root.value, command.reportPolicy.path), bytes);
      return observedRun(command, bytes, { ending: left.ending ?? CLEAN_EXIT, stdoutTail: `${command.executable} said this` });
    },
    readReport: (path) => {
      const bytes = reports.get(path);
      if (bytes === undefined) throw new Error(`no report at ${path}`);
      return bytes;
    },
    sleep: async () => undefined,
    now: () => 0,
    fileAtRevision: () => ({ ok: true, value: null }),
    currentText: () => null,
    runBaselineArm: async () => { throw new Error("no baseline arm was planned"); },
    captureScope: PRODUCTION_RUN_TESTS_PORTS.captureScope,
    ...ports,
  })("", files.flatMap((file) => ["--files", file]));
  const receipt = parseEngineTestRunReceipt(stdout.join(""));
  return { result, launches: launches.map(argvOf), receipt: receipt.ok ? receipt.value : null, stderr: stderr.join(""), root: root.value, released };
}

const passes = ({ receipt, root }: Awaited<ReturnType<typeof run>>, ...files: readonly string[]): boolean =>
  receipt !== null && runPassesTestFiles(receipt, files, root);

describe("run-tests gives each test file to the runner that owns it", () => {
  it("runs the second toolchain's runner over its own test, and nothing else", async () => {
    const ran = await run([SCRIPT], { bun: { cases: [passed(SCRIPT)] } });
    expect(ran.result).toEqual({ kind: "passthrough" });
    expect(ran.launches).toEqual([["bun", "test", SCRIPT]]);
    expect(ran.receipt).toMatchObject({ files: [SCRIPT], exit: 0, scope: { kind: "steady" } });
    expect(passes(ran, SCRIPT)).toBe(true);
  });

  it("proves a mixed Task with one receipt of both runners' reports, under one lock", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: { cases: [passed("a.AlertTest")] }, bun: { cases: [passed(SCRIPT), passed(SCRIPT, "twice")] } });
    expect(ran.launches).toEqual([["mvn", "test", JAVA], ["bun", "test", SCRIPT]]);
    expect(ran.released).toBe(1);
    expect(ran.receipt).toMatchObject({ files: [JAVA, SCRIPT], exit: 0, report: { source: "junit-xml", total: 3, failed: 0 } });
    expect(passes(ran, JAVA, SCRIPT)).toBe(true);
    expect(ran.stderr).toContain("run-tests: mvn over src/test/java/a/AlertTest.java\n");
    expect(ran.stderr).toContain("bun said this");
  });

  it("is no pass of either file when one runner fails, and carries that runner's exit", async () => {
    const failing = await run([JAVA, SCRIPT], {
      mvn: { cases: [passed("a.AlertTest")] },
      bun: { cases: [{ file: SCRIPT, name: "works", outcome: "failed" }], ending: { ...FAILED_EXIT, exitCode: 7 } },
    });
    expect(failing.receipt).toMatchObject({ exit: 7, report: { total: 2, failed: 1 } });
    expect([passes(failing, JAVA), passes(failing, SCRIPT)]).toEqual([false, false]);
  });

  it("records a crashed runner's files as red beside the other runner's report", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: { cases: [passed("a.AlertTest")] }, bun: { cases: null, ending: FAILED_EXIT } });
    expect(ran.receipt).toMatchObject({ exit: 1, report: { total: 2, failed: 1, files: { results: [{ file: JAVA }, { file: SCRIPT, collectionError: true }] } } });
  });

  it("leaves the receipt without a report when one runner exits 0 and left none", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: { cases: [passed("a.AlertTest")] }, bun: { cases: null } });
    expect(ran.receipt).toMatchObject({ exit: 0, report: null });
    expect(ran.stderr).toContain("the runner wrote no report");
  });

  it("prints no receipt when one runner did not finish, naming it", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: { cases: [passed("a.AlertTest")] }, bun: { cases: null, ending: { exitCode: null, timedOut: true, signal: null } } });
    expect(ran.result).toEqual({ kind: "error", message: `run-tests: bun over ${SCRIPT}: the runner timed out; a partial run proves nothing` });
    expect(ran.receipt).toBeNull();
    expect(ran.released).toBe(1);
  });

  it("does not let a runner prove a test another toolchain owns", async () => {
    const ran = await run([JAVA], { mvn: { cases: [passed("a.AlertTest"), passed(SCRIPT)] } });
    expect(ran.receipt).toMatchObject({ report: { total: 1 } });
    expect([passes(ran, JAVA), passes(ran, SCRIPT)]).toEqual([true, false]);
  });

  it("reads a report relative to its runner's cwd", async () => {
    const manifest = mixedManifest({ toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, cwd: "scripts" } }] });
    const ran = await run([SCRIPT], { bun: { cases: [passed("find-tests.test.ts")] } }, { manifest });
    expect(ran.launches).toEqual([["bun", "test", "find-tests.test.ts"]]);
    expect(ran.receipt).toMatchObject({ report: { files: { results: [{ file: SCRIPT }] } } });
  });

  it("refuses a test file no toolchain owns, running nothing", async () => {
    const ran = await run([JAVA, "web/a.test.ts"], {});
    expect(ran.result).toMatchObject({ kind: "error", message: expect.stringContaining("web/a.test.ts is not a test file under the frozen test-file suffixes") });
    expect(ran.launches).toEqual([]);
  });

  it("runs each file's baseline arm with the runner that owns it, and compares it with that runner's report", async () => {
    const arms: (readonly [string, string])[] = [];
    const isolated = parseRunRoot("/tmp/loom-isolated-worktree");
    if (!isolated.ok) throw new Error(isolated.error);
    const ran = await run([JAVA, SCRIPT], { mvn: { cases: [passed("a.AlertTest")] }, bun: { cases: [passed(SCRIPT), passed(SCRIPT, "new")] } }, {
      ports: {
        fileAtRevision: () => ({ ok: true, value: "// before\n" }),
        currentText: () => "// now\n",
        runBaselineArm: async (_root, runner, file) => {
          arms.push([runner.executable, file]);
          const reported = file === JAVA ? "a.AlertTest" : file;
          return { kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes: junitReport([passed(reported)]), runRoot: isolated.value } };
        },
      },
    });
    expect(arms).toEqual([[MAVEN.executable, JAVA], [BUN.executable, SCRIPT]]);
    expect(ran.receipt?.testcases?.map(({ file, current }) => [file, current.kind === "observed" ? current.testcases.length : current.reason]))
      .toEqual([[JAVA, 1], [SCRIPT, 2]]);
  });
});
