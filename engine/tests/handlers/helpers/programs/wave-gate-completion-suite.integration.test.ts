import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { collectedChild } from "../../../fixtures/collected-child";
import { printedOperationArgs } from "../../../fixtures/shell-arguments";
import { executingGraphFixture, satisfiedProof } from "../../../fixtures/task-lifecycle";
import { afterEach, describe, expect, it } from "vitest";
import { disposeFixturePiSessions, fixturePiEnvironment } from "../../../fixtures/pi-session";
import { redThenGreenEra } from "../../../../src/core/proof-obligations";
import { defaultVerificationManifest, freezeVerificationManifest, type FrozenVerificationManifest } from "../../../../src/core/verification-manifest";
import { parseNewTestEvidence, type TaskGraph } from "../../../../src/types";

const ENGINE = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = join(ENGINE, "src/cli.ts");
const roots: string[] = [];

function git(root: string, ...args: string[]): void {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args[0]} failed`);
}

function write(root: string, path: string, contents: string): void {
  const absolute = join(root, ...path.split("/"));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

function operatorManifest(roster: "empty" | "sentinel" = "sentinel", timeoutMs = 5_000) {
  const parsed = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    schemaVersion: 1,
    kind: "loom-verification-manifest",
    checks: roster === "empty" ? [] : [{
      id: "project:sentinel",
      scope: "wave",
      executable: "node",
      args: ["sentinel.mjs"],
      cwd: ".",
      timeoutMs,
      report: { kind: "required-file", path: ".loom/completion-reports/sentinel.txt" },
    }],
  })));
  if (!parsed.ok) throw new Error(parsed.error.errors.join("; "));
  return parsed.value;
}

function repository(options: Readonly<{
  manifest?: FrozenVerificationManifest;
  executing?: boolean;
  suiteOutcome?: "accepted" | "nonzero" | "missing-report";
  /** How long the sentinel works before it writes its report. */
  sentinelDelayMs?: number;
}> = {}): string {
  const root = canonicalTempDir("loom-wave-facade-suite-");
  roots.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "loom-tests@example.invalid");
  git(root, "config", "user.name", "Loom Tests");
  write(root, ".gitignore", ".loom/completion-reports/\n");
  write(root, "source.ts", "export const value = 1;\n");
  write(root, "sentinel.mjs", `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const state = JSON.parse(readFileSync(".claude/state/active_task_graph.json", "utf8"));
