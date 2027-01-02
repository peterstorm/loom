/**
 * Fast-fail direct-test pre-stage in the Affected-Test Stop Check (loom#620,
 * ADR-0208): `observeDirectAffectedTests` discovers changed/declared tests plus
 * direct importers of changed TS/JS source files, and `runStopChecks` runs them
 * via `fileRunnerOf` before the full `affectedRunner` so hub-module breakages
 * block in seconds without ever falsely passing on a partial subset.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AFFECTED_BLOCK_HEADING,
  SETTLEMENT_RESERVE_MS,
  STOP_HOOK_BUDGET_MS,
  type ChangedFiles,
  type StopCheckCommand,
} from "../../src/core/affected-stop-check-types";
import { planStopChecks } from "../../src/core/acceptance-contract/stop-check-planner";
import { NO_ATTEMPT_TREE } from "../../src/core/attempt-tree";
import { changedFilesAtStop } from "../../src/core/changed-files";
import { TASK_RECORD_CHECK_OFF } from "../../src/core/task-record";
import type { FrozenVerificationManifest } from "../../src/core/verification-manifest";
import {
  DIRECT_STOP_CHECK_TEST_CAP,
  observeDirectAffectedTests,
  type StopCheckShellPorts,
} from "../../src/handlers/subagent-stop/acceptance-stop-check";
import { UNKEPT_BLOCK_COUNTERS } from "../../src/handlers/subagent-stop/stop-block-counters";
import { runStopChecks, type StopChecksInput } from "../../src/handlers/subagent-stop/stop-checks";
import type { CompletionCheckRunnerResult } from "../../src/orchestration/completion-check-runner";
import type { AttemptRepositoryRoot } from "../../src/attempt-workspace";
import type { TaskGraph } from "../../src/types";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptRootAt } from "../fixtures/attempt-code-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { ACCEPTANCE_RUNNER, AFFECTED_RUNNER, endingFor, observedRun } from "../fixtures/stop-check-runners";
import { junitReport, mutationManifest, type JunitCase } from "../fixtures/task-mutation";
import { task } from "../fixtures/contract-status-fixtures";

const tempDirs: string[] = [];
afterEach(() => {
  for (let dir = tempDirs.pop(); dir !== undefined; dir = tempDirs.pop()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): AttemptRepositoryRoot {
  const dir = canonicalTempDir("loom-stop-direct-");
  tempDirs.push(dir);
  const parsed = parseCanonicalRepositoryRoot(dir);
  if (!parsed.ok) throw new Error("expected canonical root");
  return attemptRootAt(parsed.value);
}

function writeRepoFile(root: string, rel: string, text: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

const makeGraph = (manifest: FrozenVerificationManifest, fileList: readonly string[] = ["src/hub.ts", "src/hub.test.ts"]): TaskGraph => ({
  current_phase: "execute",
  phase_artifacts: {},
  skipped_phases: [],
  spec_file: null,
  plan_file: "plan.md",
  wave_gates: {},
  verification_manifest: manifest,
  tasks: [task("T1", 1, [...fileList])],
});

const changed = (root: string, ...files: readonly string[]): ChangedFiles =>
  changedFilesAtStop(
    files.map((file) => ({
      kind: "FileWrite" as const,
      path: join(root, file),
      via: "tool" as const,
    })),
    root,
    () => true,
  );

function makeResult(
  command: StopCheckCommand,
  cases: readonly JunitCase[],
  options: Readonly<{ timedOut?: boolean; signal?: string }> = {},
): Readonly<{ result: CompletionCheckRunnerResult; bytes: Uint8Array }> {
  const bytes = junitReport(cases);
  return {
    bytes,
    result: observedRun(command, bytes, { ending: endingFor(bytes, options.timedOut, options.signal) }),
  };
}

describe("observeDirectAffectedTests (loom#620)", () => {
  it("returns empty when only test files changed (avoids redundant pre-stage)", () => {
    const root = tempRoot();
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(manifest, ["src/hub.test.ts"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.test.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    expect(observeDirectAffectedTests(root, manifest, planned.affected, () => ["src/hub.test.ts"])).toEqual([]);
  });

  it("gathers changed/declared tests plus direct importers of changed TS source files, capped at DIRECT_STOP_CHECK_TEST_CAP", () => {
    const root = tempRoot();
    writeRepoFile(root, "src/hub.ts", "export const hub = 1;\n");
    writeRepoFile(root, "src/hub.test.ts", 'import { hub } from "./hub";\n');
    writeRepoFile(root, "src/caller.test.ts", 'import { hub } from "./hub";\n');
    writeRepoFile(root, "src/unrelated.test.ts", "export const x = 1;\n");
    const extraTests: string[] = [];
    for (let i = 0; i < DIRECT_STOP_CHECK_TEST_CAP + 5; i++) {
      const p = `src/extra-${i}.test.ts`;
      extraTests.push(p);
      writeRepoFile(root, p, 'import { hub } from "./hub";\n');
    }
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(manifest, ["src/hub.ts", "src/hub.test.ts"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");

    const found = observeDirectAffectedTests(
      root,
      manifest,
      planned.affected,
      () => ["src/hub.ts", "src/hub.test.ts", "src/caller.test.ts", "src/unrelated.test.ts", ...extraTests],
    );
    expect(found[0]).toBe("src/hub.test.ts");
    expect(found).toContain("src/caller.test.ts");
    expect(found).not.toContain("src/unrelated.test.ts");
    expect(found.length).toBe(DIRECT_STOP_CHECK_TEST_CAP);
  });

  it("returns empty without scanning the tree when the manifest lacks test-file classification or runnable runners", () => {
    const root = tempRoot();
    const withRunner = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(withRunner, ["src/hub.ts", "src/hub.test.ts"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    const listTree = vi.fn(() => ["src/hub.ts", "src/hub.test.ts"]);

    const withoutTestFiles: FrozenVerificationManifest = { ...withRunner, testFiles: undefined };
    expect(observeDirectAffectedTests(root, withoutTestFiles, planned.affected, listTree)).toEqual([]);

    const withoutRunner = mutationManifest({ affectedRunner: undefined, testFileSuffixes: [".test.ts"] });
    expect(observeDirectAffectedTests(root, withoutRunner, planned.affected, listTree)).toEqual([]);
    expect(listTree).not.toHaveBeenCalled();
  });

  it("returns empty without scanning the tree when only non-TypeScript implementation files changed", () => {
    const root = tempRoot();
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: ["Test.java"] });
    const graph = makeGraph(manifest, ["src/Alert.java", "src/AlertTest.java"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/Alert.java"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    const listTree = vi.fn(() => ["src/Alert.java", "src/AlertTest.java"]);
    expect(observeDirectAffectedTests(root, manifest, planned.affected, listTree)).toEqual([]);
    expect(listTree).not.toHaveBeenCalled();
  });

  it("skips tree scanning when ownTests already fills DIRECT_STOP_CHECK_TEST_CAP", () => {
    const root = tempRoot();
    const ownTests = Array.from({ length: DIRECT_STOP_CHECK_TEST_CAP + 2 }, (_, idx) => `src/own-${idx}.test.ts`);
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(manifest, ["src/hub.ts", ...ownTests]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    const listTree = vi.fn(() => ["src/hub.ts", ...ownTests, "src/caller.test.ts"]);
    const found = observeDirectAffectedTests(root, manifest, planned.affected, listTree);
    expect(found).toEqual(ownTests.slice(0, DIRECT_STOP_CHECK_TEST_CAP));
    expect(listTree).not.toHaveBeenCalled();
  });

  it("logs unread diagnostics to stderr when a candidate test or tsconfig cannot be parsed", () => {
    const root = tempRoot();
    writeRepoFile(root, "src/hub.ts", "export const hub = 1;\n");
    writeRepoFile(root, "src/hub.test.ts", 'import { hub } from "./hub";\n');
    writeRepoFile(root, "tsconfig.json", "{ broken json");
    writeRepoFile(root, "src/caller.test.ts", 'import { hub } from "@/hub";\n');
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(manifest, ["src/hub.ts", "src/hub.test.ts"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const found = observeDirectAffectedTests(root, manifest, planned.affected, () => ["src/hub.ts", "src/hub.test.ts", "src/caller.test.ts"]);
      expect(found).toEqual(["src/hub.test.ts"]);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("direct-import discovery skipped unreadable files"));
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("falls back to own tests and logs stderr when listTree throws", () => {
    const root = tempRoot();
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, testFileSuffixes: [".test.ts"] });
    const graph = makeGraph(manifest, ["src/hub.ts", "src/hub.test.ts"]);
    const planned = planStopChecks(graph, "T1", changed(root, "src/hub.ts"), { ...NO_ATTEMPT_TREE, exists: () => true });
    if (planned.kind !== "known" || planned.affected.kind !== "on") throw new Error("expected on plan");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const found = observeDirectAffectedTests(root, manifest, planned.affected, () => { throw new Error("git missing"); });
      expect(found).toEqual(["src/hub.test.ts"]);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("git missing"));
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

describe("runStopChecks direct-test fast-fail pre-stage (loom#620)", () => {
  function setup(options: Readonly<{
    manifest: FrozenVerificationManifest;
    directFiles: readonly string[];
    onRun: (command: StopCheckCommand) => Readonly<{ result: CompletionCheckRunnerResult; bytes?: Uint8Array }>;
    now?: () => number;
    hookStartedAtMs?: number;
    fileList?: readonly string[];
    changedFile?: string;
    onDirectDiscovery?: () => void;
  }>) {
    const root = tempRoot();
    const launches: StopCheckCommand[] = [];
    const reports = new Map<string, Uint8Array>();
    const ports: StopCheckShellPorts = {
      attemptRoot: () => ({ ok: true, root }),
      acquireRunner: () => ({ kind: "acquired", release: () => null }),
      runCheck: async (command) => {
        launches.push(command);
        const answer = options.onRun(command);
        if (answer.bytes !== undefined && command.reportPolicy.kind === "required-file") {
          reports.set(join(root, command.reportPolicy.path), answer.bytes);
        }
        return answer.result;
      },
      readReport: (path) => {
        const bytes = reports.get(path);
        if (bytes === undefined) throw new Error(`missing report ${path}`);
        return bytes;
      },
      blocks: UNKEPT_BLOCK_COUNTERS,
      pathExists: () => true,
      spellWrite: (_r, p) => ({ ok: true, value: p }),
      directAffectedTests: () => {
        options.onDirectDiscovery?.();
        return options.directFiles;
      },
      keepOpen: () => null,
      now: options.now ?? (() => 1_000_000),
    };
    const input: StopChecksInput = {
      loadGraph: () => makeGraph(options.manifest, options.fileList),
      stateFilePath: join(root, ".loom/active_task_graph.json"),
      taskId: "T1",
      attempt: null,
      agentKey: "s.a",
      changedFiles: () => ({ kind: "observed", changed: changed(root, options.changedFile ?? "src/hub.ts") }),
      taskMutation: () => TASK_RECORD_CHECK_OFF,
      taskOwnerCheck: () => TASK_RECORD_CHECK_OFF,
      lint: () => ({ ok: true, value: { kind: "clean" } }),
      hookStartedAtMs: options.hookStartedAtMs ?? 1_000_000,
      undelivered: async () => null,
    };
    return { ports, input, launches };
  }

  it("blocks immediately when a direct test fails, using acceptanceRunner (fileRunnerOf) and skipping the full affected run", async () => {
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const { ports, input, launches } = setup({
      manifest,
      directFiles: ["src/hub.test.ts", "src/caller.test.ts"],
      onRun: (command) => makeResult(
        command,
        [{ file: "src/caller.test.ts", name: "caller > detects hub break", outcome: "failed" }],
      ),
    });

    const outcome = await runStopChecks(input, ports);

    expect(outcome.kind).toBe("block");
    if (outcome.kind !== "block") throw new Error("expected block");
    expect(outcome.message).toContain(AFFECTED_BLOCK_HEADING);
    expect(outcome.message).toContain("caller > detects hub break");
    expect(outcome.message).toContain("[outside your file list]");
    expect(launches).toHaveLength(1);
    expect(launches[0].args.slice(-2)).toEqual(["src/hub.test.ts", "src/caller.test.ts"]);
    expect(launches[0].args[0]).toBe("run");
    // Slack above 240 s AFFECTED_RUNNER at fresh 270 s stop budget is 30 s.
    expect(launches[0].timeoutMs).toBe(30_000);
  });

  it("still runs the full affected runner when the direct pre-stage passes", async () => {
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const { ports, input, launches } = setup({
      manifest,
      directFiles: ["src/hub.test.ts"],
      onRun: (command) => makeResult(
        command,
        [{ file: "src/hub.test.ts", name: "hub > works", outcome: "passed" }],
      ),
    });

    const outcome = await runStopChecks(input, ports);

    expect(outcome).toEqual({ kind: "passed" });
    expect(launches).toHaveLength(2);
    expect(launches[0].args[0]).toBe("run");
    expect(launches[0].args.slice(-1)).toEqual(["src/hub.test.ts"]);
    expect(launches[1].args[0]).toBe("related");
    expect(launches[1].args.slice(-2)).toEqual(["src/hub.ts", "src/hub.test.ts"]);
  });

  it("blocks on a direct failure even when remaining hook budget is too small for the full affected runner, and never falsely passes when direct passes", async () => {
    const slowAffected = { ...AFFECTED_RUNNER, timeoutMs: 180_000 };
    const manifest = mutationManifest({ affectedRunner: slowAffected, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    // Leave 90 s before deadline (< 180 s affected timeout, >= 60 s direct timeout).
    const hookStartedAtMs = 1_000_000;
    const nowAt = hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS - 90_000;

    const failingRun = setup({
      manifest,
      directFiles: ["src/hub.test.ts"],
      hookStartedAtMs,
      now: () => nowAt,
      onRun: (command) => makeResult(
        command,
        [{ file: "src/hub.test.ts", name: "hub > fails fast", outcome: "failed" }],
      ),
    });
    const blocked = await runStopChecks(failingRun.input, failingRun.ports);
    expect(blocked.kind).toBe("block");
    expect(failingRun.launches).toHaveLength(1);

    const passingRun = setup({
      manifest,
      directFiles: ["src/hub.test.ts"],
      hookStartedAtMs,
      now: () => nowAt,
      onRun: (command) => makeResult(
        command,
        [{ file: "src/hub.test.ts", name: "hub > passes", outcome: "passed" }],
      ),
    });
    const noted = await runStopChecks(passingRun.input, passingRun.ports);
    expect(noted.kind).toBe("note");
    if (noted.kind !== "note") throw new Error("expected budget-exhausted note");
    expect(noted.message).toContain("stop hook budget was exhausted before the affected runner could run in full");
    expect(passingRun.launches).toHaveLength(1);
  });

  it("skips direct discovery and pre-stage when remaining hook budget is smaller than directTimeoutMs", async () => {
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const hookStartedAtMs = 1_000_000;
    // Leave 30 s before deadline (< 60 s baseDirectTimeoutMs and < 240 s AFFECTED_RUNNER).
    const nowAt = hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS - 30_000;
    const discovered = vi.fn();
    const { ports, input, launches } = setup({
      manifest,
      directFiles: ["src/hub.test.ts"],
      hookStartedAtMs,
      now: () => nowAt,
      onDirectDiscovery: discovered,
      onRun: (command) => makeResult(command, [{ file: "src/hub.test.ts", name: "hub > ok", outcome: "passed" }]),
    });

    const outcome = await runStopChecks(input, ports);

    expect(outcome.kind).toBe("note");
    if (outcome.kind !== "note") throw new Error("expected budget-exhausted note");
    expect(outcome.message).toContain("stop hook budget was exhausted before the affected runner could run in full");
    expect(discovered).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
  });

  it("caps directTimeoutMs to slack above plan.command.timeoutMs and skips pre-stage when slack is below 5 s", async () => {
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const hookStartedAtMs = 1_000_000;
    const deadline = hookStartedAtMs + STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS;
    // 242 s left => 2 s slack above 240 s affectedRunner (< 5 s floor), so skip pre-stage and run full affectedRunner directly.
    const discovered = vi.fn();
    const tight = setup({
      manifest,
      directFiles: ["src/hub.test.ts"],
      hookStartedAtMs,
      now: () => deadline - 242_000,
      onDirectDiscovery: discovered,
      onRun: (command) => makeResult(command, [{ file: "src/hub.test.ts", name: "hub > ok", outcome: "passed" }]),
    });

    expect(await runStopChecks(tight.input, tight.ports)).toEqual({ kind: "passed" });
    expect(discovered).not.toHaveBeenCalled();
    expect(tight.launches).toHaveLength(1);
    expect(tight.launches[0].args[0]).toBe("related");
  });

  it("falls through to the full affected runner when the direct pre-stage cannot build a command or times out, logging diagnostics", async () => {
    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, acceptanceRunner: ACCEPTANCE_RUNNER, testFileSuffixes: [".test.ts"] });
    const engineManifest = mutationManifest({
      affectedRunner: { ...AFFECTED_RUNNER, cwd: "engine" },
      acceptanceRunner: { ...ACCEPTANCE_RUNNER, cwd: "engine" },
      testFileSuffixes: [".test.ts"],
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // Command refusal (file outside runner.cwd) logs and falls through to full affected run.
      const refused = setup({
        manifest: engineManifest,
        directFiles: ["outside/escape.test.ts"],
        fileList: ["engine/src/hub.ts", "engine/src/hub.test.ts"],
        changedFile: "engine/src/hub.ts",
        onRun: (command) => makeResult(command, [{ file: "engine/src/hub.test.ts", name: "hub > ok", outcome: "passed" }]),
      });
      expect(await runStopChecks(refused.input, refused.ports)).toEqual({ kind: "passed" });
      expect(refused.launches).toHaveLength(1);
      expect(refused.launches[0].args[0]).toBe("related");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("skipping direct-test pre-stage"));

      // Timeout during direct pre-stage logs reason, does not block or pass, and falls through to full affected run.
      let call = 0;
      const timedOut = setup({
        manifest,
        directFiles: ["src/hub.test.ts"],
        onRun: (command) => {
          call++;
          return call === 1
            ? makeResult(command, [{ file: "src/hub.test.ts", name: "partial", outcome: "failed" }], { timedOut: true, signal: "SIGKILL" })
            : makeResult(command, [{ file: "src/hub.test.ts", name: "hub > ok", outcome: "passed" }]);
        },
      });
      expect(await runStopChecks(timedOut.input, timedOut.ports)).toEqual({ kind: "passed" });
      expect(timedOut.launches).toHaveLength(2);
      expect(timedOut.launches[0].args[0]).toBe("run");
      expect(timedOut.launches[1].args[0]).toBe("related");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("direct-test pre-stage for T1 did not decide"));
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
