/**
 * A completion check answered from its last clean pass (ADR-0194), through the
 * real suite shell: a real repository, State File and Run Directories, and a
 * fake process runner that counts what ran.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALL_END } from "../../../src/orchestration/call-end";
import { obeyed } from "../../fixtures/ended-call";
import { sha256Bytes } from "../../../src/core/digest";
import { redThenGreenEra } from "../../../src/core/proof-obligations";
import type { AcceptanceContract } from "../../../src/core/acceptance-contract";
import type { PassingReport } from "../../../src/core/completion-suite";
import { ensureWaveCompletionSuite, type RunCompletionCheck } from "../../../src/handlers/helpers/wave-completion-suite";
import { createRunDirectory, openRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../src/state-manager";
import { parseNewTestEvidence, type TaskGraph } from "../../../src/types";
import { parseArtifactDigest } from "../../../src/core/orchestration-contract";
import { contentDigest } from "../../fixtures/acceptance-fixtures";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { frozenDocument } from "../../fixtures/manifest-documents";
import { present, value } from "../../fixtures/parse-result";
import { activeWaveGateFixture, manifestedGraphFixture, satisfiedProof } from "../../fixtures/task-lifecycle";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(present("a fixture root", roots.pop()), { recursive: true, force: true });
});

const REPORT = ".loom/completion-reports/slow.xml";
const AUTHORITY = "a".repeat(64);
const checkOf = (id: string, overrides: object) =>
  ({ id, scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs: 1000, report: { kind: "not-required" }, ...overrides });
const manifestOf = (slow: object, besideChecks: object = {}) => frozenDocument({ ...besideChecks, checks: [
  checkOf("project:plain", {}),
  checkOf("project:slow", { report: { kind: "required-file", path: REPORT }, ...slow }),
] });
const DECLARED = manifestOf({ unaffectedBy: ["docs"] });

const ACCEPTANCE_FILE = "docs/payload.acceptance.test.ts";
const ACCEPTANCE_SOURCE = "it('AS-001: decides AS-001', () => {});\n";
/** A contract whose acceptance file lies under `docs`, a path the slow check declares cannot affect it. */
const contractFrozenOver = (source: string): AcceptanceContract => ({
  schemaVersion: 1, id: "CT-1", title: "Payload", statement: "One valid call wins.", contractTask: "T1",
  types: { kind: "none", reason: "no shared surface" }, acceptance: [{ path: ACCEPTANCE_FILE, anchors: ["AS-001"] }],
  supportedDomain: null, revisions: [],
  freeze: {
    state: "frozen", wave: 1, paths: [{ path: ACCEPTANCE_FILE, sha256: contentDigest(source) }],
    roster: [{ file: ACCEPTANCE_FILE, name: "payload > AS-001: decides AS-001", anchors: ["AS-001"] }],
  },
});
const FROZEN = contractFrozenOver(ACCEPTANCE_SOURCE);
const junit = (testcase: string, errors = 0) => `<testsuites><testsuite name="s" tests="1" failures="0" errors="${errors}">${testcase}</testsuite></testsuites>`;

type Repository = Readonly<{ root: string; manager: StateManager; write: (path: string, text: string) => void }>;

function repository(manifest = DECLARED, contract?: AcceptanceContract): Repository {
  const root = canonicalTempDir("loom-suite-reuse-");
  roots.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  execFileSync("git", ["-C", root, "init", "-q"]);
  write(".gitignore", ".loom/completion-reports/\n");
  write("source.ts", "export const value = 1;\n");
  write("docs/guide.md", "one\n");
  if (contract !== undefined) write(ACCEPTANCE_FILE, ACCEPTANCE_SOURCE);
  const era = redThenGreenEra(manifest);
  const contracted = contract !== undefined;
  const wave = contracted ? 2 : 1;
  const graph: TaskGraph = {
    current_phase: "execute", current_wave: wave, phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
    tasks: [
      ...(contracted ? [{
        id: "T1", description: "write the contract", agent: "code-implementer-agent", wave: 1, status: "completed" as const,
        proof: satisfiedProof([ACCEPTANCE_FILE], "not-owed"), depends_on: [], file_list: [ACCEPTANCE_FILE],
        review_status: "passed" as const, critical_findings: [], advisory_findings: [],
      }] : []),
      {
        id: `T${wave}`, description: "run the suite", agent: "code-implementer-agent", wave, status: "implemented",
        proof: satisfiedProof([], era), depends_on: contracted ? ["T1"] : [], test_result: { verdict: "trusted-pass" },
        ...(contracted ? { spec_anchors: ["AS-001"] } : {}),
        new_test_observation: parseNewTestEvidence(true, "fixture new-test evidence"),
        review_status: "pending", critical_findings: [], advisory_findings: [],
      },
    ],
    wave_gates: {}, verification_manifest: manifest,
    ...(contracted ? { acceptance_contracts: [contract] } : {}),
  };
  write(".claude/state/active_task_graph.json", JSON.stringify(graph));
  const statePath = join(root, ".claude/state/active_task_graph.json");
  chmodSync(statePath, 0o444);
  return { root, manager: new StateManager(statePath), write };
}

