import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { afterEach, describe, expect, it } from "vitest";
import {
  shortenedTo,
  type AuthorizedWaveCompletionCheck,
  type CompletionCheckResult,
} from "../../../src/core/completion-suite";
import { describeMissingReport } from "../../../src/core/missing-report";
import { evaluateAsRecorded } from "../../fixtures/completion-suite-evaluation";
import { parseArtifactDigest } from "../../../src/core/orchestration-contract";
import { derivePendingTaskProof, redThenGreenEra } from "../../../src/core/proof-obligations";
import type { AcceptanceContract, AcceptanceTestcase } from "../../../src/core/acceptance-contract";
import { runCompletionCheck as productionRunCompletionCheck } from "../../../src/orchestration/completion-check-runner";
import {
  authorizeWaveCompletionSuite,
  freezeVerificationManifest,
} from "../../../src/core/verification-manifest";
import {
  ensureWaveCompletionSuite,
  observeCompletionFrozenPaths,
  observeCurrentWaveCompletionResult,
  observeCurrentWaveWorkspace,
  observeWaveCompletionWorkspace,
  preflightWaveGateRuntimeSeams,
  type RunCompletionCheck,
} from "../../../src/handlers/helpers/wave-completion-suite";
import { capturedSpecCheck } from "../../../src/core/spec-check";
import { deriveLoomStatusFromParsedGraph } from "../../../src/core/loom-status";
import type { GateDeps } from "../../../src/core/wave-gate-checks";
import { commitWaveGateCompletion, deriveWaveReadiness } from "../../../src/core/wave-gate-machine";
import { abandonWaveGateRegistration, installWaveGateRegistration } from "../../../src/core/wave-gate-registration";
import { waveGateAuthorityDigest } from "../../../src/core/wave-review-authority";
import { findingId } from "../../fixtures/finding-id";
import { parseTaskReopeningArgs, reopenImplementedTasks } from "../../../src/core/task-reopening";
import type { RegisteredWaveGateProgram } from "../../../src/core/wave-gate-program";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../src/state-manager";
import {
  parseNewTestEvidence,
  type ActiveWaveGateRegistration,
  type Task,
  type TaskGraph,
} from "../../../src/types";
import { completedWaveGateFixture, manifestedGraphFixture, satisfiedProof, taskFixture, waveGateAbandonmentFixture } from "../../fixtures/task-lifecycle";
import { contentDigest } from "../../fixtures/acceptance-fixtures";

const roots: string[] = [];
const fakeReportDigest = (() => {
  const parsed = parseArtifactDigest("f".repeat(64));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
})();

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf-8" }).trim();
}

function write(root: string, path: string, contents: string): void {
  const absolute = join(root, ...path.split("/"));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

function manifest(mode: string, report = true) {
  const parsed = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    schemaVersion: 1,
    kind: "loom-verification-manifest",
    checks: [{
      id: "project:completion",
      scope: "wave",
      executable: mode === "spawn-failure" ? ".loom/bin/node" : "node",
      args: ["completion-check.mjs", mode],
      cwd: ".",
      timeoutMs: 5_000,
      report: report
        ? { kind: "required-file", path: ".loom/completion-reports/result.txt" }
        : { kind: "not-required" },
    }],
  })));
  if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
  return parsed.value;
}

/** Every graph here freezes a post-feature manifest, so its Tasks owe I6 (INV-6). */
const ERA = redThenGreenEra(manifest("pass"));

const proof = satisfiedProof([], ERA);

function completionScript(): string {
  return `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
// busy:<mode> — hangs with a report cut short until the machine is free (an
// ignored marker, outside the Wave workspace), then does what <mode> does.
const mode = process.argv[2].replace(/^busy:/, "");
const hangs = mode !== process.argv[2] && !existsSync(".loom/bin/machine-free");
const report = ".loom/completion-reports/result.txt";
const state = JSON.parse(readFileSync(".claude/state/active_task_graph.json", "utf8"));
if (state.active_wave_completion_suite !== undefined) process.exit(7);
mkdirSync(".loom/completion-reports", { recursive: true });
const previous = (() => {
  try {
    return Number(readFileSync(report, "utf8"));
  } catch (cause) {
    if (cause?.code === "ENOENT") return 0;
    throw new Error(\`cannot read completion counter \${report}\`, { cause });
  }
})();
if (hangs) {
  writeFileSync(report, '<testsuites><testsuite name="s"><testcase classname="tests/other.test.ts" name="plain"/></testsuite></testsuites>');
  setInterval(() => {}, 1_000);
} else if (mode === "success") writeFileSync(report, String(previous + 1));
else if (mode === "nonzero") {
  writeFileSync(report, String(previous + 1));
  process.exit(2);
}
else if (mode === "missing-report") process.exit(0);
else if (mode === "mutate-workspace") {
  writeFileSync("source.ts", "export const value = 2;\\n");
  writeFileSync(report, String(previous + 1));
} else if (mode.startsWith("junit:")) {
  // junit:AS-001=fail,AS-002=pass — one acceptance testcase per anchor, plus
  // one passing ordinary testcase; the runner exits 1 when any case fails.
  const cases = mode.slice("junit:".length).split(",").map((entry) => entry.split("="));
  const failing = cases.filter(([, outcome]) => outcome === "fail").length;
  const testcase = ([anchor, outcome]) =>
    '<testcase classname="tests/payload.acceptance.test.ts" name="payload &gt; ' + anchor + ': decides ' + anchor + '">' +
    (outcome === "fail" ? '<failure message="expected" type="AssertionError">expected</failure>' : '') + '</testcase>';
  writeFileSync(report, [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    '<testsuites name="vitest tests" tests="' + (cases.length + 1) + '" failures="' + failing + '" errors="0">',
    '<testsuite name="tests/other.test.ts" tests="1" failures="0" errors="0" skipped="0">',
    '<testcase classname="tests/other.test.ts" name="plain"></testcase>',
    '</testsuite>',
    '<testsuite name="tests/payload.acceptance.test.ts" tests="' + cases.length + '" failures="' + failing + '" errors="0" skipped="0">',
    ...cases.map(testcase),
    '</testsuite>',
    '</testsuites>',
  ].join("\\n"));
  process.exit(failing > 0 ? 1 : 0);
} else if (mode.startsWith("mocha:")) {
  // mocha:AS-001=fail,... — Mocha's xunit shape: one suite, each testcase's
  // file absolute beneath the cwd the runner ran in (the repository root).
  const cases = mode.slice("mocha:".length).split(",").map((entry) => entry.split("="));
  const failing = cases.filter(([, outcome]) => outcome === "fail").length;
  const testcase = ([anchor, outcome]) =>
    '<testcase classname="payload" name="payload &gt; ' + anchor + ': decides ' + anchor + '" file="' + process.cwd() + '/tests/payload.acceptance.test.ts">' +
    (outcome === "fail" ? '<failure>unimplemented: decides</failure>' : '') + '</testcase>';
  writeFileSync(report, [
    '<testsuite name="Mocha Tests" tests="' + (cases.length + 1) + '" failures="0" errors="' + failing + '">',
    '<testcase classname="plain" name="plain" file="' + process.cwd() + '/tests/other.test.ts"></testcase>',
    ...cases.map(testcase),
    '</testsuite>',
  ].join("\\n"));
  process.exit(failing > 0 ? 1 : 0);
} else if (mode === "surefire-class-level") {
  // Surefire's shape for a class whose Testcontainers start failed (loom#280):
  // an unnamed testcase with an <error>, until the environment is repaired
  // (an ignored marker, outside the Wave workspace).
  let repaired = true;
  try { readFileSync(".loom/bin/environment-repaired"); } catch { repaired = false; }
  writeFileSync(report, [
    '<testsuites>',
    '<testsuite name="com.acme.LedgerTest" tests="1" failures="0" errors="0"><testcase name="balances" classname="com.acme.LedgerTest"/></testsuite>',
    '<testsuite name="com.acme.ReaderIT" tests="1" failures="0" errors="' + (repaired ? 0 : 1) + '">',
    repaired
      ? '<testcase name="reads" classname="com.acme.ReaderIT"/>'
      : '<testcase name="" classname="com.acme.ReaderIT"><error message="Container startup failed for image postgres:16" type="org.testcontainers.containers.ContainerLaunchException">trace</error></testcase>',
    '</testsuite>',
    '</testsuites>',
  ].join("\\n"));
  process.exit(repaired ? 0 : 1);
} else process.exit(3);
`;
}

