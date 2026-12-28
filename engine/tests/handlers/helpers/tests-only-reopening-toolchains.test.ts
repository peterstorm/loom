/**
 * A tests-only reopening in a repository of two toolchains (loom#322,
 * ADR-0207), from the reopening to the settlement: a real Git repository, two
 * real runner processes, `helper run-tests` over its production runner, the
 * recorder's own reading of the printed receipt, and the settlement shell
 * every transport settles through. Only the runner lock is a fake.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createImplementationAttemptAuthority } from "../../../src/core/implementation-completion";
import { resolveTestEvidence } from "../../../src/core/implementation-evidence";
import { authorizeImplementationSpawn, createImplementationAttemptContext } from "../../../src/core/implementation-retry";
import { engineRunTestEvidence, POPULATION_ADOPTION } from "../../../src/core/test-evidence-authority";
import { registerTaskExecutionBaseline } from "../../../src/core/validate-task-execution";
import type { StoredVerificationPolicy } from "../../../src/core/verification-policy";
import { settleExactImplementation } from "../../../src/handlers/helpers/exact-implementation-settlement";
import { createRunTestsHandler, PRODUCTION_RUN_TESTS_PORTS } from "../../../src/handlers/helpers/run-tests";
import { observeTaskLocalCompletion, REAL_TASK_LOCAL_PORTS } from "../../../src/handlers/helpers/task-local-completion";
import { extractEvidence } from "../../../src/machine/extract-evidence";
import type { Evidence } from "../../../src/machine/types";
import type { TaskGraph } from "../../../src/types";
import { captureDeclaredArtifactBaseline } from "../../../src/utils/declared-artifact-snapshot";
import { captureRepositoryChangeBaseline } from "../../../src/utils/repository-change-baseline";
import { testEvidencePolicyAt } from "../../../src/utils/test-evidence-policy-at";
import { attemptRootAt } from "../../fixtures/attempt-code-root";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { claudeCall } from "../../fixtures/claude-tool-call";
import { settlementPortsOver } from "../../fixtures/declared-files-changed-ports";
import { settlementFacts } from "../../fixtures/distill-settlement";
import { i6PlanTask } from "../../fixtures/i6-plan-task";
import { value } from "../../fixtures/parse-result";
import { byId, reopeningGraph, reopeningOperations, reopenRequest, roundTrip, satisfiedUnder } from "../../fixtures/scoped-reopening";
import { mixedManifest, runnerWriting, SCRIPTS } from "../../fixtures/second-toolchain";

const [JAVA, JAVA_TEST] = ["src/main/java/a/Alert.java", "src/test/java/a/AlertTest.java"];
const [SCRIPT, SCRIPT_TEST] = ["scripts/find.ts", "scripts/find.test.ts"];
const MIXED = [JAVA, JAVA_TEST, SCRIPT, SCRIPT_TEST];
const REQUIRED: StoredVerificationPolicy = { regression: { kind: "required" }, new_tests: { kind: "required" } };
/** Under this waiver the Proof itself names every test file that must pass (ADR-0106). */
const WAIVED: StoredVerificationPolicy = { regression: { kind: "waived", reason: "acceptance-red-window" }, new_tests: { kind: "required" } };

/** A runner that knows only files with `suffix`, and fails each whose text says FAIL. It exits 3 on a file it does not know. */
const runnerScript = (suffix: string, report: string): string => `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const files = process.argv.slice(3);
if (files.some((file) => !file.endsWith("${suffix}"))) process.exit(3);
const failed = files.filter((file) => readFileSync(file, "utf8").includes("FAIL"));
mkdirSync(".loom/completion-reports", { recursive: true });
writeFileSync(".loom/completion-reports/${report}", '<testsuite name="s" tests="' + files.length + '">' + files.map((file) =>
  '<testcase classname="' + file + '" name="works">' + (failed.includes(file) ? "<failure/>" : "") + "</testcase>").join("") + "</testsuite>");
process.exit(failed.length === 0 ? 0 : 1);
`;
const node = (script: string, report: string) => {
  const runner = runnerWriting("node", report);
  return { ...runner, args: [script, ...runner.args] };
};
const MANIFEST = mixedManifest({
  affectedRunner: node("java-runner.mjs", "java.xml"),
  toolchains: [{ ...SCRIPTS, affectedRunner: node("script-runner.mjs", "scripts.xml") }],
});