/** The Wave Gate run `runId` over the repository: a fresh one, as one more review round starts it, or one that is resumed. */
async function gate({ root, manager }: Repository, runId: string): Promise<RunDirHandle> {
  const runsRoot = join(root, ".claude/reviews/wave-gate-runs");
  mkdirSync(runsRoot, { recursive: true });
  await manager.update(({ active_wave_completion_suite: _receipt, ...graph }) =>
    ({ ...graph, active_wave_gate: activeWaveGateFixture({ runId, wave: present("the Wave", graph.current_wave), authorityDigest: AUTHORITY, revision: 0, runsRoot }) }));
  const directory = join(runsRoot, runId);
  return value(existsSync(directory) ? openRunDirectory(runsRoot, directory) : createRunDirectory(runsRoot, runId));
}

/** What the fake runner does: each check's exit code, the check it cannot run, the one it stops at its time limit, the reports it writes, and what else happens while it runs. */
type Process = Readonly<{
  exits?: Readonly<Record<string, number>>; unrunnable?: string; stopped?: string; report?: string; duringRun?: (checkId: string) => void;
  /** The report of each check that does not write `report`. */
  reports?: Readonly<Record<string, string>>;
}>;
/** One suite over the repository in run `runId`: what it ran, what it answered, and what it left recorded. */
async function suite(repo: Repository, runId: string, { exits = {}, unrunnable, stopped, report = "<testsuites/>", reports = {}, duringRun = () => {} }: Process = {}) {
  const ran: string[] = [];
  const written = ({ checkId, reportPolicy }: Parameters<RunCompletionCheck>[0]): PassingReport => {
    if (reportPolicy.kind === "not-required") return { kind: "not-required" };
    const text = reports[checkId] ?? report;
    repo.write(reportPolicy.path, text);
    const bytes = new TextEncoder().encode(text);
    return { kind: "produced", path: reportPolicy.path, digest: value(parseArtifactDigest(sha256Bytes(bytes))), byteLength: bytes.byteLength };
  };
  const runCompletionCheck: RunCompletionCheck = async (check) => {
    ran.push(check.checkId);
    duringRun(check.checkId);
    if (check.checkId === unrunnable) return { ok: false, error: { kind: "containment-unsupported", message: "no process" } };
    const outcome = { kind: "observed" as const, exitCode: exits[check.checkId] ?? 0, timedOut: check.checkId === stopped, signal: null, report: written(check) };
    return { ok: true, value: {
      checkResult: { checkId: check.checkId, scope: "wave", outcome },
      diagnostics: { stdoutTail: "", stderrTail: "", stdoutTruncated: false, stderrTruncated: false },
    } };
  };
  const handle = await gate(repo, runId);
  const lines: string[] = [];
  // Each reading of the clock is a second after the last.
  let seconds = 0;
  const now = () => { seconds += 1; return 1000 * seconds; };
  const followerPorts = { now, writeLine: (line: string) => { lines.push(line); } };
  const before = manifestedGraphFixture(repo.manager.load());
  const wave = present("the Wave", before.current_wave);
  const result = await ensureWaveCompletionSuite({
    handle, manager: repo.manager, graph: before, registration: { input: { wave }, taskIds: [`T${wave}`], authorityDigest: AUTHORITY }, runCompletionCheck, followerPorts,
  });
  const graph = repo.manager.load();
  const receipt = graph.active_wave_completion_suite;
  const progress = lines.map((line): unknown => JSON.parse(line));
  return { ran, result, progress, passes: graph.completion_check_passes, receipt, slow: receipt?.checks.find(({ checkId }) => checkId === "project:slow") };
}

/** Rewrite the State File behind the suite's back, as a second writer would. */
function rewrite({ manager }: Repository, change: (graph: TaskGraph) => object): void {
  const path = manager.getPath();
  const changed = change(manager.load());
  chmodSync(path, 0o644);
  writeFileSync(path, JSON.stringify(changed));
  chmodSync(path, 0o444);
}