const ACCEPTANCE_FILE = "tests/payload.acceptance.test.ts";
const ACCEPTANCE_SOURCE = "it('AS-001: decides AS-001', () => expect(wins()).toBe(2));\n";
const ACCEPTANCE_DIGEST = contentDigest(ACCEPTANCE_SOURCE);
const rosterEntry = (anchor: string): AcceptanceTestcase =>
  ({ file: ACCEPTANCE_FILE, name: `payload > ${anchor}: decides ${anchor}`, anchors: [anchor] });

/**
 * One contract written by T1 in Wave 1. AS-001 is completed by T2 in Wave 2
 * and AS-002 by T3 in Wave 3, so at Wave 2's gate AS-001 is due and AS-002
 * still pending.
 */
const CONTRACT: AcceptanceContract = {
  schemaVersion: 1,
  id: "CT-1",
  title: "Payload",
  statement: "One valid call wins.",
  contractTask: "T1",
  types: { kind: "none", reason: "the slice declares no shared surface" },
  acceptance: [{ path: ACCEPTANCE_FILE, anchors: ["AS-001", "AS-002"] }],
  supportedDomain: null,
  freeze: { state: "awaiting-red" },
  revisions: [],
};

/** Which gate a contract fixture registers: the contract Wave's (RED), a
 *  claimant Wave's against the frozen roster, or the first gate after a
 *  Contract Revision. */
type ContractStage = "contract-wave" | "claimant-wave" | "after-revision";

const contractFreeze = (stage: ContractStage): AcceptanceContract["freeze"] => {
  const paths = [{ path: ACCEPTANCE_FILE, sha256: ACCEPTANCE_DIGEST }] as const;
  switch (stage) {
    case "contract-wave":
      return { state: "awaiting-red" };
    case "claimant-wave":
      return { state: "frozen", wave: 1, paths, roster: [rosterEntry("AS-001"), rosterEntry("AS-002")] };
    case "after-revision":
      return { state: "revised", paths };
  }
};

/** The revision that produced a revised freeze: the operator re-stamped the
 *  acceptance file over bytes the contract Wave had frozen earlier. */
const contractRevisions = (stage: ContractStage): AcceptanceContract["revisions"] => stage === "after-revision"
  ? [{
      revision: 1,
      reason: "AS-002 asserted the wrong value",
      previous: [{ path: ACCEPTANCE_FILE, sha256: contentDigest("superseded bytes") }],
      paths: [{ path: ACCEPTANCE_FILE, sha256: ACCEPTANCE_DIGEST }],
      revalidatedTaskIds: [],
    }]
  : [];

/** T1 writes the contract in Wave 1; T2 claims AS-001 in Wave 2; T3 claims AS-002 in Wave 3.
 *  T1 is CT-1's contract Task, which never owes I6 (`taskRedThenGreenEra`). */
function contractTasks(stage: ContractStage): Task[] {
  const contractWave = stage === "contract-wave";
  return [{
    id: "T1",
    description: "write the contract",
    agent: "code-implementer-agent",
    wave: 1,
    status: contractWave ? "implemented" : "completed",
    proof: satisfiedProof([ACCEPTANCE_FILE], "not-owed"),
    depends_on: [],
    file_list: [ACCEPTANCE_FILE],
    review_status: contractWave ? "pending" : "passed",
    critical_findings: [],
    advisory_findings: [],
  }, {
    id: "T2",
    description: "turn AS-001 green",
    agent: "code-implementer-agent",
    wave: 2,
    ...(contractWave
      ? { status: "pending" as const, proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["src/payload.ts"], redThenGreen: ERA }) }
      : { status: "implemented" as const, proof: satisfiedProof(["src/payload.ts"], ERA) }),
    depends_on: ["T1"],
    spec_anchors: ["AS-001"],
    file_list: ["src/payload.ts"],
    review_status: "pending",
    critical_findings: [],
    advisory_findings: [],
  }, {
    id: "T3",
    description: "turn AS-002 green",
    agent: "code-implementer-agent",
    wave: 3,
    status: "pending",
    proof: derivePendingTaskProof({ declaredArtifactExpectation: "changed", newTestsRequired: true, declaredArtifacts: ["src/second.ts"], redThenGreen: ERA }),
    depends_on: ["T1"],
    spec_anchors: ["AS-002"],
    file_list: ["src/second.ts"],
  }];
}

type Fixture = Readonly<{
  root: string;
  manager: StateManager;
  handle: RunDirHandle;
  registration: RegisteredWaveGateProgram;
}>;

function fixture(mode: string, report = true): Fixture {
  return buildFixture(mode, report, null);
}

/** What the gated Task modified, as the full-tier lint will judge it: a file
 *  the loaded runtime's rules refuse, in a plain project or in a Loom checkout
 *  whose own rule code differs from the runtime's (issue #57 D6). */
type LintTarget = "clean" | "refused" | "refused-under-skew";

const NOISY_SOURCE = "export function noisy(): void {\n  console.log(\"debug\");\n}\n";

function lintFixture(target: Exclude<LintTarget, "clean">): Fixture {
  return buildFixture("success", true, null, target);
}

/** A repository whose TaskGraph carries CT-1 at `stage`, gating the stage's Wave. */
function contractFixture(mode: string, stage: ContractStage): Fixture {
  return buildFixture(mode, true, stage);
}

function buildFixture(mode: string, report: boolean, stage: ContractStage | null, lint: LintTarget = "clean"): Fixture {
  const wave = stage === null || stage === "contract-wave" ? 1 : 2;
  const root = canonicalTempDir("loom-wave-suite-");
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "loom-tests@example.invalid");
  git(root, "config", "user.name", "Loom Tests");
  write(root, ".gitignore", ".loom/bin/\n.loom/completion-reports/\n");
  write(root, "source.ts", "export const value = 1;\n");
  write(root, "completion-check.mjs", completionScript());
  if (lint !== "clean") write(root, "src/noisy.ts", NOISY_SOURCE);
  if (lint === "refused-under-skew") write(root, "engine/src/linter/index.ts", "export const branchRules = true;\n");
  if (stage !== null) {
    write(root, ACCEPTANCE_FILE, ACCEPTANCE_SOURCE);
    write(root, "src/payload.ts", "export const wins = () => 2;\n");
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "fixture");

  const active: ActiveWaveGateRegistration = {
    schemaVersion: 1,
    kind: "active-wave-gate",
    runId: "run.wave-suite" as ActiveWaveGateRegistration["runId"],
    wave,
    authorityDigest: "a".repeat(64) as ActiveWaveGateRegistration["authorityDigest"],
    revision: 0,
    runsRoot: join(root, ".claude/reviews/wave-gate-runs"),
    terminalOutcome: null,
  };
  const graph: TaskGraph = {
    current_phase: "execute",
    current_wave: wave,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: stage === null
      ? [{
          id: "T1",
          description: "run completion suite",
          agent: "code-implementer-agent",
          wave: 1,
          status: "implemented",
          proof,
          depends_on: [],
          test_result: { verdict: "trusted-pass" },
          new_test_observation: parseNewTestEvidence(true, "fixture new-test evidence"),
          ...(lint === "clean" ? {} : { files_modified: ["src/noisy.ts"] }),
          review_status: "pending",
          critical_findings: [],
          advisory_findings: [],
        }]
      : contractTasks(stage),
    wave_gates: {},
    verification_manifest: manifest(mode, report),
    active_wave_gate: active,
    ...(stage === null ? {} : { acceptance_contracts: [{ ...CONTRACT, freeze: contractFreeze(stage), revisions: contractRevisions(stage) }] }),
  };
  const statePath = join(root, ".claude/state/active_task_graph.json");
  write(root, ".claude/state/active_task_graph.json", JSON.stringify(graph, null, 2));
  chmodSync(statePath, 0o444);
  mkdirSync(active.runsRoot!, { recursive: true });
  const created = createRunDirectory(active.runsRoot!, active.runId);
  if (!created.ok) throw new Error(created.error.message);
  const registration: RegisteredWaveGateProgram = Object.freeze({
    schemaVersion: 1,
    kind: "wave-gate",
    input: Object.freeze({ wave }),
    taskIds: Object.freeze([wave === 1 ? "T1" : "T2"]),
    authorityDigest: active.authorityDigest,
  });
  return { root, manager: new StateManager(statePath), handle: created.value, registration };
}

