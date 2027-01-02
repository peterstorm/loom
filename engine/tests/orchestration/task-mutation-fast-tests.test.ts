/**
 * Fast-test prioritization inside `runTaskMutationCheck` (loom#620, ADR-0208):
 * Task Mutation Check asks the Task's declared tests first, then repository
 * tests that directly import the mutated file (via `fileRunnerOf`), before
 * falling back to the full `affectedRunner`, while keeping total wall time
 * inside `TASK_RECORD_CHECK_DEADLINE_MS`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { taskMutationDuty } from "../../src/core/task-mutation-check";
import { runOnce, type ExecuteMatrixTest } from "../../src/orchestration/mutation-run-steps";
import { runTaskMutationCheck } from "../../src/orchestration/task-mutation-runner";
import { TASK_RECORD_CHECK_DEADLINE_MS } from "../../src/core/task-record";
import { cleanupTaskMutationRepos, LEDGER, ledgerTestText, taskMutationRepo } from "../fixtures/task-mutation-repo";
import { mutationManifest, type AffectedRunnerDeclaration } from "../fixtures/task-mutation";

afterEach(cleanupTaskMutationRepos);

describe("runTaskMutationCheck fast-test prioritization (loom#620)", () => {
  const DIRECT = "src/direct-importer.test.mjs";
  const WIDE = `${LEDGER.impl} ${LEDGER.test}`;

  it("prioritizes declared tests then direct-importing repository tests, settling all mutants without running the wide affected command", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    at.write(DIRECT, ledgerTestText("strong"));
    const duty = taskMutationDuty(at.graph, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error("expected owed duty");

    const runs: string[] = [];
    const execute: ExecuteMatrixTest = (workspace, command, variant) => {
      runs.push(command.args.slice(1).join(" "));
      return runOnce(workspace, command, variant);
    };

    const result = await runTaskMutationCheck(
      { root: at.root, graph: at.graph, duty, now: Date.now },
      { execute },
    );

    expect(result.kind).toBe("clean");
    expect(runs).toContain(LEDGER.test);
    expect(runs).toContain(DIRECT);
    expect(runs).not.toContain(WIDE);
  });

  it("uses acceptanceRunner via fileRunnerOf for solo tests when acceptanceRunner shares affectedRunner.cwd", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const acceptanceReport = ".loom/completion-reports/acceptance.junit.xml";
    const acceptance: AffectedRunnerDeclaration = {
      executable: "node",
      args: [LEDGER.runner, "--acceptance", "{files}"],
      cwd: ".",
      timeoutMs: 30_000,
      report: { kind: "required-file", path: acceptanceReport },
    };
    const baseAffectedRunner = at.graph.verification_manifest?.affectedRunner;
    if (baseAffectedRunner === undefined) throw new Error("expected affectedRunner");
    const manifestWithAcceptance = mutationManifest({
      affectedRunner: baseAffectedRunner,
      acceptanceRunner: acceptance,
      testFileSuffixes: [".test.mjs"],
    });
    const graphWithAcceptance = { ...at.graph, verification_manifest: manifestWithAcceptance };
    const duty = taskMutationDuty(graphWithAcceptance, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error("expected owed duty");

    const launched: { args: readonly string[]; reportPath: string | null }[] = [];
    const execute: ExecuteMatrixTest = (workspace, command, variant) => {
      launched.push({
        args: command.args,
        reportPath: command.reportPolicy.kind === "required-file" ? command.reportPolicy.path : null,
      });
      // `scripts/runner.mjs` always writes `LEDGER.report`; point `runOnce` at it after recording the command's reportPolicy.
      return runOnce(workspace, { ...command, reportPolicy: baseAffectedRunner.report }, variant);
    };

    const result = await runTaskMutationCheck(
      { root: at.root, graph: graphWithAcceptance, duty, now: Date.now },
      { execute },
    );

    expect(result.kind).toBe("clean");
    expect(launched.length).toBeGreaterThan(0);
    // Solo runs used acceptanceRunner (its "--acceptance" arg and report path) and settled all mutants before affectedRunner.
    expect(launched.every(({ args, reportPath }) => args.includes("--acceptance") && reportPath === acceptanceReport)).toBe(true);
  });

  it("counts direct-test stage time against TASK_RECORD_CHECK_DEADLINE_MS rather than pausing the outer clock", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    at.write(DIRECT, ledgerTestText("weak"));
    const duty = taskMutationDuty(at.graph, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error("expected owed duty");

    let clockMs = 0;
    const runs: string[] = [];
    const execute: ExecuteMatrixTest = async (workspace, command, variant) => {
      const files = command.args.slice(1).join(" ");
      runs.push(files);
      if (files === DIRECT) clockMs += TASK_RECORD_CHECK_DEADLINE_MS;
      return runOnce(workspace, command, variant);
    };

    const result = await runTaskMutationCheck(
      { root: at.root, graph: at.graph, duty, now: () => clockMs },
      { execute },
    );

    // Direct test burned the entire 480 s deadline, so the outer affected run sees no remaining budget and stops without launching WIDE.
    expect(runs).toContain(DIRECT);
    expect(runs).not.toContain(WIDE);
    expect(result.kind).toBe("unavailable");
  });

  it("skips direct tests and logs notAsked when declared quick tests leave less than one trial before TASK_RECORD_CHECK_DEADLINE_MS", async () => {
    const at = taskMutationRepo({ tests: "weak" });
    at.write(DIRECT, ledgerTestText("strong"));
    const duty = taskMutationDuty(at.graph, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error("expected owed duty");

    let clockMs = 0;
    const runs: string[] = [];
    let mutantCalls = 0;
    const execute: ExecuteMatrixTest = async (workspace, command, variant) => {
      const files = command.args.slice(1).join(" ");
      runs.push(files);
      if (files === LEDGER.test && variant.kind === "mutant") {
        mutantCalls++;
        // Leave only 10 s before TASK_RECORD_CHECK_DEADLINE_MS (< 30 s runner timeout) after the first quick mutant run.
        if (mutantCalls === 1) clockMs = TASK_RECORD_CHECK_DEADLINE_MS - 10_000;
      }
      return runOnce(workspace, command, variant);
    };
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await runTaskMutationCheck(
        { root: at.root, graph: at.graph, duty, now: () => clockMs },
        { execute },
      );
      expect(runs).toContain(LEDGER.test);
      expect(runs).not.toContain(DIRECT);
      expect(runs).not.toContain(WIDE);
      expect(result.kind).toBe("unavailable");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining(`${DIRECT} (no time left to try it alone)`));
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("falls back to declared tests and the affected run when repository tree listing throws, logging the cause", async () => {
    const at = taskMutationRepo({ tests: "strong" });
    const duty = taskMutationDuty(at.graph, LEDGER.taskId);
    if (duty.kind !== "owed") throw new Error("expected owed duty");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const result = await runTaskMutationCheck(
        { root: at.root, graph: at.graph, duty, now: Date.now },
        { listTree: () => { throw new Error("git ls-files unavailable"); } },
      );
      expect(result.kind).toBe("clean");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("git ls-files unavailable"));
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
