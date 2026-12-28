/**
 * `helper run-tests` in a repository of two toolchains (loom#322, ADR-0207),
 * over injected ports: each named test goes to the runner that owns it, one
 * receipt carries every runner's report, and every message says whose it is.
 */

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { parseEngineTestRunReceipt } from "../../../src/core/engine-test-run";
import { REPORT_REMEDY } from "../../../src/core/missing-report";
import { parseRunRoot } from "../../../src/core/report-run-root";
import { runPassesTestFiles } from "../../../src/core/test-files-run-verdict";
import type { FrozenVerificationManifest } from "../../../src/core/verification-manifest";
import type { RunTestsPorts } from "../../../src/handlers/helpers/run-tests";
import { parseCanonicalRepositoryRoot } from "../../../src/utils/workspace-digest";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { writeStateFile } from "../../fixtures/contract-status-fixtures";
import { value } from "../../fixtures/parse-result";
import { owingNewTests, runTestsHelper } from "../../fixtures/run-tests-helper";
import { BUN, MAVEN, mixedManifest, SCRIPTS } from "../../fixtures/second-toolchain";
import { argvOf, CLEAN_EXIT, FAILED_EXIT, observedRun, parsedRun, type RunEnding } from "../../fixtures/stop-check-runners";
import { junitReport, type JunitCase } from "../../fixtures/task-mutation";

const JAVA = "src/test/java/a/AlertTest.java";
const SCRIPT = "scripts/find-tests.test.ts";

const savedStatePath = process.env.LOOM_STATE_PATH;
const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
});

type Left = Readonly<{ cases: readonly JunitCase[] | null; ending?: RunEnding }>;
const passed = (file: string, name = "works"): JunitCase => ({ file, name, outcome: "passed" });
const MAVEN_PASSES: Left = { cases: [passed("a.AlertTest")] };

/** Run the helper over `files`, each runner leaving what `runners` says under its executable. */
async function run(
  files: readonly string[],
  runners: Readonly<Record<string, Left>>,
  { manifest = mixedManifest(), ports = {} }: Readonly<{ manifest?: FrozenVerificationManifest; ports?: Partial<RunTestsPorts> }> = {},
) {
  const root = value(parseCanonicalRepositoryRoot(canonicalTempDir("loom-run-tests-toolchains-")));
  temporary.push(root);
  const declared = ["src/main/java/a/Alert.java", JAVA, "scripts/find-tests.ts", SCRIPT];
  const statePath = writeStateFile(root, JSON.stringify(owingNewTests(manifest, declared)));
  const ran = await runTestsHelper({ root, statePath }, files.flatMap((file) => ["--files", file]), ({ executable }) => {
    const left = runners[executable];
    if (left === undefined) throw new Error(`${executable} was not expected to run`);
    return { bytes: left.cases === null ? null : junitReport(left.cases), ending: { ending: left.ending ?? CLEAN_EXIT, stdoutTail: `${executable} said this` } };
  }, {
    // Every test file was created since the Task began, so none gets a baseline arm.
    fileAtRevision: () => ({ ok: true, value: null }),
    ...ports,
  });
  return { ...ran, launches: ran.launches.map(argvOf), root };
}

/** The receipt of a run that must have printed one. */
const receiptOf = ({ stdout }: Awaited<ReturnType<typeof run>>) => value(parseEngineTestRunReceipt(stdout));
const passes = (ran: Awaited<ReturnType<typeof run>>, ...files: readonly string[]): boolean => runPassesTestFiles(receiptOf(ran), files, ran.root);