async function ensure(f: Fixture, runCompletionCheck: RunCompletionCheck = productionRunCompletionCheck) {
  return ensureWaveCompletionSuite({
    handle: f.handle,
    manager: f.manager,
    graph: manifestedGraphFixture(f.manager.load()),
    registration: f.registration,
    runCompletionCheck,
  });
}

/** The production runner, stopping each check long before its limit so that a hanging one costs little time. */
const runBriefly: RunCompletionCheck = (check, root) => productionRunCompletionCheck(shortenedTo(check, 1_000), root);

const GATE_DEPS: GateDeps = {
  loadPlanModels: () => ({
    kind: "loaded",
    models: { lifecycles: [], pipeline: null, invariants: [], contracts: [], strays: [] },
  }),
  filePresence: () => ({ ok: true, exists: true }),
};

const advisoryOn = (file: string) => ({
  id: findingId("comment-analyzer-1"),
  agent: "comment-analyzer",
  severity: "advisory" as const,
  file,
  line: 1,
  claim: "the acceptance assertion names the wrong value",
});

/** The installed graph carried to the advisory pause: the gated Wave's Tasks
 *  reviewed with `findings`, and its spec-check passed. */
function atAdvisoryPause(graph: TaskGraph, findings: readonly ReturnType<typeof advisoryOn>[]): TaskGraph {
  const wave = graph.current_wave!;
  return {
    ...graph,
    tasks: graph.tasks.map((task) => task.wave !== wave ? task : {
      ...task,
      test_result: { verdict: "trusted-pass" as const },
      test_evidence: "vitest: Tests 5 passed",
      new_test_observation: parseNewTestEvidence(true, "fixture new-test evidence"),
      review_status: "passed" as const,
      findings,
      critical_findings: [],
      advisory_findings: findings.map(({ claim }) => claim),
    }),
    spec_check: capturedSpecCheck({ wave, runAt: "now", criticalFindings: [] }),
  };
}

type CompletionObservations = Pick<GateDeps, "currentFrozenPaths" | "currentWaveWorkspace">;

/**
 * Commit the installed gate's completion as the Wave Gate program does under
 * its lock: derive readiness from the ordered observations (frozen paths, then
 * workspace) — the program's own unless `observed` replaces some — then
 * commit. Returns the committed graph; throws on refusal.
 */
function commitCompletion(f: Fixture, observed: Partial<CompletionObservations> = {}): TaskGraph {
  const paused = atAdvisoryPause(f.manager.load(), []);
  const readiness = deriveWaveReadiness(paused, {
    ...GATE_DEPS,
    ...observeWaveCompletionWorkspace(paused, f.handle.runDirectory),
    ...observed,
  });
  if (!readiness.ok) throw new Error(readiness.error.reasons.map(({ message }) => message).join("; "));
  const committed = commitWaveGateCompletion(readiness.value);
  if (!committed.ok) throw new Error(committed.error.message);
  return committed.value.graph;
}

/** Abandon the fixture's run naming no successor, as `orchestration abandon` does. */
async function abandonRun(f: Fixture): Promise<void> {
  const abandoned = await f.manager.updateAndReturn((state) => abandonWaveGateRegistration(state, waveGateAbandonmentFixture({
    runsRoot: f.manager.load().active_wave_gate!.runsRoot!,
    runId: f.handle.runId as ActiveWaveGateRegistration["runId"],
    reason: "fix the advisory first",
    supersededBy: null,
  })));
  if (abandoned.kind !== "stamped") throw new Error(`fixture run not abandoned: ${abandoned.kind}`);
}

/** Install a fresh run's registration for the fixture's Wave, over an abandoned
 *  tombstone or none, exactly as `start wave-gate` does. */
async function registerSuccessor(f: Fixture): Promise<Fixture> {
  const runsRoot = join(f.root, ".claude/reviews/wave-gate-runs");
  const wave = f.registration.input.wave!;
  const runId = "run.wave-suite-successor" as ActiveWaveGateRegistration["runId"];
  const created = createRunDirectory(runsRoot, runId);
  if (!created.ok) throw new Error(created.error.message);
  const taskIds = f.registration.taskIds;
  let authorityDigest = "";
  await f.manager.update((locked) => {
    authorityDigest = waveGateAuthorityDigest(wave, taskIds, locked);
    const installed = installWaveGateRegistration(locked, {
      schemaVersion: 1,
      kind: "active-wave-gate",
      runId,
      wave,
      authorityDigest: authorityDigest as ActiveWaveGateRegistration["authorityDigest"],
      revision: 0,
      runsRoot,
      terminalOutcome: null,
    }, { taskIds });
    if (installed.kind !== "installed") throw new Error(`successor not installed: ${JSON.stringify(installed)}`);
    return installed.state;
  });
  return {
    ...f,
    handle: created.value,
    registration: Object.freeze({ ...f.registration, authorityDigest }),
  };
}

function reportCount(root: string): number {
  const path = join(root, ".loom/completion-reports/result.txt");
  try {
    return Number(readFileSync(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new Error(`cannot read completion counter ${path}`, { cause });
  }
}

function successfulCheckResult(check: AuthorizedWaveCompletionCheck): CompletionCheckResult {
  return Object.freeze({
    checkId: check.checkId,
    scope: check.scope,
    outcome: Object.freeze({
      kind: "observed",
      exitCode: 0,
      timedOut: false,
      signal: null,
      report: check.reportPolicy.kind === "required-file"
        ? Object.freeze({
            kind: "produced",
            path: check.reportPolicy.path,
            digest: fakeReportDigest,
            byteLength: 1,
          })
        : Object.freeze({ kind: "not-required" }),
    }),
  });
}

function successfulFakeCompletionCheck(beforeResult: () => Promise<void>): RunCompletionCheck {
  return async (check, _repositoryRoot) => {
    await beforeResult();
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        checkResult: successfulCheckResult(check),
        diagnostics: Object.freeze({
          stdoutTail: "",
          stderrTail: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      }),
    });
  };
}

function advanceActiveRegistration(locked: TaskGraph): TaskGraph {
  const active = locked.active_wave_gate;
  if (active === undefined) throw new Error("fixture requires active Wave Gate authority");
  return { ...locked, active_wave_gate: { ...active, revision: active.revision + 1 } };
}

function resultArtifactAuthority(f: Fixture) {
  const graph = f.manager.load();
  const workspace = observeCurrentWaveWorkspace(graph, f.root);
  if (workspace.kind !== "observed" || graph.active_wave_gate === undefined || graph.verification_manifest === undefined) {
    throw new Error("fixture must carry observable modern completion authority");
  }
  const authorized = authorizeWaveCompletionSuite(
    graph.verification_manifest,
    graph.active_wave_gate,
    workspace.workspaceDigest,
    null,
    [],
  );
  if (!authorized.ok) throw new Error(authorized.error.errors.join("; "));
  return authorized.value;
}

function resultArtifactRelativePath(f: Fixture): string {
  const authority = resultArtifactAuthority(f);
  return `completion-suites/${authority.suiteDigest}/${authority.workspaceDigest}.json`;
}

function acceptedReceiptForCurrentAuthority(f: Fixture) {
  const authority = resultArtifactAuthority(f);
  const checks = authority.checks.map(successfulCheckResult);
  const evaluated = evaluateAsRecorded(authority, {
    ...authority,
    kind: "wave-completion-suite-result",
    checks,
  });
  if (evaluated.kind !== "accepted") throw new Error("replacement receipt fixture must be accepted");
  return evaluated.receipt;
}

async function publishRawResultArtifact(f: Fixture, raw: unknown): Promise<void> {
  const published = await f.handle.publishArtifactSet([{
    relativePath: resultArtifactRelativePath(f),
    bytes: [...new TextEncoder().encode(typeof raw === "string" ? raw : JSON.stringify(raw))],
  }]);
  if (!published.ok) throw new Error(published.error.message);
}

