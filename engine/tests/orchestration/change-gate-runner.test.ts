/**
 * What the Change Gate hands its mutation step (ADR-0208), with plain fakes for
 * its ports: the tests the affected-tests step's run found by itself, the
 * limits and budgets, and that what the step's tests said reaches the receipt.
 */

import { describe, expect, it } from "vitest";
import { changeScopeOf, type ChangeScope } from "../../src/core/change-gate";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { runChangeGateSteps, type ChangeGatePorts } from "../../src/orchestration/change-gate-runner";
import type { ChangedLineMutation } from "../../src/orchestration/task-mutation-runner";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { mixedManifest } from "../fixtures/second-toolchain";
import { junitReport, talliedResult } from "../fixtures/task-mutation";
import { ledgerRunner } from "../fixtures/task-mutation-repo";

const runner = ledgerRunner({ cwd: "engine" });
const { cwd: _cwd, ...fileRunner } = runner;
const CHANGED = ["engine/src/ledger.ts", "engine/tests/changed.test.ts"];
const SCOPE: ChangeScope = {
  present: CHANGED, compiled: CHANGED, unplaced: [], code: ["engine/src/ledger.ts"], tests: ["engine/tests/changed.test.ts"],
  mutable: ["engine/src/ledger.ts"], affecting: CHANGED, runner: { kind: "declared", runners: { affectedRunner: runner }, fileRunner, mutation: "on" },
  otherToolchains: { affecting: [], mutable: [], tests: [] },
};
const PASSED = { kind: "passed", detail: "" } as const;
const passing = (...files: readonly string[]): MatrixTestRun => ({
  kind: "exited", exitCode: 0, signal: null,
  report: { kind: "produced", bytes: junitReport(files.map((file) => ({ file, name: "works", outcome: "passed" }))), runRoot: RUN_ROOT },
});

/** Run the steps over `scope` when the affected tests end as `run`; the verdicts, and what the mutation step was asked. */
async function gate(run: MatrixTestRun, scope: ChangeScope = SCOPE) {
  const asked: ChangedLineMutation[] = [];
  const ports: ChangeGatePorts = {
    lint: () => PASSED, typecheck: async () => PASSED, runTests: async () => run, now: () => 0,
    mutate: async (input) => {
      asked.push(input);
      return {
        result: talliedResult({ killed: 1, candidates: 1 }),
        evidence: { kills: [{ by: "engine/tests/ledger.test.ts", mutant: { path: "engine/src/ledger.ts", line: 2, column: 3 } }], notAsked: [] },
      };
    },
  };
  const [, , , mutation] = await runChangeGateSteps({ root: RUN_ROOT, base: "0".repeat(40), mode: "change", scope }, ports);
  return { asked, mutation: mutation.verdict };
}

describe("the Change Gate's mutation step", () => {
  it("may ask the tests the affected run found by itself, within ten minutes, a minute each alone and 24 a file", async () => {
    const { asked } = await gate(passing("tests/changed.test.ts", "tests/ledger.test.ts", "tests/other.test.ts"));
    expect(asked).toMatchObject([{
      budgetMs: 1_800_000, longestRunMs: 300_000,
      order: {
        kind: "quick-tests-first", fileRunner, quickLimitMs: 60_000, togetherMs: 300_000,
        direct: { found: [{ path: "engine/tests/ledger.test.ts" }, { path: "engine/tests/other.test.ts" }], trialLimitMs: 60_000, budgetMs: 600_000, perFile: 24 },
      },
    }]);
  });

  it("names in its verdict the test that killed a mutant alone", async () => {
    expect((await gate(passing("tests/ledger.test.ts"))).mutation)
      .toMatchObject({ kind: "passed", detail: expect.stringContaining("engine/tests/ledger.test.ts (engine/src/ledger.ts:2:3)") });
  });

  it("hands on every declared runner, and still names that test when another toolchain's file leaves the step undecided", async () => {
    const source = "scripts/find.ts";
    const scope = changeScopeOf([{ path: "src/main/java/a/A.java", standing: "file" }, { path: source, standing: "file" }], [], mixedManifest());
    const { asked, mutation } = await gate(passing("src/test/java/a/ATest.java"), scope);
    expect(asked).toMatchObject([{ mutable: ["src/main/java/a/A.java"], runners: { affectedRunner: { executable: "mvn" }, toolchainRunners: [{ runner: { executable: "bun" } }] } }]);
    expect(mutation).toMatchObject({ kind: "undecided", reason: expect.stringMatching(/engine\/tests\/ledger\.test\.ts \(engine\/src\/ledger\.ts:2:3\).*another toolchain owns scripts\/find\.ts$/) });
  });

  it("asks nothing when the affected tests gave no answer", async () => {
    const { asked, mutation } = await gate({ kind: "timed-out", elapsedMs: 1 });
    expect([asked, mutation.kind]).toEqual([[], "undecided"]);
  });

  it("goes on after a step that throws, which is undecided and names the cause, and times each step", async () => {
    let ms = 0;
    const steps = await runChangeGateSteps({ root: RUN_ROOT, base: "0".repeat(40), mode: "change", scope: SCOPE }, {
      lint: () => { ms += 5; throw new Error("no rules"); }, typecheck: async () => PASSED, now: () => ms,
      runTests: async () => { ms += 7; throw new Error("no worktree"); }, mutate: async () => { throw new Error("not reached"); },
    });
    expect(steps.slice(0, 3)).toEqual([
      { step: "lint", verdict: { kind: "undecided", reason: "the step failed while it ran: no rules" }, durationMs: 5 },
      { step: "typecheck", verdict: PASSED, durationMs: 0 },
      { step: "affected-tests", verdict: { kind: "undecided", reason: "the step failed while it ran: no worktree" }, durationMs: 7 },
    ]);
    expect(steps[3].verdict.kind).toBe("undecided");
  });
});