/** How the message says a check stopped at the fixture's limit of 1000 ms gets a longer one. */
const raiseLine = (checkId: string) =>
  `  - ${checkId}: if a free machine does not help and the check does not hang, ask the user to raise its limit, then resume this run: ` +
  `helper orchestration raise-time-limit --check ${checkId} --timeout-ms <more than 1000> --reason '<why>'`;

const BOTH = ["project:plain", "project:slow"];

describe("a completion check answered from its last clean pass", () => {
  it("is not run again by a later gate when only its declared paths changed", async () => {
    const repo = repository();
    const first = await suite(repo, "run.first");
    expect(first.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(first.ran).toEqual(BOTH);
    expect(first.passes).toMatchObject([{ checkId: "project:slow", runId: "run.first" }]);
    expect(first.slow).not.toHaveProperty("reusedFrom");

    repo.write("docs/guide.md", "two\n");
    const second = await suite(repo, "run.second");
    expect(second.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(second.ran).toEqual(["project:plain"]);
    expect(second.slow).toMatchObject({ reusedFrom: "run.first" });
    expect(second.passes).toEqual(first.passes);

    repo.write("source.ts", "export const value = 2;\n");
    const third = await suite(repo, "run.third");
    expect(third.ran).toEqual(BOTH);
    expect(third.passes).toMatchObject([{ checkId: "project:slow", runId: "run.third" }]);
  });

  it("is not run again by a later Wave's gate either", async () => {
    const repo = repository();
    await suite(repo, "run.wave-1");
    rewrite(repo, ({ active_wave_gate: _gate, active_wave_completion_suite: _receipt, ...graph }) => {
      const task = present("the Wave 1 Task", graph.tasks[0]);
      return { ...graph, current_wave: 2, tasks: [
        { ...task, status: "completed", review_status: "passed" },
        { ...task, id: "T2", wave: 2, depends_on: ["T1"] },
      ] };
    });
    repo.write("docs/guide.md", "two\n");
    const second = await suite(repo, "run.wave-2");
    expect(second.result).toMatchObject({ ok: true });
    expect(second.ran).toEqual(["project:plain"]);
    expect(second.receipt).toMatchObject({ wave: 2 });
    expect(second.slow).toMatchObject({ reusedFrom: "run.wave-1" });
  });

  it("needs no report on disk when its policy asks for none", async () => {
    const repo = repository(manifestOf({ unaffectedBy: ["docs"], report: { kind: "not-required" } }));
    await suite(repo, "run.first");
    const second = await suite(repo, "run.second");
    expect(second.ran).toEqual(["project:plain"]);
    expect(second.slow).toMatchObject({ reusedFrom: "run.first", outcome: { report: { kind: "not-required" } } });
  });

  it("is run again when its report is no longer the one it wrote", async () => {
    const repo = repository();
    await suite(repo, "run.first");
    repo.write(REPORT, "<testsuites></testsuites>");
    expect((await suite(repo, "run.second")).ran).toEqual(BOTH);
    rmSync(join(repo.root, REPORT));
    expect((await suite(repo, "run.third")).ran).toEqual(BOTH);
  });

  const removeReport = (repo: Repository) => rmSync(join(repo.root, REPORT), { force: true });
  it.each<[string, (repo: Repository) => void]>([
    ["replaces", (repo) => repo.write(REPORT, "<testsuites></testsuites>")],
    ["removes", removeReport],
  ])("is run after all when a check that ran beside it %s its report", async (_label, overtake) => {
    const repo = repository();
    await suite(repo, "run.first");
    // The late run may write another report than the one the answer rested on, and still runs once.
    const report = '<testsuites time="2"/>';
    const second = await suite(repo, "run.second", { report, duringRun: (checkId) => { if (checkId === "project:plain") overtake(repo); } });
    expect(second.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(second.ran).toEqual(BOTH);
    expect(second.slow).not.toHaveProperty("reusedFrom");
    expect(second.slow).toMatchObject({ outcome: { report: { digest: sha256Bytes(readFileSync(join(repo.root, REPORT))) } } });
    expect(second.passes).toMatchObject([{ checkId: "project:slow", runId: "run.second" }]);
  });

  it("is run after all when only such a late run removes its report, and results keep the manifest's order", async () => {
    const other = ".loom/completion-reports/other.xml";
    const repo = repository(frozenDocument({ checks: [
      checkOf("project:other", { report: { kind: "required-file", path: other }, unaffectedBy: ["docs"] }),
      checkOf("project:plain", {}),
      checkOf("project:slow", { report: { kind: "required-file", path: REPORT }, unaffectedBy: ["docs"] }),
    ] }));
    await suite(repo, "run.first");
    const second = await suite(repo, "run.second", { duringRun: (checkId) => {
      if (checkId === "project:plain") removeReport(repo);
      if (checkId === "project:slow") rmSync(join(repo.root, other));
    } });
    expect(second.ran).toEqual(["project:plain", "project:slow", "project:other"]);
    expect(second.receipt?.checks.map(({ checkId }) => checkId)).toEqual(["loom:full-tier-lint", "project:other", "project:plain", "project:slow"]);
    expect(second.receipt?.checks.filter((check) => "reusedFrom" in check)).toEqual([]);
  });

  it("blocks the suite, and keeps the recorded pass, when it must run after all and cannot", async () => {
    const repo = repository();
    const { passes } = await suite(repo, "run.first");
    const second = await suite(repo, "run.second", { unrunnable: "project:slow", duringRun: () => removeReport(repo) });
    expect(second.result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["project:slow"],
      message: "completion check project:slow infrastructure failure: containment-unsupported: no process",
    } } });
    expect(second.passes).toEqual(passes);
  });

  it("keeps its reuse when the published result is replayed in the same run", async () => {
    const repo = repository();
    await suite(repo, "run.first");
    const second = await suite(repo, "run.second");
    const replayed = await suite(repo, "run.second");
    expect(replayed.result).toMatchObject({ ok: true });
    expect(replayed.ran).toEqual([]);
    expect(replayed.slow).toMatchObject({ reusedFrom: "run.first" });
    expect(replayed.receipt).toEqual(second.receipt);
  });

  it("keeps its pass when another check rejects the suite, and loses it when it is rejected itself", async () => {
    const repo = repository();
    const rejected = await suite(repo, "run.first", { exits: { "project:plain": 1 } });
    expect(rejected.result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["semantic"], checkIds: ["project:plain"], message: "Wave completion suite rejected: non-zero-exit",
    } } });
    expect((await suite(repo, "run.second")).ran).toEqual(["project:plain"]);

    repo.write("source.ts", "export const value = 2;\n");
    const failed = await suite(repo, "run.third", { exits: { "project:slow": 1 } });
    expect(failed.result).toMatchObject({ ok: false });
    expect(failed.passes).toBeUndefined();
    expect((await suite(repo, "run.fourth")).ran).toEqual(BOTH);
  });

  it("keeps its pass when another check ran out of time, so a resume of the same run skips it", async () => {
    const repo = repository();
    const stopped = await suite(repo, "run.first", { stopped: "project:plain" });
    expect(stopped.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:plain"] } } });
    expect(stopped.passes).toMatchObject([{ checkId: "project:slow", runId: "run.first" }]);

    const resumed = await suite(repo, "run.first");
    expect(resumed.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(resumed.ran).toEqual(["project:plain"]);
    expect(resumed.slow).toMatchObject({ reusedFrom: "run.first" });
  });

  const raised = (graph: TaskGraph) => ({
    ...graph, completion_time_limits: [{ checkId: "project:slow", from: 1000, to: 2000, reason: "the suite grew" }],
  });
  it("is run again by a resume of the same run once its own time limit was raised", async () => {
    const repo = repository();
    const stopped = await suite(repo, "run.first", { stopped: "project:plain" });
    expect(stopped.passes).toMatchObject([{ checkId: "project:slow", runId: "run.first" }]);

    rewrite(repo, raised);
    const resumed = await suite(repo, "run.first");
    expect(resumed.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(resumed.ran).toEqual(BOTH);
    expect(resumed.slow).not.toHaveProperty("reusedFrom");
  });

  it("is run again after it ran out of time itself, beside a check that failed and is judged again too", async () => {
    const repo = repository();
    const first = await suite(repo, "run.first", { stopped: "project:slow", exits: { "project:plain": 1 } });
    expect(first.passes).toBeUndefined();
    expect(first.result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["project:slow"],
      message: "Wave completion suite infrastructure failure: timed-out\n" +
        "  - project:slow: stopped at its time limit of 1000 ms, so it decided nothing\n" +
        "  - a check that ran out of time blocks the gate until it finishes: free the machine of other work, then resume this run, " +
        "which runs the suite again\n" +
        `${raiseLine("project:slow")}\n` +
        "  - project:plain: failed beside it (non-zero-exit), and is judged again too",
    } } });
    const resumed = await suite(repo, "run.first", { exits: { "project:plain": 1 } });
    expect(resumed.ran).toEqual(BOTH);
    expect(resumed.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["semantic"], checkIds: ["project:plain"] } } });
  });

  it("records nothing from a suite whose workspace changed while it ran", async () => {
    const repo = repository();
    const drifted = await suite(repo, "run.first", { duringRun: () => repo.write("source.ts", "export const value = 3;\n") });
    expect(drifted.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["workspace"] } } });
    expect(drifted.passes).toBeUndefined();
  });

  it("runs nothing over a workspace it cannot observe", async () => {
    const repo = repository();
    repo.write("docs/back\\slash.md", "no repository path\n");
    const { ran, result } = await suite(repo, "run.first");
    expect(ran).toEqual([]);
    expect(result).toMatchObject({ ok: false, error: {
      currentWaveWorkspace: { kind: "unavailable" },
      diagnostic: { categories: ["workspace"], message: expect.stringContaining("current Wave workspace unavailable: Git list-paths returned invalid output") },
    } });
  });

  it("does not load a State File whose recorded passes are malformed", () => {
    const repo = repository();
    rewrite(repo, (graph) => ({ ...graph, completion_check_passes: [1] }));
    expect(() => repo.manager.load()).toThrow("completion_check_passes[0]");
  });

  it("runs every time, and is never recorded, without a declaration", async () => {
    const repo = repository(manifestOf({}));
    const first = await suite(repo, "run.first");
    expect(first.result).toMatchObject({ ok: true });
    expect(first.passes).toBeUndefined();
    expect((await suite(repo, "run.second")).ran).toEqual(BOTH);
  });

  const anotherGate = (graph: TaskGraph) => ({ ...graph, active_wave_gate: { ...present("the gate", graph.active_wave_gate), revision: 1 } });
  const NOT_RECORDED = "the passes of the completion checks were not recorded: ";
  const AUTHORITY_CHANGED = "protected Wave registration, verification manifest, time limits or owner obligations changed";
  const SAME_CHECKS = manifestOf({ unaffectedBy: ["docs"] }, { attemptWorktrees: { use: "off", ignoredFiles: [] } });
  it.each<[string, (graph: TaskGraph) => object]>([
    ["another check in the manifest", (graph) => ({ ...graph, verification_manifest: manifestOf({ unaffectedBy: ["docs", "*.md"] }) })],
    ["a manifest that differs outside its checks", (graph) => ({ ...graph, verification_manifest: SAME_CHECKS })],
    ["an owner stamp", (graph) => ({ ...graph, owner_obligations: [] })],
    ["no gate", ({ active_wave_gate: _gate, ...graph }) => graph],
  ])("under %s, unlike when it was run, blocks on recording the pass", async (_label, change) => {
    const repo = repository();
    const { result, passes } = await suite(repo, "run.first", { duringRun: (checkId) => { if (checkId === "project:slow") rewrite(repo, change); } });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["state"], message: `${NOT_RECORDED}${AUTHORITY_CHANGED} meanwhile` } } });
    expect(passes).toBeUndefined();
  });

  it.each([
    ["the pass, when a check declares what cannot affect it", DECLARED, `${NOT_RECORDED}protected Wave registration`],
    ["the receipt alone, when none does", manifestOf({}), "changed before receipt installation"],
  ])("under another gate than the one that ran it, blocks on recording %s", async (_label, manifest, message) => {
    const repo = repository(manifest);
    const { result, passes } = await suite(repo, "run.first", { duringRun: () => rewrite(repo, anotherGate) });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["state"], message: expect.stringContaining(message) } } });
    expect(passes).toBeUndefined();
  });

  it.each([
    ["its pass, when a check declares what cannot affect it", DECLARED, `${NOT_RECORDED}${AUTHORITY_CHANGED} meanwhile`],
    ["its receipt, when none does", manifestOf({}), `${AUTHORITY_CHANGED} before receipt installation`],
  ])("blocks on recording %s, when a time limit was raised while it ran, and a resume of the same run accepts", async (_label, manifest, message) => {
    const repo = repository(manifest);
    const overtaken = await suite(repo, "run.first", { duringRun: (checkId) => { if (checkId === "project:slow") rewrite(repo, raised); } });
    expect(overtaken.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["state"], message } } });
    expect(overtaken.passes).toBeUndefined();
    expect(overtaken.receipt).toBeUndefined();

    const resumed = await suite(repo, "run.first");
    expect(resumed.result).toMatchObject({ ok: true, value: { disposition: "installed" } });
    expect(resumed.ran).toEqual(BOTH);
  });

  it("names what rejected the suite before a pass it could not record", async () => {
    const repo = repository();
    const { result, passes } = await suite(repo, "run.first", { exits: { "project:plain": 1 }, duringRun: () => rewrite(repo, anotherGate) });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["semantic", "state"], checkIds: ["project:plain"],
      message: expect.stringMatching(/^Wave completion suite rejected: non-zero-exit\n.*were not recorded: protected Wave registration/u),
    } } });
    expect(passes).toBeUndefined();
  });

  it("does not overwrite what another suite recorded meanwhile", async () => {
    const repo = repository();
    const { passes } = await suite(repo, "run.first");
    repo.write("source.ts", "export const value = 2;\n");
    const newer = present("the recorded passes", passes).map((pass) => ({ ...pass, inputDigest: "0".repeat(64) }));
    const second = await suite(repo, "run.second", { duringRun: () => rewrite(repo, (graph) => ({ ...graph, completion_check_passes: newer })) });
    expect(second.result).toMatchObject({ ok: false, error: { diagnostic: { message: `${NOT_RECORDED}another suite recorded passes meanwhile` } } });
    expect(second.passes).toEqual(newer);
  });

  it("is run again when its report held a class-level error, though it exited 0", async () => {
    const repo = repository();
    const report = junit('<testcase name="" classname="com.acme.ReaderIT"><error message="no container" type="Launch">trace</error></testcase>', 1);
    expect((await suite(repo, "run.first", { report })).passes).toBeUndefined();
    expect((await suite(repo, "run.second")).ran).toEqual(BOTH);
  });
});