const savedStatePath = process.env.LOOM_STATE_PATH;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (savedStatePath === undefined) delete process.env.LOOM_STATE_PATH;
  else process.env.LOOM_STATE_PATH = savedStatePath;
});

/** T1, implemented over `files` in an engine-run graph and reopened for tests only. */
function reopenedGraph(files: readonly string[], policy: StoredVerificationPolicy): TaskGraph {
  const t1 = i6PlanTask("T1", 1, files, {
    status: "implemented", verification_policy: policy, review_status: "passed", review_generation: 2, proof: satisfiedUnder(policy, files),
  });
  const graph = reopeningGraph([t1], {
    verification_manifest: MANIFEST, test_evidence: value(engineRunTestEvidence(MANIFEST, POPULATION_ADOPTION)),
  });
  return reopeningOperations(reopenRequest("tests", ["T1"], "a mutant of the script survives")).committed(graph);
}

/** A repository holding `files`, with T1's reopened attempt registered over them and its State File written. */
function attempted(files: readonly string[], policy: StoredVerificationPolicy) {
  const root = canonicalTempDir("loom-reopened-toolchains-");
  roots.push(root);
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: readonly string[]) => execFileSync("git", [...args], { cwd: root, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "user.email", "loom@example.test");
  git("config", "user.name", "Loom Test");
  write(".gitignore", ".claude/\n.loom/\n");
  write("java-runner.mjs", runnerScript(".java", "java.xml"));
  write("script-runner.mjs", runnerScript(".test.ts", "scripts.xml"));
  for (const file of files) write(file, "before\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "seed");

  const declared = captureDeclaredArtifactBaseline(root, [...files]);
  const dirty = captureRepositoryChangeBaseline(root);
  const authority = value(createImplementationAttemptAuthority({
    taskId: "T1", wave: 1, semanticAttempt: 1, reservationId: "reopened-toolchains", headSha: git("rev-parse", "HEAD").trim(),
    reservedAt: "2026-12-28T00:00:01.000Z", taskScopeBaseline: declared, dirtySetBaseline: dirty,
  }));
  const prompt = "Task ID: T1";
  const admission = authorizeImplementationSpawn({ id: "T1" }, prompt, undefined);
  if (!admission.ok) throw new Error(admission.error);
  const active_implementation_context = createImplementationAttemptContext({ authority, prompt, admission });
  const reopened = reopenedGraph(files, policy);
  const state: TaskGraph = {
    ...reopened,
    executing_tasks: ["T1"],
    tasks: reopened.tasks.map((task) => ({
      ...registerTaskExecutionBaseline(task, authority.headSha, declared, declared, dirty),
      active_implementation_attempt: authority, active_implementation_context, reserved_at: authority.reservedAt,
      implementation_retry_protocol: 2, implementation_retry_history_start: 0,
    })),
  };
  write(".claude/state/active_task_graph.json", JSON.stringify(state));
  process.env.LOOM_STATE_PATH = join(root, ".claude/state/active_task_graph.json");
  return { root, write, state, authority };
}
type Attempt = ReturnType<typeof attempted>;

/** What the recorder mints from one `helper run-tests` call over `files`. */
async function engineRun({ root }: Attempt, files: readonly string[]): Promise<readonly Evidence[]> {
  const printed: string[] = [];
  const result = await createRunTestsHandler({
    ...PRODUCTION_RUN_TESTS_PORTS,
    write: (text) => { printed.push(text); },
    writeDiagnostic: () => undefined,
    callerRoot: () => ({ ok: true, root: attemptRootAt(root) }),
    acquireRunner: () => ({ kind: "acquired", release: () => null }),
  })("", files.flatMap((file) => ["--files", file]));
  const command = `bun /loom/engine/src/cli.ts helper run-tests ${files.map((file) => `--files ${file}`).join(" ")}`;
  const facts = extractEvidence(claudeCall("Bash", { command }, { exit_code: 0, stdout: printed.join("") }), () => null, () => true);
  if (facts.length === 0) throw new Error(`no engine run was minted: ${JSON.stringify(result)}\n${printed.join("")}`);
  return facts;
}

/** Settle the attempt that wrote `written` and whose ledger holds `events`. */
function settled({ root, state, authority }: Attempt, written: readonly string[], events: readonly Evidence[]) {
  const t1 = byId(state, "T1");
  const ports = settlementPortsOver(root, () => observeTaskLocalCompletion({
    repositoryRoot: attemptRootAt(root), task: t1, authority, parserModifiedPaths: written.map((path) => join(root, path)),
    parserPathLabel: "fixture paths", siblingOwnedPaths: [], engineSkeletons: [],
  }, REAL_TASK_LOCAL_PORTS));
  const test = resolveTestEvidence(events, testEvidencePolicyAt(state.test_evidence, root, t1), "", false);
  const facts = settlementFacts(authority, test.result, written, { test, ledger: { kind: "read", events } });
  const { application } = settleExactImplementation(state, facts, ports);
  if (application.kind !== "applied") throw new Error(`expected an applied settlement, got ${application.kind}`);
  return application;
}
const wrote = (path: string): Evidence => ({ kind: "FileWrite", path, via: "tool" });

describe("a tests-only reopening of a Task of a second toolchain (loom#322)", () => {
  it("scopes each toolchain's tests as tests and its source as off limits", () => {
    expect(byId(reopenedGraph(MIXED, REQUIRED), "T1").reopen_scope)
      .toEqual({ testFiles: [JAVA_TEST, SCRIPT_TEST], implementationFiles: [JAVA, SCRIPT], reopening: 0 });
    expect(roundTrip(reopenedGraph(MIXED, REQUIRED)).ok).toBe(true);
  });

  it.each([
    ["a Task of scripts alone, regression required", [SCRIPT, SCRIPT_TEST], [SCRIPT_TEST], REQUIRED],
    ["a Task of scripts alone, its test files owed a pass", [SCRIPT, SCRIPT_TEST], [SCRIPT_TEST], WAIVED],
    ["a mixed Task, regression required", MIXED, [JAVA_TEST, SCRIPT_TEST], REQUIRED],
    ["a mixed Task, its test files owed a pass", MIXED, [JAVA_TEST, SCRIPT_TEST], WAIVED],
  ])("settles %s on one engine run, and ends the scope", async (_name, files, tests, policy) => {
    const attempt = attempted(files, policy);
    attempt.write(SCRIPT_TEST, "kills the mutant\n");
    const { transition, state } = settled(attempt, [SCRIPT_TEST], [wrote(SCRIPT_TEST), ...await engineRun(attempt, tests)]);
    expect(transition.kind).toBe("implemented");
    expect(byId(state, "T1").reopen_scope).toBeUndefined();
    expect(roundTrip(state).ok).toBe(true);
  });

  it("is not settled by one toolchain's run: a mixed Task needs every runner's report", async () => {
    const attempt = attempted(MIXED, WAIVED);
    attempt.write(SCRIPT_TEST, "kills the mutant\n");
    for (const test of [JAVA_TEST, SCRIPT_TEST]) {
      expect(settled(attempt, [SCRIPT_TEST], [wrote(SCRIPT_TEST), ...await engineRun(attempt, [test])]).transition).toMatchObject({
        kind: "retry-required", receipt: { failureKinds: ["proof:test-files-pass-unproven:test-file-not-collected"] },
      });
    }
  });

  it("fails on the second toolchain's failing test, and on a write to its source", async () => {
    const failing = attempted(MIXED, WAIVED);
    failing.write(SCRIPT_TEST, "FAIL\n");
    expect(settled(failing, [SCRIPT_TEST], [wrote(SCRIPT_TEST), ...await engineRun(failing, [JAVA_TEST, SCRIPT_TEST])]).transition).toMatchObject({
      kind: "retry-required", receipt: { failureKinds: ["proof:test-files-pass-unproven:test-file-failed"] },
    });
    const writing = attempted(MIXED, REQUIRED);
    writing.write(SCRIPT_TEST, "kills the mutant\n");
    writing.write(SCRIPT, "changed\n");
    const events = [wrote(SCRIPT), wrote(SCRIPT_TEST), ...await engineRun(writing, [JAVA_TEST, SCRIPT_TEST])];
    expect(settled(writing, [SCRIPT, SCRIPT_TEST], events).transition).toMatchObject({
      kind: "retry-required", receipt: { failureKinds: ["proof:implementation-files-changed"] },
    });
  });
});