if (state.active_wave_completion_suite !== undefined) process.exit(9);
await new Promise((done) => setTimeout(done, ${options.sentinelDelayMs ?? 0}));
const outcome = ${JSON.stringify(options.suiteOutcome ?? "accepted")};
if (outcome !== "missing-report") {
  mkdirSync(".loom/completion-reports", { recursive: true });
  const path = ".loom/completion-reports/sentinel.txt";
  const count = (() => {
    try {
      return Number(readFileSync(path, "utf8"));
    } catch (cause) {
      if (cause?.code === "ENOENT") return 0;
      throw new Error(\`cannot read Wave Gate sentinel \${path}\`, { cause });
    }
  })();
  writeFileSync(path, String(count + 1));
}
if (outcome === "nonzero") process.exit(7);
`);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "fixture");

  const manifest = options.manifest ?? operatorManifest();
  const graph: TaskGraph = {
    current_phase: "execute",
    verification_manifest: manifest,
    current_wave: 1,
    phase_artifacts: {},
    skipped_phases: [],
    spec_file: null,
    plan_file: null,
    tasks: [{
      id: "T1",
      description: "facade completion suite",
      agent: "code-implementer-agent",
      wave: 1,
      status: "implemented",
      // The Task owes I6 exactly when the graph's manifest is post-feature (INV-6).
      proof: satisfiedProof(["source.ts"], redThenGreenEra(manifest)),
      depends_on: [],
      file_list: ["source.ts"],
      files_modified: ["source.ts"],
      test_result: { verdict: "trusted-pass" },
      new_test_observation: parseNewTestEvidence(true, "fixture new-test evidence"),
      review_status: "pending",
      review_generation: 0,
      critical_findings: [],
      advisory_findings: [],
    }],
    wave_gates: {},
  };
  const statePath = join(root, ".claude/state/active_task_graph.json");
  write(root, ".claude/state/active_task_graph.json", JSON.stringify(
    options.executing ? executingGraphFixture(graph, ["T1"]) : graph,
    null,
    2,
  ));
  chmodSync(statePath, 0o444);
  mkdirSync(join(root, ".claude/reviews/wave-gate-runs"), { recursive: true });
  return root;
}

async function invokeCli(
  root: string,
  args: readonly string[],
  stdin = "",
  cwd = root,
  statePath = join(root, ".claude/state/active_task_graph.json"),
) {
  const env = { ...fixturePiEnvironment(root), LOOM_STATE_PATH: statePath };
  const result = await collectedChild("bun", [CLI, "helper", "orchestration", ...args], { cwd, env }, stdin);
  if (result.status !== 0) throw new Error(`${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

async function cli(...args: Parameters<typeof invokeCli>) {
  return JSON.parse((await invokeCli(...args))) as Record<string, unknown>;
}

async function start(
  root: string,
  runId: string,
  cwd = root,
  runsRoot = join(root, ".claude/reviews/wave-gate-runs"),
  statePath = join(root, ".claude/state/active_task_graph.json"),
) {
  return (await cli(root, [
    "start", "wave-gate",
    "--runs-root", runsRoot,
    "--run", runId,
  ], JSON.stringify({ wave: 1 }), cwd, statePath));
}

async function resume(root: string, runId: string, cwd = root) {
  return (await cli(root, [
    "resume",
    "--runs-root", join(root, ".claude/reviews/wave-gate-runs"),
    "--run", runId,
  ], "", cwd));
}

function graph(root: string): TaskGraph {
  return JSON.parse(readFileSync(join(root, ".claude/state/active_task_graph.json"), "utf8")) as TaskGraph;
}

function sentinelCount(root: string): number {
  const path = join(root, ".loom/completion-reports/sentinel.txt");
  try {
    return Number(readFileSync(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new Error(`cannot read Wave Gate sentinel ${path}`, { cause });
  }
}

function completionResultArtifact(root: string, runId: string): string {
  const suiteRoot = join(
    root,
    ".claude/reviews/wave-gate-runs",
    runId,
    "artifacts/completion-suites",
  );
  const suiteDigest = readdirSync(suiteRoot)[0];
  if (suiteDigest === undefined) throw new Error("completion suite artifact directory is missing");
  const resultFile = readdirSync(join(suiteRoot, suiteDigest))[0];
  if (resultFile === undefined) throw new Error("completion suite result artifact is missing");
  return join(suiteRoot, suiteDigest, resultFile);
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
  disposeFixturePiSessions();
});

describe("Wave Gate façade completion-suite integration", () => {
  it.each([
    [defaultVerificationManifest(), { kind: "not-configured", reason: "engine-default" }, 0],
    [operatorManifest("empty"), { kind: "not-configured", reason: "empty-operator-manifest" }, 0],
    [operatorManifest(), { kind: "configured", checkIds: ["project:sentinel"] }, 1],
  ] as const)("registered façade reports coverage, not inferred project success: %j", async (manifest, coverage, expectedCount) => {
    const root = repository({ manifest });
    const outside = canonicalTempDir("loom-coverage-status-outside-");
    roots.push(outside);
    const runId = "run.coverage";
    const diagnostic = coverage.kind === "configured" ? "checks configured: project:sentinel" : "NOT CONFIGURED";
    const unstartedStatus = (await cli(root, ["status", "--json"], "", outside));
    const started = await start(root, runId, outside);
    expect(started, started.kind === "blocked" ? JSON.stringify(started) : "").toMatchObject({ kind: "spawn-batch" });
    const acceptedState = readFileSync(join(root, ".claude/state/active_task_graph.json"), "utf8");
    expect((await cli(root, ["status", "--json"], "", outside))).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { value: { kind: "accepted", projectVerificationCoverage: coverage } } },
    });
    expect((await invokeCli(root, ["status"], "", outside))).toContain(diagnostic);
    expect(unstartedStatus).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { value: { kind: "required", projectVerificationCoverage: coverage } } },
    });
    expect(readFileSync(join(root, ".claude/state/active_task_graph.json"), "utf8")).toBe(acceptedState);
    expect(sentinelCount(root)).toBe(expectedCount);
    const resumed = await resume(root, runId, outside);
    expect(resumed, resumed.kind === "blocked" ? JSON.stringify(resumed) : "").toMatchObject({ kind: "spawn-batch" });
    expect(sentinelCount(root)).toBe(expectedCount);

    // Source bytes are workspace evidence, never a new command roster after population.
    write(root, ".loom/verification-manifest.json", JSON.stringify({
      schemaVersion: 1, kind: "loom-verification-manifest", checks: [],
    }));
    const beforeStatus = readFileSync(join(root, ".claude/state/active_task_graph.json"), "utf8");
    expect((await cli(root, ["status", "--json"], "", outside))).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { value: { kind: "stale", projectVerificationCoverage: coverage } } },
    });
    expect((await invokeCli(root, ["status"], "", outside))).toContain(diagnostic);
    expect(graph(root).verification_manifest).toEqual(manifest);
    expect(readFileSync(join(root, ".claude/state/active_task_graph.json"), "utf8")).toBe(beforeStatus);
    expect(sentinelCount(root)).toBe(expectedCount);
  }, 60_000);

  it("treats only an absent Wave Gate sentinel as zero", () => {
    const root = canonicalTempDir("loom-wave-facade-counter-");
    roots.push(root);
    expect(sentinelCount(root)).toBe(0);
    const path = join(root, ".loom/completion-reports/sentinel.txt");
    mkdirSync(path, { recursive: true });

    let observed: unknown;
    try {
      sentinelCount(root);
    } catch (cause) {
      observed = cause;
    }
    expect(observed).toBeInstanceOf(Error);
    if (!(observed instanceof Error)) throw new Error("sentinel failure must preserve an Error cause");
    expect(observed.message).toContain(path);
    expect(observed.cause).toMatchObject({ code: "EISDIR" });
  });

  it("refuses to start, and so never executes a modern suite, while a current-Wave Task is active", async () => {
    const root = repository({ executing: true });
    await expect(start(root, "run.active-task")).rejects.toThrow("still executing");
    expect(existsSync(join(root, ".claude/reviews/wave-gate-runs/run.active-task"))).toBe(false);
    expect(sentinelCount(root)).toBe(0);
    expect(graph(root).active_wave_completion_suite).toBeUndefined();
  });

  it("runs start, resume, and status from outside cwd against the authoritative target repository", async () => {
    const root = repository();
    const outside = canonicalTempDir("loom-wave-facade-outside-");
    roots.push(outside);
    const runId = "run.quiescent";
    const action = (await start(root, runId, outside));
    expect(action, JSON.stringify(action)).toMatchObject({ kind: "spawn-batch" });
    expect(sentinelCount(root)).toBe(1);

    const installed = graph(root).active_wave_completion_suite;
    expect(installed).toBeDefined();
    const artifact = join(
      root,
      ".claude/reviews/wave-gate-runs",
      runId,
      "artifacts/completion-suites",
      installed!.suiteDigest,
      `${installed!.workspaceDigest}.json`,
    );
    expect(existsSync(artifact)).toBe(true);

    const resumedSuite = await resume(root, runId, outside);
    expect(resumedSuite.kind, JSON.stringify(resumedSuite)).toBe("spawn-batch");
    expect((await cli(root, ["status", "--json"], "", outside))).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { kind: "known", value: { kind: "accepted" } } },
    });
    expect(sentinelCount(root)).toBe(1);

    // A file a reviewer leaves is named on the next action, wherever the gate is resumed from (ADR-0181).
    expect(resumedSuite).not.toHaveProperty("treeChanges");
    write(root, "page.json", "");
    expect(await resume(root, runId, outside)).toMatchObject({ treeChanges: {
      kind: "changed", changes: [{ path: "page.json", change: "added" }], whileOut: expect.arrayContaining([expect.objectContaining({ role: "code-reviewer" })]) } });
    rmSync(join(root, "page.json"));
    expect(await resume(root, runId, outside)).not.toHaveProperty("treeChanges");
  });

  it("accepts the Wave in the same run once the limit its check was stopped at is raised (loom#257)", async () => {
    const root = repository({ manifest: operatorManifest("sentinel", 1_000), sentinelDelayMs: 2_500 });
    const runId = "run.raised-limit";
    const stopped = await start(root, runId);
    expect(stopped).toMatchObject({ kind: "blocked", diagnostic: { categories: ["infrastructure"], checkIds: ["project:sentinel"] } });
    const gate = graph(root).active_wave_gate;

    // The command as the message prints it, the operator's own limit and reason filled in.
    const [option, checkId, limit] = printedOperationArgs(JSON.stringify(stopped), "raise-time-limit");
    expect([option, checkId, limit]).toEqual(["--check", "project:sentinel", "--timeout-ms"]);
    expect(await invokeCli(root, ["raise-time-limit", "--check", "project:sentinel", "--timeout-ms", "60000", "--reason", "it needs 2.5 s"]))
      .toContain("may run for 60000 ms instead of 1000 ms");
    expect(await cli(root, ["status", "--json"])).toMatchObject({ facts: { waveCompletionSuiteReadiness: { value: { kind: "required" } } } });

    const resumed = await resume(root, runId);
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ kind: "spawn-batch" });
    expect(graph(root)).toMatchObject({ active_wave_gate: gate, active_wave_completion_suite: { runId } });
    expect(await cli(root, ["status", "--json"])).toMatchObject({ facts: { waveCompletionSuiteReadiness: { value: { kind: "accepted" } } } });
    expect(sentinelCount(root)).toBe(1);
  }, 60_000);

  it.each([
    ["nonzero", "non-zero-exit", 1],
    ["missing-report", "missing-report", 0],
  ] as const)("status exposes persisted %s rejection without rerunning commands", async (suiteOutcome, failureKind, expectedCount) => {
    const root = repository({ suiteOutcome });
    const runId = `run.status-${suiteOutcome}`;
    const action = (await start(root, runId));
    expect(action).toMatchObject({
      kind: "blocked",
      diagnostic: { categories: ["semantic"], checkIds: ["project:sentinel"] },
    });
    expect(sentinelCount(root)).toBe(expectedCount);

    const status = (await cli(root, ["status", "--json"]));
    expect(status).toMatchObject({
      facts: {
        waveCompletionSuiteReadiness: {
          kind: "known",
          value: {
            kind: "rejected",
            projectVerificationCoverage: { kind: "configured", checkIds: ["project:sentinel"] },
            failureKinds: [failureKind],
            checkIds: ["project:sentinel"],
          },
        },
      },
    });
    expect((await invokeCli(root, ["status"]))).toContain("checks configured: project:sentinel (configuration is not a pass)");
    expect(sentinelCount(root)).toBe(expectedCount);
  });

  it.each(["corrupt", "stale"] as const)(
    "reports a %s persisted result as required/unavailable, never semantic rejection",
    async (artifactState) => {
      const root = repository({ suiteOutcome: "nonzero" });
      const runId = `run.status-${artifactState}`;
      (await start(root, runId));
      const artifact = completionResultArtifact(root, runId);
      if (artifactState === "corrupt") {
        writeFileSync(artifact, "{broken\n");
      } else {
        const result = JSON.parse(readFileSync(artifact, "utf8")) as Record<string, unknown>;
        writeFileSync(artifact, JSON.stringify({ ...result, authorityDigest: "d".repeat(64) }));
      }

      const status = (await cli(root, ["status", "--json"]));
      const readiness = (status.facts as {
        waveCompletionSuiteReadiness: { value: Record<string, unknown> };
      }).waveCompletionSuiteReadiness.value;
      expect(readiness.kind).toBe("required");
      expect(readiness.reason).toBe(
        artifactState === "corrupt" ? "completion-result-unavailable" : "completion-result-invalid",
      );
      expect(readiness.kind).not.toBe("rejected");
      expect(sentinelCount(root)).toBe(1);
    },
  );

  it("status observes accepted and stale target authority from outside cwd without rerunning commands", async () => {
    const root = repository();
    const outside = canonicalTempDir("loom-wave-status-outside-");
    roots.push(outside);
    const runId = "run.status-suite";
    (await start(root, runId, outside));

    const accepted = (await cli(root, ["status", "--json"], "", outside));
    expect(accepted).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { kind: "known", value: { kind: "accepted" } } },
    });
    expect(sentinelCount(root)).toBe(1);

    write(root, "source.ts", "export const value = 2;\n");
    const stale = (await cli(root, ["status", "--json"], "", outside));
    expect(stale).toMatchObject({
      facts: { waveCompletionSuiteReadiness: { kind: "known", value: { kind: "stale" } } },
    });
    expect(sentinelCount(root)).toBe(1);
  });

  it("fails closed for a foreign Run Directory repository or a State File outside Git", async () => {
    const root = repository();
    const foreign = repository();
    const outside = canonicalTempDir("loom-wave-authority-outside-");
    roots.push(outside);

    const foreignRun = (await start(
      root,
      "run.foreign-repository",
      outside,
      join(foreign, ".claude/reviews/wave-gate-runs"),
    ));
    expect(foreignRun).toMatchObject({
      kind: "blocked",
      diagnostic: { categories: ["authority"], message: expect.stringContaining("differs from protected TaskGraph repository") },
    });
    expect(sentinelCount(root)).toBe(0);
    expect(sentinelCount(foreign)).toBe(0);
    expect(graph(root).active_wave_completion_suite).toBeUndefined();

    const stateOutsideRoot = canonicalTempDir("loom-wave-state-outside-git-");
    roots.push(stateOutsideRoot);
    const stateOutsideGit = join(stateOutsideRoot, "active_task_graph.json");
    writeFileSync(stateOutsideGit, JSON.stringify(graph(foreign), null, 2));
    chmodSync(stateOutsideGit, 0o444);
    const stateOutside = (await start(
      foreign,
      "run.state-outside-git",
      outside,
      join(foreign, ".claude/reviews/wave-gate-runs"),
      stateOutsideGit,
    ));
    expect(stateOutside).toMatchObject({
      kind: "blocked",
      diagnostic: { categories: ["authority"], message: expect.stringContaining("TaskGraph repository authority is unavailable") },
    });
    expect(sentinelCount(foreign)).toBe(0);
    const protectedOutside = JSON.parse(readFileSync(stateOutsideGit, "utf8")) as TaskGraph;
    expect(protectedOutside.active_wave_completion_suite).toBeUndefined();
  });
});