async function removeActiveReceipt(f: Fixture): Promise<void> {
  await f.manager.update((locked) => {
    const { active_wave_completion_suite: _removed, ...withoutReceipt } = locked;
    return withoutReceipt;
  });
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("modern Wave completion suite shell", () => {
  it("treats only an absent completion counter as zero", () => {
    const root = canonicalTempDir("loom-wave-suite-counter-");
    roots.push(root);
    expect(reportCount(root)).toBe(0);
    const path = join(root, ".loom/completion-reports/result.txt");
    mkdirSync(path, { recursive: true });

    let observed: unknown;
    try {
      reportCount(root);
    } catch (cause) {
      observed = cause;
    }
    expect(observed).toBeInstanceOf(Error);
    if (!(observed instanceof Error)) throw new Error("counter failure must preserve an Error cause");
    expect(observed.message).toContain(path);
    expect(observed.cause).toMatchObject({ code: "EISDIR" });
  });

  it("rejects report exclusions outside the protected completion-report root", () => {
    const parsed = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1,
      kind: "loom-verification-manifest",
      checks: [{
        id: "project:laundered-report",
        scope: "wave",
        executable: "node",
        args: ["completion-check.mjs", "success"],
        cwd: ".",
        timeoutMs: 5_000,
        report: { kind: "required-file", path: "source.ts" },
      }],
    })));
    expect(parsed).toMatchObject({
      ok: false,
      error: { errors: [expect.stringContaining(".loom/completion-reports/")] },
    });
  });

  it("executes in the Run Directory repository from an outside cwd, publishes, installs, and reuses", async () => {
    const f = fixture("success");
    const first = await ensure(f);
    expect(first, JSON.stringify(first)).toMatchObject({
      ok: true,
      value: { disposition: "installed" },
    });
    expect(reportCount(f.root)).toBe(1);

    const receipt = f.manager.load().active_wave_completion_suite;
    expect(receipt).toBeDefined();
    const artifact = join(
      f.handle.runDirectory,
      "artifacts/completion-suites",
      receipt!.suiteDigest,
      `${receipt!.workspaceDigest}.json`,
    );
    const published = JSON.parse(readFileSync(artifact, "utf8")) as { checks: unknown[] };
    expect(published.checks).toHaveLength(2);

    const repeated = await ensure(f);
    expect(repeated).toMatchObject({ ok: true, value: { disposition: "reused" } });
    expect(reportCount(f.root)).toBe(1);
  });

  it("returns semantic categories for nonzero and missing-report outcomes without installing a receipt", async () => {
    for (const mode of ["nonzero", "missing-report"] as const) {
      const f = fixture(mode);
      const result = await ensure(f);
      expect(result).toMatchObject({
        ok: false,
        error: {
          diagnostic: {
            categories: ["semantic"],
            checkIds: ["project:completion"],
          },
        },
      });
      expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
    }
  });

  it("says of a missing report what is at its path and what to do, also when the stored result answers", async () => {
    const f = fixture("missing-report");
    const report = describeMissingReport({ kind: "missing", path: ".loom/completion-reports/result.txt", found: "nothing" }, { exitCode: 0, signal: null });
    const blocked = { ok: false, error: { diagnostic: {
      message: `Wave completion suite rejected: missing-report\n  - project:completion: ${report}`,
    } } };
    expect(await ensure(f)).toMatchObject(blocked);
    expect(await ensure(f)).toMatchObject(blocked);
  });

  it("leaves infrastructure failures unpublished so environment repair can retry", async () => {
    const f = fixture("spawn-failure", false);
    const relativePath = resultArtifactRelativePath(f);
    const failed = await ensure(f);
    expect(failed).toMatchObject({
      ok: false,
      error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:completion"] } },
    });
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
    expect(f.handle.readArtifactBytes(relativePath)).toEqual({ ok: true, value: null });

    const repairedExecutable = join(f.root, ".loom/bin/node");
    mkdirSync(dirname(repairedExecutable), { recursive: true });
    writeFileSync(repairedExecutable, "#!/usr/bin/env node\nprocess.exit(0);\n");
    chmodSync(repairedExecutable, 0o755);
    expect(await ensure(f)).toMatchObject({
      ok: true,
      value: { disposition: "installed" },
    });
    const persisted = f.handle.readArtifactBytes(relativePath);
    expect(persisted.ok && persisted.value !== null).toBe(true);
  });

  it("loom#280: a class-level error is an unpublished infrastructure failure naming class and exception; a resume after repair accepts", async () => {
    const f = fixture("surefire-class-level");
    const relativePath = resultArtifactRelativePath(f);
    const failed = await ensure(f);
    expect(failed).toMatchObject({
      ok: false,
      error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:completion"] } },
    });
    if (failed.ok) return;
    expect(failed.error.diagnostic.message).toBe(
      "Wave completion suite infrastructure failure: class-level-error\n" +
      "  - project:completion: com.acme.ReaderIT failed outside any one test (a class-level error): " +
      "org.testcontainers.containers.ContainerLaunchException: Container startup failed for image postgres:16",
    );
    // Not the terminal semantic rejection a non-zero exit alone would be: the result slot stays free.
    expect(f.handle.readArtifactBytes(relativePath)).toEqual({ ok: true, value: null });
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();

    write(f.root, ".loom/bin/environment-repaired", "docker is up\n");
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
  });

  it("blocks, publishing nothing, while a check runs out of time, and accepts the Wave once a resume of the same run finishes", async () => {
    const f = contractFixture("busy:junit:AS-001=pass,AS-002=fail", "claimant-wave");
    const stopped = await ensure(f, runBriefly);
    // The report cut short lacks the due acceptance test, and the message does not say that it was rejected.
    expect(stopped).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["project:completion"],
      message: "Wave completion suite infrastructure failure: timed-out\n" +
        "  - project:completion: stopped at its time limit of 5000 ms, so it decided nothing\n" +
        "  - a check that ran out of time blocks the gate until it finishes: free the machine of other work, then resume this run, " +
        "which runs the suite again\n" +
        "  - project:completion: if a free machine does not help and the check does not hang, ask the user to raise its limit, then resume this run: " +
        "helper orchestration raise-time-limit --check project:completion --timeout-ms <more than 5000> --reason '<why>'\n" +
        "  - the acceptance tests were not judged, because a check that must write a report did not finish",
    } } });
    expect(f.handle.readArtifactBytes(resultArtifactRelativePath(f))).toEqual({ ok: true, value: null });
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
    expect(await ensure(f, runBriefly)).toEqual(stopped);

    write(f.root, ".loom/bin/machine-free", "\n");
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(f.manager.load().active_wave_completion_suite).toMatchObject({ runId: f.handle.runId });
  }, 30_000);

  describe("over a result an older engine published although a check ran out of time", () => {
    const publishTimedOut = async (f: Fixture, overrides: object = {}) => publishRawResultArtifact(f, {
      ...resultArtifactAuthority(f),
      kind: "wave-completion-suite-result",
      checks: resultArtifactAuthority(f).checks.map((check) => check.kind === "project-command"
        ? { ...successfulCheckResult(check), outcome: { ...successfulCheckResult(check).outcome, timedOut: true } }
        : successfulCheckResult(check)),
      ...overrides,
    });
    const observed = (f: Fixture) => observeCurrentWaveCompletionResult(f.handle, f.manager.load(), observeCurrentWaveWorkspace(f.manager.load(), f.root));

    it.each<[string, object]>([
      ["success", { ok: true, value: { disposition: "installed" } }],
      ["nonzero", { ok: false, error: { diagnostic: { categories: ["semantic"], checkIds: ["project:completion"] } } }],
    ])("runs the suite again, keeps that result, and replays the new one: %s", async (mode, outcome) => {
      const f = fixture(mode);
      await publishTimedOut(f);
      const old = f.handle.readArtifactBytes(resultArtifactRelativePath(f));
      expect(observed(f)).toEqual({ kind: "absent" });

      expect(await ensure(f)).toMatchObject(outcome);
      expect(reportCount(f.root)).toBe(1);
      expect(f.handle.readArtifactBytes(resultArtifactRelativePath(f))).toEqual(old);
      expect(observed(f)).toMatchObject({ kind: "observed", result: { checks: expect.arrayContaining([
        expect.objectContaining({ checkId: "project:completion", outcome: expect.objectContaining({ timedOut: false }) }),
      ]) } });

      await removeActiveReceipt(f);
      expect(await ensure(f)).toMatchObject(outcome);
      expect(reportCount(f.root)).toBe(1);
    });

    it("still blocks when that result is not the authorized suite's", async () => {
      const f = fixture("success");
      await publishTimedOut(f, { workspaceDigest: "f".repeat(64) });
      expect(await ensure(f)).toMatchObject({ ok: false, error: { diagnostic: {
        categories: ["artifact"], message: expect.stringContaining(`${resultArtifactRelativePath(f)}: persisted completion result conflicts`),
      } } });
      expect(reportCount(f.root)).toBe(0);
    });

    it("still blocks, naming the check, when one without a time limit is said to have run out of time", async () => {
      const f = fixture("success");
      await publishTimedOut(f, { checks: resultArtifactAuthority(f).checks.map(successfulCheckResult).map((check) =>
        check.checkId === "loom:full-tier-lint" ? { ...check, outcome: { ...check.outcome, timedOut: true } } : check) });
      expect(await ensure(f)).toMatchObject({ ok: false, error: { diagnostic: {
        categories: ["artifact"], checkIds: ["loom:full-tier-lint"], message: expect.stringContaining("timeout-without-limit"),
      } } });
    });

    it("names the slot it cannot read, to the gate and to status", async () => {
      const f = fixture("success");
      const path = resultArtifactRelativePath(f);
      mkdirSync(join(f.handle.runDirectory, "artifacts", path), { recursive: true });
      expect(observed(f)).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(`completion result artifact ${path} is unreadable: `) });
      expect(await ensure(f)).toMatchObject({ ok: false, error: { diagnostic: {
        categories: ["artifact"], message: expect.stringContaining(`completion result artifact ${path} is occupied but unreadable: `),
      } } });
    });
  });

  it("recovers an accepted receipt from its immutable result after a publication-to-state crash", async () => {
    const f = fixture("success");
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(reportCount(f.root)).toBe(1);

    await removeActiveReceipt(f);
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();

    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(f.manager.load().active_wave_completion_suite).toBeDefined();
    expect(reportCount(f.root)).toBe(1);
  });

  it("replays a persisted exact semantic rejection without rerunning checks", async () => {
    const f = fixture("nonzero");
    const first = await ensure(f);
    expect(first).toMatchObject({
      ok: false,
      error: { diagnostic: { categories: ["semantic"], checkIds: ["project:completion"] } },
    });
    expect(reportCount(f.root)).toBe(1);

    const replayed = await ensure(f);
    expect(replayed).toEqual(first);
    expect(reportCount(f.root)).toBe(1);
  });

  it.each([
    "malformed",
    "stale",
    "authority-rejected",
    "infrastructure-failure",
  ] as const)("blocks an occupied %s result artifact without executing commands", async (variant) => {
    const f = fixture("success");
    if (variant === "malformed") {
      await publishRawResultArtifact(f, "{not-json");
    } else {
      const authority = resultArtifactAuthority(f);
      const staleWorkspaceDigest = authority.workspaceDigest === "f".repeat(64)
        ? "e".repeat(64)
        : "f".repeat(64);
      const checks = variant === "infrastructure-failure"
        ? authority.checks.map((check) => ({
            checkId: check.checkId,
            scope: "wave",
            outcome: check.kind === "project-command"
              ? { kind: "spawn-failed", message: "persisted spawn failure" }
              : {
                  kind: "observed",
                  exitCode: 0,
                  timedOut: false,
                  signal: null,
                  report: { kind: "not-required" },
                },
          }))
        : [];
      await publishRawResultArtifact(f, {
        ...authority,
        kind: "wave-completion-suite-result",
        ...(variant === "stale" ? { workspaceDigest: staleWorkspaceDigest } : {}),
        checks,
      });
    }

    expect(await ensure(f)).toMatchObject({
      ok: false,
      error: { diagnostic: { categories: ["artifact"] } },
    });
    expect(reportCount(f.root)).toBe(0);
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
  });

  it("carries the full-tier lint's refusal into the diagnostic, and names how to reproduce it on replay", async () => {
    const f = lintFixture("refused");
    const first = await ensure(f);
    expect(first).toMatchObject({
      ok: false,
      error: { diagnostic: { categories: ["semantic"], checkIds: ["loom:full-tier-lint"] } },
    });
    if (first.ok) return;
    const message = first.error.diagnostic.message;
    expect(message).toContain("Wave completion suite rejected: non-zero-exit");
    expect(message).toContain("loom:full-tier-lint: 🚫 WAVE-GATE LINT");
    expect(message).toContain("no-console-log");
    // A plain project carries no lint rules of its own, so there is no skew to name.
    expect(message).not.toContain("runtime skew");

    const replayed = await ensure(f);
    if (replayed.ok) throw new Error("a replayed rejection must still block");
    expect(replayed.error.diagnostic.checkIds).toEqual(["loom:full-tier-lint"]);
    expect(replayed.error.diagnostic.message).toContain("run `helper lint-wave-gate` for the refusal");
  });

  it("names why the full-tier lint itself could not run", async () => {
    const f = fixture("success");
    await f.manager.update((graph) => ({ ...graph, tasks: graph.tasks.map((task) => ({ ...task, files_modified: ["../outside.ts"] })) }));
    expect(await ensure(f)).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["loom:full-tier-lint"],
      message: expect.stringMatching(/^Wave completion suite infrastructure failure: spawn-failed\nloom:full-tier-lint: 🚫 WAVE-GATE LINT ENGINE ERROR: .*must identify a file inside the repository/u),
    } } });
  });

  it("names lint runtime skew when the gated Loom checkout's rules differ from the loaded runtime's", async () => {
    const result = await ensure(lintFixture("refused-under-skew"));
    if (result.ok) throw new Error("a refused lint must block");
    const message = result.error.diagnostic.message;
    expect(message).toContain("no-console-log");
    expect(message).toContain("runtime skew, not a code defect");
    // Which rule files the note names first depends on the runtime's own tree
    // (it names eight in path order; lint-runtime-skew.test.ts pins that), so
    // assert only that it names the rule files and not some other path.
    expect(message).toMatch(/differ from this branch's for (?:engine\/src\/linter|lint-rules)\//);
    // The note leads the refusal, so the gate's bounded copy of a long refusal keeps it.
    expect(message.indexOf("runtime skew")).toBeLessThan(message.indexOf("no-console-log"));
  });

  it("blocks a workspace-mutating check before artifact or receipt installation", async () => {
    const f = fixture("mutate-workspace");
    const result = await ensure(f);
    expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["workspace"] } } });
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
  });

  it("clears a stale receipt under authority before rerunning and leaves the replacement reusable", async () => {
    const f = fixture("success");
    const initial = await ensure(f);
    expect(initial, JSON.stringify(initial)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    const firstDigest = f.manager.load().active_wave_completion_suite!.workspaceDigest;
    write(f.root, "source.ts", "export const value = 3;\n");

    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    const replacement = f.manager.load().active_wave_completion_suite!;
    expect(replacement.workspaceDigest).not.toBe(firstDigest);
    expect(reportCount(f.root)).toBe(2);
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "reused" } });
    expect(reportCount(f.root)).toBe(2);
  });

  it("rejects stale-receipt clearing after a concurrent protected-state transition", async () => {
    const f = fixture("success");
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    write(f.root, "source.ts", "export const value = 4;\n");
    const staleGraph = f.manager.load();
    const replacementReceipt = acceptedReceiptForCurrentAuthority(f);
    await f.manager.update((locked) => ({
      ...locked,
      active_wave_completion_suite: replacementReceipt,
    }));
    const mustNotRun: RunCompletionCheck = async () => {
      throw new Error("completion check must not run after stale receipt CAS failure");
    };

    const result = await ensureWaveCompletionSuite({
      handle: f.handle,
      manager: f.manager,
      graph: manifestedGraphFixture(staleGraph),
      registration: f.registration,
      runCompletionCheck: mustNotRun,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostic: {
          categories: ["state"],
          message: expect.stringContaining("concurrent completion receipt replaced"),
        },
      },
    });
    expect(f.manager.load().active_wave_completion_suite).toEqual(replacementReceipt);
    expect(reportCount(f.root)).toBe(1);
  });

  it("clears no stale receipt, and runs no check, once the gate moved on", async () => {
    const f = fixture("success");
    expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
    write(f.root, "source.ts", "export const value = 4;\n");
    const staleGraph = manifestedGraphFixture(f.manager.load());
    await f.manager.update(({ active_wave_completion_suite: _receipt, ...locked }) => advanceActiveRegistration(locked));

    const result = await ensureWaveCompletionSuite({
      handle: f.handle, manager: f.manager, graph: staleGraph, registration: f.registration,
      runCompletionCheck: async () => { throw new Error("no check may run"); },
    });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["state"],
      message: "protected Wave registration, verification manifest, time limits or owner obligations changed before stale receipt clearing",
    } } });
    expect(reportCount(f.root)).toBe(1);
  });

  it("rejects receipt installation after a fake check advances protected state", async () => {
    const f = fixture("success");
    const runCompletionCheck = successfulFakeCompletionCheck(async () => {
      await f.manager.update(advanceActiveRegistration);
    });

    const result = await ensureWaveCompletionSuite({
      handle: f.handle,
      manager: f.manager,
      graph: manifestedGraphFixture(f.manager.load()),
      registration: f.registration,
      runCompletionCheck,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostic: {
          categories: ["state"],
          message: expect.stringContaining("changed before receipt installation"),
        },
      },
    });
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
    expect(reportCount(f.root)).toBe(0);
  });

  it("requires an authority start path for workspace observation", () => {
    const f = fixture("success");
    const outside = canonicalTempDir("loom-wave-suite-no-git-");
    roots.push(outside);
    expect(observeCurrentWaveWorkspace(f.manager.load(), outside)).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("Git resolve-root failed"),
    });
    expect(observeCurrentWaveWorkspace(f.manager.load(), f.handle.runDirectory)).toMatchObject({
      kind: "observed",
    });
  });

  it("fails closed when Run Directory and protected TaskGraph repository authority differ", async () => {
    const f = fixture("success");
    const foreignRepository = canonicalTempDir("loom-wave-suite-foreign-git-");
    roots.push(foreignRepository);
    git(foreignRepository, "init", "-q");
    const foreignRunsRoot = join(foreignRepository, ".claude/reviews/wave-gate-runs");
    mkdirSync(foreignRunsRoot, { recursive: true });
    const foreignHandle = createRunDirectory(foreignRunsRoot, f.handle.runId);
    if (!foreignHandle.ok) throw new Error(foreignHandle.error.message);

    const result = await ensureWaveCompletionSuite({
      handle: foreignHandle.value,
      manager: f.manager,
      graph: manifestedGraphFixture(f.manager.load()),
      registration: f.registration,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostic: {
          categories: ["authority"],
          message: expect.stringContaining("differs from protected TaskGraph repository"),
        },
      },
    });
    expect(reportCount(f.root)).toBe(0);
    expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
  });

  describe("acceptance contracts at the Wave Gate", () => {
    /** The project check's recorded outcome in the installed receipt. */
    const completionOutcome = (graph: TaskGraph) =>
      graph.active_wave_completion_suite?.checks.find(({ checkId }) => checkId === "project:completion")?.outcome;

    it("accepts the contract Wave's expected RED, installing only the receipt; completion stamps the Acceptance Freeze", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      const result = await ensure(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const graph = f.manager.load();
      expect(completionOutcome(graph)).toMatchObject({ exitCode: 1 });
      expect(graph.acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "reused" } });
      expect(commitCompletion(f).acceptance_contracts?.[0]?.freeze).toEqual(contractFreeze("claimant-wave"));
    });

    it("completes a contract Wave an older engine already froze at receipt installation without re-stamping it", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      await f.manager.update((locked) => ({
        ...locked,
        acceptance_contracts: locked.acceptance_contracts?.map((entry) => ({ ...entry, freeze: contractFreeze("claimant-wave") })),
      }));
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "reused" } });
      expect(commitCompletion(f).acceptance_contracts?.[0]?.freeze).toEqual(contractFreeze("claimant-wave"));
    });

    describe("runtime seams a later Wave writes (ADR-0140)", () => {
      const WORLD = "tests/support/world.ts";
      const SEAMED_SOURCE = `import { world } from "./support/world";\n${ACCEPTANCE_SOURCE}`;
      /** CT-1 declares one seam; T3 (Wave 3, pending) lists the world when `owned`. */
      const seamed = (graph: TaskGraph, owned: boolean): TaskGraph => ({
        ...graph,
        tasks: graph.tasks.map((task) => task.id === "T3" && owned ? { ...task, file_list: ["src/second.ts", WORLD] } : task),
        acceptance_contracts: graph.acceptance_contracts?.map((entry) => ({ ...entry, runtimeSeams: [{ symbol: "serveRequest", source: "host" }] })),
      });
      const seamedFixture = (world: string): Fixture => {
        const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
        write(f.root, ACCEPTANCE_FILE, SEAMED_SOURCE);
        write(f.root, WORLD, world);
        return f;
      };

      it("the start preflight refuses with the completion's sentence while no later Task owns the world", () => {
        const f = seamedFixture("export const world = () => { throw new Error('unimplemented: world'); };\n");
        const preflight = preflightWaveGateRuntimeSeams(seamed(f.manager.load(), false), 1, f.root);
        expect(preflight).toEqual({ kind: "refused", message: expect.stringContaining(
          "wave 1's Wave Gate would refuse its completion for runtime seams, so it cannot start: CT-1: acceptance tests must run " +
          `through the production path; '${ACCEPTANCE_FILE}' and its support modules ('${WORLD}') do not reference runtime seam serveRequest (host)`) });
      });

      it("the start preflight clears with the deferral when a later Task owns the world, and clears plainly once the world names the seam", () => {
        const stub = seamedFixture("export const world = () => { throw new Error('unimplemented: world'); };\n");
        expect(preflightWaveGateRuntimeSeams(seamed(stub.manager.load(), true), 1, stub.root)).toEqual({
          kind: "clear",
          deferrals: [`CT-1: runtime seams deferred at Wave 1 to its first GREEN judgement (ADR-0140); '${ACCEPTANCE_FILE}' and its ` +
            `support modules do not yet reference serveRequest; a later Wave writes '${WORLD}' (T3, Wave 3)`],
        });
        const named = seamedFixture("export const world = () => serveRequest();\n");
        expect(preflightWaveGateRuntimeSeams(seamed(named.manager.load(), false), 1, named.root)).toEqual({ kind: "clear", deferrals: [] });
      });

      it("the contract Wave's completion freezes RED and records the deferral", async () => {
        const f = seamedFixture("export const world = () => { throw new Error('unimplemented: world'); };\n");
        expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
        const paused = atAdvisoryPause(seamed(f.manager.load(), true), []);
        const readiness = deriveWaveReadiness(paused, { ...GATE_DEPS, ...observeWaveCompletionWorkspace(paused, f.handle.runDirectory) });
        if (!readiness.ok) throw new Error(readiness.error.reasons.map(({ message }) => message).join("; "));
        const committed = commitWaveGateCompletion(readiness.value);
        if (!committed.ok) throw new Error(committed.error.message);
        expect(committed.value.graph.acceptance_contracts?.[0]).toMatchObject({
          freeze: { state: "frozen", wave: 1 },
          runtimeSeamDeferral: { wave: 1, files: [{ path: ACCEPTANCE_FILE, seams: ["serveRequest"], owners: [{ task: "T3", wave: 3, module: WORLD }] }] },
        });
      });
    });

    it("refuses completion when the frozen paths cannot be observed to stamp", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      expect(() => commitCompletion(f, { currentFrozenPaths: new Map() })).toThrow(
        `Acceptance Freeze refused: CT-1: frozen paths could not be read to stamp the freeze: '${ACCEPTANCE_FILE}' (not observed)`,
      );
    });

    it("refuses completion when the frozen paths' repository cannot be resolved", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const outside = canonicalTempDir("loom-wave-suite-freeze-no-git-");
      roots.push(outside);
      const unresolved = observeCompletionFrozenPaths(f.manager.load(), outside);
      expect([...unresolved.entries()]).toEqual([[ACCEPTANCE_FILE, {
        kind: "unreadable",
        reason: expect.stringContaining("repository authority is unavailable: Git resolve-root failed"),
      }]]);
      expect(() => commitCompletion(f, { currentFrozenPaths: unresolved })).toThrow(
        `Acceptance Freeze refused: CT-1: frozen paths could not be read to stamp the freeze: '${ACCEPTANCE_FILE}' ` +
        "(repository authority is unavailable: Git resolve-root failed",
      );
      expect(f.manager.load().acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
    });

    it("fails readiness, freezing nothing, when a frozen file changes after its observation and before the workspace's", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const frozenFirst = observeCompletionFrozenPaths(f.manager.load(), f.handle.runDirectory);
      write(f.root, ACCEPTANCE_FILE, `${ACCEPTANCE_SOURCE}// changed between the two reads\n`);
      const workspaceAfter = observeCurrentWaveWorkspace(f.manager.load(), f.handle.runDirectory);
      expect(() => commitCompletion(f, { currentFrozenPaths: frozenFirst, currentWaveWorkspace: workspaceAfter }))
        .toThrow("accepted Wave completion suite is stale");
      expect(f.manager.load().acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
    });

    it("stamps the bytes the receipt judged when a frozen file changes after both ordered observations", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const observed = observeWaveCompletionWorkspace(f.manager.load(), f.handle.runDirectory);
      write(f.root, ACCEPTANCE_FILE, `${ACCEPTANCE_SOURCE}// changed after both reads\n`);
      expect(commitCompletion(f, observed).acceptance_contracts?.[0]?.freeze).toEqual(contractFreeze("claimant-wave"));
    });

    it("names an advisory on the contract's acceptance file at the advisory pause, because nothing is frozen yet", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const paused = atAdvisoryPause(f.manager.load(), [advisoryOn(ACCEPTANCE_FILE)]);
      const status = deriveLoomStatusFromParsedGraph(
        { ok: true, value: paused },
        { ...GATE_DEPS, currentWaveWorkspace: observeCurrentWaveWorkspace(paused, f.root) },
        null,
        { kind: "present", runId: f.handle.runId, path: f.handle.runDirectory, advisoryApproval: { kind: "not-approved" } },
      );
      expect(status.next.action.kind, JSON.stringify(status.next)).toBe("await-user");
      expect(status.facts.waveCompletionSuiteReadiness).toMatchObject({ kind: "known", value: { kind: "accepted" } });
      expect(status.next.reasons).toContainEqual(expect.objectContaining({
        kind: "acceptance-freeze-pending",
        message: expect.stringContaining(`comment-analyzer-1 (T1, CT-1: ${ACCEPTANCE_FILE})`),
      }));
    });

    it("leaves an abandoned contract Wave unfrozen, so the reopened contract Task's fix gates and freezes with no drift", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      await abandonRun(f);
      const settled = f.manager.load().tasks.find(({ id }) => id === "T1")!;
      const reopen = parseTaskReopeningArgs(["--wave", "1", "--task", "T1", "--reason", "comment-analyzer-1: fix the assertion"]);
      if (!reopen.ok) throw new Error(reopen.error);
      await f.manager.update((locked) => {
        const reopened = reopenImplementedTasks(locked, reopen.value);
        if (!reopened.ok || reopened.value.kind !== "reopened") throw new Error(`T1 not reopened: ${JSON.stringify(reopened)}`);
        return reopened.value.graph;
      });
      const reopenedGraph = f.manager.load();
      expect(reopenedGraph.tasks.find(({ id }) => id === "T1")).toMatchObject({ status: "pending", revalidation_required: true });
      expect(reopenedGraph.acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });

      // The re-dispatched contract Task fixes the acceptance file and settles again.
      const fixedSource = `${ACCEPTANCE_SOURCE}// fixed after the advisory\n`;
      write(f.root, ACCEPTANCE_FILE, fixedSource);
      await f.manager.update((locked) => ({ ...locked, tasks: locked.tasks.map((entry) => entry.id === "T1" ? settled : entry) }));
      const successor = await registerSuccessor(f);
      const result = await ensure(successor);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      expect(f.manager.load().acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
      expect(commitCompletion(successor).acceptance_contracts?.[0]?.freeze).toEqual({
        ...contractFreeze("claimant-wave"),
        paths: [{ path: ACCEPTANCE_FILE, sha256: contentDigest(fixedSource) }],
      });
    });

    describe("a contract revised after a claimant's Wave completed (ADR-0197)", () => {
      const EARLY = "src/early.ts";
      const TYPES = "src/payload-types.ts";
      const TYPES_SOURCE = 'export type Payload = Readonly<{ kind: "won" }> | Readonly<{ kind: "lost" }>;\n';

      const settledTask = (id: string, settled: Pick<Task, "file_list" | "spec_anchors"> & Readonly<{ proof: ReturnType<typeof satisfiedProof> }>): Task =>
        taskFixture({ id, description: id, agent: "code-implementer-agent", wave: 1, depends_on: [], status: "completed", review_status: "passed", ...settled });

      /** Wave 1 also settled T0, the claimant of AS-003 over `early`; CT-1 was revised since, and now declares a types file. */
      async function settledClaimant(mode: string, early: string): Promise<Fixture> {
        const f = contractFixture(mode, "after-revision");
        write(f.root, TYPES, TYPES_SOURCE);
        write(f.root, EARLY, early);
        const paths = [{ path: TYPES, sha256: contentDigest(TYPES_SOURCE) }, { path: ACCEPTANCE_FILE, sha256: ACCEPTANCE_DIGEST }] as const;
        await f.manager.update((graph) => ({
          ...graph,
          tasks: [
            settledTask("T1", { file_list: [TYPES, ACCEPTANCE_FILE], proof: satisfiedProof([TYPES, ACCEPTANCE_FILE], "not-owed") }),
            settledTask("T0", { file_list: [EARLY], proof: satisfiedProof([EARLY], ERA), spec_anchors: ["AS-003"] }),
            ...graph.tasks.filter(({ id }) => id !== "T1"),
          ],
          export_bindings: [],
          wave_gate_history: [completedWaveGateFixture({ runId: "run.wave-1", wave: 1 })],
          acceptance_contracts: [{
            ...CONTRACT, types: { kind: "file", path: TYPES }, acceptance: [{ path: ACCEPTANCE_FILE, anchors: ["AS-001", "AS-002", "AS-003"] }], freeze: { state: "revised", paths },
            revisions: [{ revision: 1, reason: "a variant was missing", previous: [{ path: TYPES, sha256: contentDigest("old") }, paths[1]], paths, revalidatedTaskIds: [] }],
          }],
        }));
        return f;
      }

      it("runs no check while a settled file breaks the revised types, and names the Task that may change it", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=pass", 'export type Payload = Readonly<{ kind: "won" }>;\n');
        const result = await ensure(f);
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false, error: { diagnostic: { categories: ["artifact"], checkIds: [] } } });
        if (result.ok) return;
        expect(result.error.diagnostic.message).toContain("code of completed Waves breaks a contract revised since, so the revision cannot be frozen:\n  - CT-1: src/early.ts:");
        expect(result.error.diagnostic.message).toMatch(/\nAbandon this Wave Gate run first; no command above is accepted while it is live\.$/u);
        expect(result.error.diagnostic.message).toContain(`(settled by T0 in Wave 1): helper orchestration add-task --sealed-file '${EARLY}'`);
      });

      it("reports only the drift when a frozen path drifted while a settled file breaks the revised types", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=pass", 'export type Payload = Readonly<{ kind: "won" }>;\n');
        write(f.root, ACCEPTANCE_FILE, `${ACCEPTANCE_SOURCE}// changed outside any Task\n`);
        const result = await ensure(f);
        expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["artifact"], checkIds: [] } } });
        const message = result.ok ? "" : result.error.diagnostic.message;
        expect(message).toContain(`frozen acceptance drifted: CT-1 '${ACCEPTANCE_FILE}' changed`);
        expect(message).not.toContain("code of completed Waves");
      });

      it("blocks as infrastructure, naming no added Task but the way to revise a contract file, when the settled files cannot be judged", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=pass", "export const early = 1;\n");
        const unreadable = "export type Payload = {{{\n";
        write(f.root, TYPES, unreadable);
        await f.manager.update((graph) => ({
          ...graph,
          acceptance_contracts: graph.acceptance_contracts?.map((entry): AcceptanceContract => {
            const paths = [{ path: TYPES, sha256: contentDigest(unreadable) }, { path: ACCEPTANCE_FILE, sha256: ACCEPTANCE_DIGEST }] as const;
            return { ...entry, freeze: { state: "revised", paths }, revisions: entry.revisions.map((revision) => ({ ...revision, paths })) };
          }),
        }));
        const result = await ensure(f);
        expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["infrastructure"], message: expect.stringContaining("could not be judged") } } });
        const message = result.ok ? "" : result.error.diagnostic.message;
        expect(message.endsWith(
          "\nResume this Wave Gate run once they can be judged. If a contract's own file is the cause, " +
          "abandon the run first: `helper revise-contract` is refused while it is live.",
        ), message).toBe(true);
        expect(message).not.toContain("add-task");
      });

      it("accepts the suite once the settled file conforms and its acceptance test passes", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=pass", 'export type { Payload } from "./payload-types";\n');
        const result = await ensure(f);
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      });

      it("names the settled claimant of an acceptance test that fails against the new bytes, when run and when replayed", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=fail", "export const early = 1;\n");
        const named = `CT-1: T0 claimed it in completed Wave 1. Abandon this Wave Gate run, then change the file that is wrong: ${EARLY}: helper orchestration add-task --sealed-file '${EARLY}'`;
        for (const attempt of ["run", "replayed"]) {
          const result = await ensure(f);
          expect(result.ok, attempt).toBe(false);
          expect(result.ok ? "" : result.error.diagnostic.message).toContain(named);
        }
      });

      it("names it, the failed test and the lint's refusal beside a check that could not be observed, as that result is published nowhere", async () => {
        const f = await settledClaimant("junit:AS-001=pass,AS-002=fail,AS-003=fail", "export const early = 1;\n");
        write(f.root, "src/noisy.ts", NOISY_SOURCE);
        await f.manager.update((graph) => ({ ...graph, tasks: graph.tasks.map((task) => task.id === "T2" ? { ...task, files_modified: ["src/noisy.ts"] } : task) }));
        const unobserved: RunCompletionCheck = async (check, root) => {
          const run = await productionRunCompletionCheck(check, root);
          if (!run.ok || run.value.checkResult.outcome.kind !== "observed") return run;
          const { checkResult } = run.value;
          return { ok: true, value: { ...run.value, checkResult: { ...checkResult, outcome: { ...run.value.checkResult.outcome, exitCode: null } } } };
        };
        const result = await ensure(f, unobserved);
        expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:completion"] } } });
        const message = result.ok ? "" : result.error.diagnostic.message;
        expect(message).toContain("Wave completion suite infrastructure failure: incomplete-process-observation\n" +
          `  - CT-1: due acceptance testcases are not passing: 'payload > AS-003: decides AS-003' (${ACCEPTANCE_FILE})\n` +
          "  - CT-1: T0 claimed it in completed Wave 1. Abandon this Wave Gate run, then change the file that is wrong: ");
        expect(message).toContain("\nloom:full-tier-lint: 🚫 WAVE-GATE LINT");
        expect(message).toContain("no-console-log");
        expect(f.handle.readArtifactBytes(resultArtifactRelativePath(f))).toEqual({ ok: true, value: null });
      });
    });

    it("reads a Mocha report's absolute acceptance files against the repository: the contract Wave's RED is accepted", async () => {
      const f = contractFixture("mocha:AS-001=fail,AS-002=fail", "contract-wave");
      const result = await ensure(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      expect(completionOutcome(f.manager.load())).toMatchObject({ exitCode: 1 });
    });

    it("reads a Mocha report's absolute acceptance files against the repository: an already-passing testcase is named", async () => {
      const f = contractFixture("mocha:AS-001=pass,AS-002=fail", "contract-wave");
      expect(await ensure(f)).toMatchObject({
        ok: false,
        error: { diagnostic: { message: expect.stringContaining(`'payload > AS-001: decides AS-001' (${ACCEPTANCE_FILE})`) } },
      });
    });

    it("blocks a contract Wave whose acceptance already passes, naming the testcase", async () => {
      const f = contractFixture("junit:AS-001=pass,AS-002=fail", "contract-wave");
      const result = await ensure(f);
      expect(result).toMatchObject({
        ok: false,
        error: {
          diagnostic: {
            categories: ["semantic"],
            message: expect.stringContaining("acceptance testcases pass before any claimant implemented them"),
          },
        },
      });
      expect(f.manager.load().acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
    });

    it("accepts a claimant Wave whose due testcase passes while a pending one still fails, leaving the freeze alone", async () => {
      const f = contractFixture("junit:AS-001=pass,AS-002=fail", "claimant-wave");
      const result = await ensure(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      const graph = f.manager.load();
      expect(completionOutcome(graph)).toMatchObject({ exitCode: 1 });
      expect(graph.acceptance_contracts?.[0]?.freeze).toEqual(contractFreeze("claimant-wave"));
    });

    it("blocks a claimant Wave whose due testcase still fails, naming it", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "claimant-wave");
      expect(await ensure(f)).toMatchObject({
        ok: false,
        error: {
          diagnostic: {
            categories: ["semantic"],
            message: expect.stringContaining("due acceptance testcases are not passing: 'payload > AS-001: decides AS-001'"),
          },
        },
      });
      expect(f.manager.load().active_wave_completion_suite).toBeUndefined();
    });

    it("re-records the roster green at the first gate after a Contract Revision, freezing the revised bytes on completion", async () => {
      const f = contractFixture("junit:AS-001=pass,AS-002=fail", "after-revision");
      const result = await ensure(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { disposition: "installed" } });
      expect(f.manager.load().acceptance_contracts?.[0]?.freeze).toEqual(contractFreeze("after-revision"));
      expect(await ensure(f)).toMatchObject({ ok: true, value: { disposition: "reused" } });
      expect(commitCompletion(f).acceptance_contracts?.[0]?.freeze).toEqual({
        state: "frozen",
        wave: 2,
        paths: [{ path: ACCEPTANCE_FILE, sha256: ACCEPTANCE_DIGEST }],
        roster: [rosterEntry("AS-001"), rosterEntry("AS-002")],
      });
    });

    it("refuses to install when the protected contracts change while the checks run", async () => {
      const f = contractFixture("junit:AS-001=fail,AS-002=fail", "contract-wave");
      const runCompletionCheck: RunCompletionCheck = async (check, repositoryRoot) => {
        const execution = await productionRunCompletionCheck(check, repositoryRoot);
        await f.manager.update((locked) => ({
          ...locked,
          acceptance_contracts: locked.acceptance_contracts?.map((contract) => ({ ...contract, title: "Payload (retitled)" })),
        }));
        return execution;
      };
      const result = await ensureWaveCompletionSuite({
        handle: f.handle,
        manager: f.manager,
        graph: manifestedGraphFixture(f.manager.load()),
        registration: f.registration,
        runCompletionCheck,
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          diagnostic: {
            categories: ["state"],
            message: expect.stringContaining("protected acceptance contracts changed before receipt installation"),
          },
        },
      });
      const graph = f.manager.load();
      expect(graph.active_wave_completion_suite).toBeUndefined();
      expect(graph.acceptance_contracts?.[0]?.freeze).toEqual({ state: "awaiting-red" });
    });

    it("blocks with artifact drift once a frozen acceptance file changes outside any Task", async () => {
      const f = contractFixture("junit:AS-001=pass,AS-002=fail", "claimant-wave");
      expect(await ensure(f)).toMatchObject({ ok: true });
      write(f.root, ACCEPTANCE_FILE, "it.skip('AS-001: decides AS-001', () => {});\n");
      expect(await ensure(f)).toMatchObject({
        ok: false,
        error: {
          diagnostic: {
            categories: ["artifact"],
            message: expect.stringContaining(`frozen acceptance drifted: CT-1 '${ACCEPTANCE_FILE}' changed`),
          },
        },
      });
    });
  });

  it("fails closed when the protected TaskGraph path has no Git authority", async () => {
    const f = fixture("success");
    const outside = canonicalTempDir("loom-wave-suite-state-no-git-");
    roots.push(outside);
    const statePath = join(outside, "active_task_graph.json");
    writeFileSync(statePath, JSON.stringify(f.manager.load(), null, 2));
    chmodSync(statePath, 0o444);
    const manager = new StateManager(statePath);

    const result = await ensureWaveCompletionSuite({
      handle: f.handle,
      manager,
      graph: manifestedGraphFixture(manager.load()),
      registration: f.registration,
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostic: {
          categories: ["authority"],
          message: expect.stringContaining("TaskGraph repository authority is unavailable"),
        },
      },
    });
    expect(reportCount(f.root)).toBe(0);
    expect(manager.load().active_wave_completion_suite).toBeUndefined();
  });
});