describe("the progress of a running suite", () => {
  const LINT = "loom:full-tier-lint";
  const started = (check: string, position: string, limit: object = { timeLimitMs: 1000 }) =>
    expect.objectContaining({ kind: "wave-suite-check-started", check, position, ...limit });
  const ended = (check: string, position: string, outcome: string) =>
    expect.objectContaining({ kind: "wave-suite-check-ended", check, position, outcome, durationMs: 1000 });
  const LINTED = [started(LINT, "1 of 3", {}), ended(LINT, "1 of 3", "exit 0")];

  it("tells of each check when it starts and when it ends, and of a check an earlier pass answers", async () => {
    const repo = repository();
    const first = await suite(repo, "run.first", { exits: { "project:plain": 1 } });
    expect(first.progress).toEqual([
      ...LINTED,
      started("project:plain", "2 of 3"), ended("project:plain", "2 of 3", "exit 1"),
      started("project:slow", "3 of 3"), ended("project:slow", "3 of 3", "exit 0"),
    ]);
    const second = await suite(repo, "run.second");
    expect(second.progress).toEqual([
      ...LINTED,
      expect.objectContaining({ kind: "wave-suite-check-reused", check: "project:slow", position: "3 of 3", reusedFrom: "run.first" }),
      started("project:plain", "2 of 3"), ended("project:plain", "2 of 3", "exit 0"),
    ]);
    // A replayed result runs nothing, so there is nothing to follow.
    expect((await suite(repo, "run.second")).progress).toEqual([]);
  });

  it("counts up as the checks run, also for one whose id sorts before the lint's", async () => {
    const { ran, progress } = await suite(repository(frozenDocument({ checks: [checkOf("build", {}), checkOf("project:plain", {})] })), "run.first");
    expect(ran).toEqual(["build", "project:plain"]);
    expect(progress).toEqual([
      ...LINTED,
      started("build", "2 of 3"), ended("build", "2 of 3", "exit 0"),
      started("project:plain", "3 of 3"), ended("project:plain", "3 of 3", "exit 0"),
    ]);
  });

  it.each([
    ["finds a violation", "source.ts", "exit 1", "no-console-log"],
    ["cannot run", "../outside.ts", "undecided: spawn-failed", "ENGINE ERROR"],
  ])("tells how the lint ended when it %s, and the gate says why", async (_what, modified, outcome, why) => {
    const repo = repository();
    repo.write("source.ts", "console.log(\"debug\");\n");
    await repo.manager.update((graph) => ({ ...graph, tasks: graph.tasks.map((task) => ({ ...task, files_modified: [modified] })) }));
    const { progress, result } = await suite(repo, "run.first");
    expect(progress.slice(0, 2)).toEqual([started(LINT, "1 of 3", {}), ended(LINT, "1 of 3", outcome)]);
    expect(result).toMatchObject({ ok: false, error: { diagnostic: {
      checkIds: [LINT], message: expect.stringMatching(new RegExp(`\nloom:full-tier-lint: .*WAVE-GATE LINT[^]*${why}`, "u")),
    } } });
  });

  it("ends with the check that could not be run", async () => {
    const { progress } = await suite(repository(), "run.first", { unrunnable: "project:plain" });
    expect(progress).toEqual([...LINTED, started("project:plain", "2 of 3"), ended("project:plain", "2 of 3", "undecided: containment-unsupported")]);
  });
});

