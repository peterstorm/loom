/**
 * A completion check answered from its last clean pass (ADR-0191), through the
 * real suite shell: a real repository, State File and Run Directories, and a
 * fake process runner that counts what ran.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "../../../src/core/digest";
import { redThenGreenEra } from "../../../src/core/proof-obligations";
import { ensureWaveCompletionSuite, type RunCompletionCheck } from "../../../src/handlers/helpers/wave-completion-suite";
import { createRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../src/state-manager";
import { parseNewTestEvidence, type TaskGraph } from "../../../src/types";
import { parseArtifactDigest } from "../../../src/core/orchestration-contract";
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
const manifestOf = (slow: object) => frozenDocument({ checks: [
  checkOf("project:plain", {}),
  checkOf("project:slow", { report: { kind: "required-file", path: REPORT }, ...slow }),
] });
const DECLARED = manifestOf({ unaffectedBy: ["docs"] });

type Repository = Readonly<{ root: string; manager: StateManager; write: (path: string, text: string) => void }>;

function repository(manifest = DECLARED): Repository {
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
  const graph: TaskGraph = {
    current_phase: "execute", current_wave: 1, phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: null,
    tasks: [{
      id: "T1", description: "run the suite", agent: "code-implementer-agent", wave: 1, status: "implemented",
      proof: satisfiedProof([], redThenGreenEra(manifest)), depends_on: [], test_result: { verdict: "trusted-pass" },
      new_test_observation: parseNewTestEvidence(true, "fixture new-test evidence"),
      review_status: "pending", critical_findings: [], advisory_findings: [],
    }],
    wave_gates: {}, verification_manifest: manifest,
  };
  write(".claude/state/active_task_graph.json", JSON.stringify(graph));
  const statePath = join(root, ".claude/state/active_task_graph.json");
  chmodSync(statePath, 0o444);
  return { root, manager: new StateManager(statePath), write };
}

/** A fresh Wave Gate run over the repository, as one more review round starts it. */
async function gate({ root, manager }: Repository, runId: string): Promise<RunDirHandle> {
  const runsRoot = join(root, ".claude/reviews/wave-gate-runs");
  mkdirSync(runsRoot, { recursive: true });
  await manager.update(({ active_wave_completion_suite: _receipt, ...graph }) =>
    ({ ...graph, active_wave_gate: activeWaveGateFixture({ runId, wave: 1, authorityDigest: AUTHORITY, revision: 0, runsRoot }) }));
  return value(createRunDirectory(runsRoot, runId));
}

type Exits = Readonly<Record<string, number>>;
/** One suite over the repository in run `runId`: what it ran, what it answered, and what it left recorded. */
async function suite(repo: Repository, runId: string, exits: Exits = {}, report = "<testsuites/>", duringRun: () => void = () => {}) {
  const ran: string[] = [];
  const runCompletionCheck: RunCompletionCheck = async (check) => {
    ran.push(check.checkId);
    duringRun();
    const required = check.reportPolicy.kind === "required-file" ? check.reportPolicy.path : null;
    if (required !== null) repo.write(required, report);
    const bytes = new TextEncoder().encode(report);
    return { ok: true, value: {
      checkResult: { checkId: check.checkId, scope: "wave", outcome: {
        kind: "observed", exitCode: exits[check.checkId] ?? 0, timedOut: false, signal: null,
        report: required === null || check.reportPolicy.kind !== "required-file"
          ? { kind: "not-required" }
          : { kind: "produced", path: check.reportPolicy.path, digest: value(parseArtifactDigest(sha256Bytes(bytes))), byteLength: bytes.byteLength },
      } },
      diagnostics: { stdoutTail: "", stderrTail: "", stdoutTruncated: false, stderrTruncated: false },
    } };
  };
  const result = await ensureWaveCompletionSuite({
    handle: await gate(repo, runId), manager: repo.manager, graph: manifestedGraphFixture(repo.manager.load()),
    registration: { input: { wave: 1 }, taskIds: ["T1"], authorityDigest: AUTHORITY }, runCompletionCheck,
  });
  const graph = repo.manager.load();
  return { ran, result, passes: graph.completion_check_passes, slow: graph.active_wave_completion_suite?.checks.find(({ checkId }) => checkId === "project:slow") };
}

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

  it("is run again when its report is no longer the one it wrote", async () => {
    const repo = repository();
    await suite(repo, "run.first");
    repo.write(REPORT, "<testsuites></testsuites>");
    expect((await suite(repo, "run.second")).ran).toEqual(BOTH);
    rmSync(join(repo.root, REPORT));
    expect((await suite(repo, "run.third")).ran).toEqual(BOTH);
  });

  it("keeps its pass when another check rejects the suite, and loses it when it is rejected itself", async () => {
    const repo = repository();
    const rejected = await suite(repo, "run.first", { "project:plain": 1 });
    expect(rejected.result).toMatchObject({ ok: false, error: { diagnostic: { checkIds: ["project:plain"] } } });
    expect((await suite(repo, "run.second")).ran).toEqual(["project:plain"]);

    repo.write("source.ts", "export const value = 2;\n");
    const failed = await suite(repo, "run.third", { "project:slow": 1 });
    expect(failed.result).toMatchObject({ ok: false });
    expect(failed.passes).toBeUndefined();
    expect((await suite(repo, "run.fourth")).ran).toEqual(BOTH);
  });

  it("records nothing from a suite whose workspace changed while it ran", async () => {
    const repo = repository();
    const drifted = await suite(repo, "run.first", {}, "<testsuites/>", () => repo.write("source.ts", "export const value = 3;\n"));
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
    const { root, manager } = repository();
    const path = join(root, ".claude/state/active_task_graph.json");
    const graph = manager.load();
    chmodSync(path, 0o644);
    writeFileSync(path, JSON.stringify({ ...graph, completion_check_passes: [1] }));
    expect(() => manager.load()).toThrow("completion_check_passes[0]");
  });

  it("runs every time, and is never recorded, without a declaration", async () => {
    const repo = repository(manifestOf({}));
    const first = await suite(repo, "run.first");
    expect(first.result).toMatchObject({ ok: true });
    expect(first.passes).toBeUndefined();
    expect((await suite(repo, "run.second")).ran).toEqual(BOTH);
  });

  it.each([
    ["the pass, when a check declares what cannot affect it", DECLARED, "changed before the check passes were recorded"],
    ["the receipt alone, when none does", manifestOf({}), "changed before receipt installation"],
  ])("under another gate than the one that ran it, blocks on recording %s", async (_label, manifest, message) => {
    const repo = repository(manifest);
    const replace = () => {
      const path = repo.manager.getPath();
      const { active_wave_gate, ...graph } = repo.manager.load();
      chmodSync(path, 0o644);
      writeFileSync(path, JSON.stringify({ ...graph, active_wave_gate: { ...present("the gate", active_wave_gate), revision: 1 } }));
      chmodSync(path, 0o444);
    };
    const { result, passes } = await suite(repo, "run.first", {}, "<testsuites/>", replace);
    expect(result).toMatchObject({ ok: false, error: { diagnostic: { categories: ["state"], message: expect.stringContaining(message) } } });
    expect(passes).toBeUndefined();
  });
});