describe("run-tests gives each test file to the runner that owns it", () => {
  it("runs the second toolchain's runner over its own test, and nothing else", async () => {
    const ran = await run([SCRIPT], { bun: { cases: [passed(SCRIPT)] } });
    expect(ran.result).toEqual({ kind: "passthrough" });
    expect(ran.launches).toEqual([["bun", "test", SCRIPT]]);
    expect(receiptOf(ran)).toMatchObject({ files: [SCRIPT], exit: 0, scope: { kind: "steady" } });
    expect(passes(ran, SCRIPT)).toBe(true);
  });

  it("proves a mixed Task with one receipt of both runners' reports, under one lock", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: MAVEN_PASSES, bun: { cases: [passed(SCRIPT), passed(SCRIPT, "twice")] } });
    expect(ran.launches).toEqual([["mvn", "test", JAVA], ["bun", "test", SCRIPT]]);
    expect(ran.released).toBe(1);
    expect(receiptOf(ran)).toMatchObject({ files: [JAVA, SCRIPT], exit: 0, report: { source: "junit-xml", total: 3, failed: 0 } });
    expect(passes(ran, JAVA, SCRIPT)).toBe(true);
    expect(ran.stderr).toContain(`run-tests: mvn over ${JAVA}\n`);
    expect(ran.stderr).toContain("bun said this");
    expect(ran.stderr).not.toContain("also reported");
  });

  it("is no pass of either file when one runner fails, and carries that runner's exit", async () => {
    const failing = await run([JAVA, SCRIPT], {
      mvn: MAVEN_PASSES,
      bun: { cases: [{ file: SCRIPT, name: "works", outcome: "failed" }], ending: { ...FAILED_EXIT, exitCode: 7 } },
    });
    expect(receiptOf(failing)).toMatchObject({ exit: 7, report: { total: 2, failed: 1 } });
    expect([passes(failing, JAVA), passes(failing, SCRIPT)]).toEqual([false, false]);
  });

  it("records a crashed runner's files as red beside the other runner's report", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: MAVEN_PASSES, bun: { cases: null, ending: FAILED_EXIT } });
    expect(receiptOf(ran)).toMatchObject({ exit: 1, report: { total: 2, failed: 1, files: { results: [{ file: JAVA }, { file: SCRIPT, collectionError: true }] } } });
  });

  it.each<[string, readonly string[], Readonly<Record<string, Left>>]>([
    ["beside another runner", [JAVA, SCRIPT], { mvn: MAVEN_PASSES, bun: { cases: null } }],
    ["when it alone ran", [SCRIPT], { bun: { cases: null } }],
  ])("leaves the receipt without a report when a runner exits 0 and left none, naming it %s", async (_when, files, runners) => {
    const ran = await run(files, runners);
    expect(receiptOf(ran)).toMatchObject({ exit: 0, report: null });
    expect(ran.stderr).toContain(`run-tests: bun over ${SCRIPT}: the runner wrote no report: no new report is at ${BUN.report.path}; `);
    expect(ran.stderr).toContain(REPORT_REMEDY);
  });

  it("prints nothing on stdout when one runner did not finish, naming it", async () => {
    const ran = await run([JAVA, SCRIPT], { mvn: MAVEN_PASSES, bun: { cases: null, ending: { exitCode: null, timedOut: true, signal: null } } });
    expect(ran.result).toEqual({ kind: "error", message: `run-tests: bun over ${SCRIPT}: the runner timed out; a partial run proves nothing` });
    expect(ran.stdout).toBe("");
    expect(ran.released).toBe(1);
  });

  it.each<[string, RunTestsPorts["runCheck"], string]>([
    ["could not be contained", async () => ({ ok: false, error: { kind: "containment-unsupported", message: "no containment here" } }), "the runner did not complete: no containment here"],
    ["could not be started", async ({ checkId }) => parsedRun({ checkId, scope: "wave", outcome: { kind: "spawn-failed", message: "ENOENT" } }), "the runner could not start: ENOENT"],
    ["ended with no exit code", async (command) => observedRun(command, null, { ending: { exitCode: null, timedOut: false, signal: null } }), "the runner's exit is unknown"],
  ])("prints no receipt for a runner that %s, naming it", async (_what, runCheck, reason) => {
    const ran = await run([SCRIPT], {}, { ports: { runCheck } });
    expect(ran.result).toEqual({ kind: "error", message: `run-tests: bun over ${SCRIPT}: ${reason}` });
    expect(ran.stdout).toBe("");
  });

  it("runs nothing when one runner cannot reach its file, though the other could run", async () => {
    const manifest = mixedManifest({ affectedRunner: { ...MAVEN, cwd: "backend" } });
    const ran = await run([JAVA, SCRIPT], {}, { manifest });
    expect(ran.result).toEqual({ kind: "error", message: `run-tests: affectedRunner.cwd backend does not contain ${JAVA}` });
    expect(ran.launches).toEqual([]);
  });

  it("runs no later runner once one did not finish", async () => {
    const ran = await run([SCRIPT, JAVA], { bun: { cases: null, ending: { exitCode: null, timedOut: false, signal: "SIGKILL" } } });
    expect(ran.launches).toEqual([["bun", "test", SCRIPT]]);
    expect(ran.stdout).toBe("");
  });

  it("does not let a runner prove a test another toolchain owns, and says what it removed", async () => {
    const ran = await run([JAVA], { mvn: { cases: [passed("a.AlertTest"), passed(SCRIPT)] } });
    expect(receiptOf(ran)).toMatchObject({ report: { total: 1 } });
    expect([passes(ran, JAVA), passes(ran, SCRIPT)]).toEqual([true, false]);
    expect(ran.stderr).toContain(`run-tests: the affectedRunner also reported ${SCRIPT}, which another toolchain's runner owns; that result was removed and proves nothing\n`);
  });

  it("reads a report relative to its runner's cwd", async () => {
    const manifest = mixedManifest({ toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, cwd: "scripts" } }] });
    const ran = await run([SCRIPT], { bun: { cases: [passed("find-tests.test.ts")] } }, { manifest });
    expect(ran.launches).toEqual([["bun", "test", "find-tests.test.ts"]]);
    expect(receiptOf(ran)).toMatchObject({ report: { files: { results: [{ file: SCRIPT }] } } });
  });

  it("refuses a test file no toolchain owns, running nothing", async () => {
    const ran = await run([JAVA, "web/a.test.ts"], {});
    expect(ran.result).toMatchObject({ kind: "error", message: expect.stringContaining("web/a.test.ts is not a test file under the frozen test-file suffixes") });
    expect(ran.launches).toEqual([]);
  });

  it("runs each file's baseline arm with the runner that owns it, and compares it with that runner's report", async () => {
    const arms: (readonly [string, string])[] = [];
    const runRoot = value(parseRunRoot("/tmp/loom-isolated-worktree"));
    const ran = await run([JAVA, SCRIPT], { mvn: MAVEN_PASSES, bun: { cases: [passed(SCRIPT), passed(SCRIPT, "new")] } }, {
      ports: {
        fileAtRevision: () => ({ ok: true, value: "// before\n" }),
        currentText: () => "// now\n",
        runBaselineArm: async (_root, runner, file) => {
          arms.push([runner.executable, file]);
          const bytes = junitReport([passed(file === JAVA ? "a.AlertTest" : file)]);
          return { kind: "exited", exitCode: 0, signal: null, report: { kind: "produced", bytes, runRoot } };
        },
      },
    });
    expect(arms).toEqual([[MAVEN.executable, JAVA], [BUN.executable, SCRIPT]]);
    expect(receiptOf(ran).testcases?.map(({ file, current }) => [file, current.kind === "observed" ? current.testcases.length : current.reason]))
      .toEqual([[JAVA, 1], [SCRIPT, 2]]);
  });
});