describe("a reused check under an Acceptance Contract", () => {
  const GREEN = junit(`<testcase classname="${ACCEPTANCE_FILE}" name="payload &gt; AS-001: decides AS-001"/>`);

  it("is judged for acceptance again, from the report the earlier run wrote", async () => {
    const repo = repository(DECLARED, FROZEN);
    const first = await suite(repo, "run.first", { report: GREEN });
    expect(first.result).toMatchObject({ ok: true });
    repo.write("docs/guide.md", "two\n");
    const second = await suite(repo, "run.second", { report: GREEN });
    expect(second.result).toMatchObject({ ok: true });
    expect(second.ran).toEqual(["project:plain"]);
    expect(second.slow).toMatchObject({ reusedFrom: "run.first" });
    expect(second.receipt?.acceptance?.facts).toEqual(first.receipt?.acceptance?.facts);
    expect(second.receipt?.acceptance?.facts).toHaveLength(1);
  });

  const TWO_REPORTS = frozenDocument({ checks: [
    checkOf("project:contracts", { report: { kind: "required-file", path: ".loom/completion-reports/contracts.xml" } }),
    checkOf("project:slow", { report: { kind: "required-file", path: REPORT }, unaffectedBy: ["docs"] }),
  ] });
  const undecidedReport = (outcome: string) => junit(`<testcase classname="${ACCEPTANCE_FILE}" name="payload &gt; AS-001: decides AS-001">${outcome}</testcase>`);
  const SKIPPED = undecidedReport("<skipped/>");

  it.each([
    ["skipped", SKIPPED],
    ["failed", undecidedReport('<failure message="expected" type="AssertionError">expected</failure>')],
    ["unreported", "<testsuites/>"],
  ])("is run again when it left a due acceptance test %s while the check that must report them ran out of time", async (_label, report) => {
    const repo = repository(TWO_REPORTS, FROZEN);
    const first = await suite(repo, "run.first", { stopped: "project:contracts", report });
    expect(first.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:contracts"] } } });
    expect(first.passes).toBeUndefined();
    const resumed = await suite(repo, "run.first", { report: GREEN });
    expect(resumed.result).toMatchObject({ ok: true });
    expect(resumed.ran).toEqual(["project:contracts", "project:slow"]);
  });

  it("names the acceptance test its report skipped when a check without a report ran out of time", async () => {
    const { result, passes } = await suite(repository(DECLARED, FROZEN), "run.first", { stopped: "project:plain", report: SKIPPED });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["project:plain"],
      message: "Wave completion suite infrastructure failure: timed-out\n" +
        "  - project:plain: stopped at its time limit of 1000 ms, so it decided nothing\n" +
        "  - a check that ran out of time blocks the gate until it finishes: free the machine of other work, then resume this run, " +
        "which runs the suite again\n" +
        `${raiseLine("project:plain")}\n` +
        "  - project:slow: failed beside it (acceptance-rejected), and is judged again too\n" +
        `  - CT-1: due acceptance testcases are not passing: 'payload > AS-001: decides AS-001' (${ACCEPTANCE_FILE})`,
    } } });
    expect(passes).toBeUndefined();
  });

  it("was judged for acceptance when only a check without a report ran out of time, and the message does not deny it", async () => {
    const { result, passes } = await suite(repository(DECLARED, FROZEN), "run.first", { stopped: "project:plain", report: GREEN });
    expect(result).toMatchObject({ ok: false, error: { diagnostic: {
      categories: ["infrastructure"], checkIds: ["project:plain"],
      message: "Wave completion suite infrastructure failure: timed-out\n" +
        "  - project:plain: stopped at its time limit of 1000 ms, so it decided nothing\n" +
        "  - a check that ran out of time blocks the gate until it finishes: free the machine of other work, then resume this run, " +
        "which runs the suite again\n" +
        raiseLine("project:plain"),
    } } });
    expect(passes).toMatchObject([{ checkId: "project:slow" }]);
  });

  it("keeps its pass when the check that must report the acceptance tests ran out of time", async () => {
    const repo = repository(TWO_REPORTS, FROZEN);
    const first = await suite(repo, "run.first", { stopped: "project:contracts", report: junit('<testcase classname="tests/other.test.ts" name="plain"/>') });
    expect(first.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["infrastructure"], checkIds: ["project:contracts"] } } });
    expect(first.passes).toMatchObject([{ checkId: "project:slow" }]);
    const resumed = await suite(repo, "run.first", { report: GREEN });
    expect(resumed.result).toMatchObject({ ok: true });
    expect(resumed.ran).toEqual(["project:contracts"]);
  });

  describe("beside the isolated check of a timing-bound acceptance test", () => {
    const ISOLATED = frozenDocument({ checks: [
      checkOf("project:slow", { report: { kind: "required-file", path: REPORT }, unaffectedBy: ["docs"] }),
      checkOf("project:timing", { report: { kind: "required-file", path: ".loom/completion-reports/timing.xml" }, unaffectedBy: ["docs"] }),
    ] });
    const PLAIN = junit('<testcase classname="tests/other.test.ts" name="plain"/>');
    const LATE = undecidedReport('<failure message="too late" type="AssertionError">too late</failure>');

    it("is not run again when only the timing-bound test failed", async () => {
      const repo = repository(ISOLATED, FROZEN);
      const first = await suite(repo, "run.first", { exits: { "project:timing": 1 }, report: PLAIN, reports: { "project:timing": LATE } });
      expect(first.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["semantic"] } } });
      expect(first.ran).toEqual(["project:slow", "project:timing"]);
      expect(first.passes).toMatchObject([{ checkId: "project:slow" }]);
      const second = await suite(repo, "run.second", { reports: { "project:timing": GREEN } });
      expect(second.result).toMatchObject({ ok: true });
      expect(second.ran).toEqual(["project:timing"]);
      expect(second.slow).toMatchObject({ reusedFrom: "run.first" });
    });

    it("is run again with it when neither report holds the acceptance test", async () => {
      const repo = repository(ISOLATED, FROZEN);
      const first = await suite(repo, "run.first", { report: PLAIN });
      expect(first.result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["semantic"] } } });
      expect(first.passes).toBeUndefined();
      const second = await suite(repo, "run.second", { report: PLAIN, reports: { "project:timing": GREEN } });
      expect(second.result).toMatchObject({ ok: true });
      expect(second.ran).toEqual(["project:slow", "project:timing"]);
    });
  });

  it("is judged for acceptance from the report it writes when it must be run after all", async () => {
    const repo = repository(DECLARED, FROZEN);
    await suite(repo, "run.first", { report: GREEN });
    const second = await suite(repo, "run.second", { report: GREEN, duringRun: (checkId) => { if (checkId === "project:plain") repo.write(REPORT, "<testsuites/>"); } });
    expect(second.result).toMatchObject({ ok: true });
    expect(second.ran).toEqual(BOTH);
    expect(second.receipt?.acceptance?.facts).toHaveLength(1);
  });

  it("is run again when the acceptance file changed, although its operator declared the path", async () => {
    const repo = repository(DECLARED, FROZEN);
    await suite(repo, "run.first", { report: GREEN });
    const revised = `${ACCEPTANCE_SOURCE}// revised\n`;
    repo.write(ACCEPTANCE_FILE, revised);
    rewrite(repo, (graph) => ({ ...graph, acceptance_contracts: [contractFrozenOver(revised)] }));
    const second = await suite(repo, "run.second", { report: GREEN });
    expect(second.result).toMatchObject({ ok: true });
    expect(second.ran).toEqual(BOTH);
  });
});

// Last, because the call of this file's modules stays ended.
describe("a suite whose call a signal ends after its last check", () => {
  it("records no pass, publishes no result and installs no receipt", async () => {
    const repo = repository();
    const { signal, status } = obeyed(CALL_END);
    const duringRun = (checkId: string): void => { if (checkId === "project:slow") signal(); };
    void CALL_END.during({ ended: () => {} }, () => suite(repo, "run.ended", { duringRun }));
    expect(await status).toBe(143);
    await setTimeout(200); // Time in which a suite that went on would have recorded its result.
    vi.restoreAllMocks();
    const graph = repo.manager.load();
    expect(graph.completion_check_passes).toBeUndefined();
    expect(graph.active_wave_completion_suite).toBeUndefined();
  });
});
