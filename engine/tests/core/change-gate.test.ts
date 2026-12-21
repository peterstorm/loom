/**
 * The Change Gate's pure core (ADR-0162): what each step reads out of a diff,
 * how each observation becomes a verdict, and that a step which could not
 * decide never lets the gate pass.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  affectedTestsPlan,
  affectedTestsVerdict,
  changeDigest,
  changeGateOutcome,
  changeGateReceipt,
  changeScopeOf,
  fixProofPlan,
  fixProofVerdict,
  lintVerdict,
  mutationPlanFor,
  mutationVerdict,
  renderChangeGate,
  typecheckVerdict,
  type ChangedPath,
  type StepRecord,
  type StepVerdict,
} from "../../src/core/change-gate";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { taskMutationResultOf, taskMutationUnavailable } from "../../src/core/task-mutation-check";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { junitReport, mutationManifest, talliedResult, type JunitCase } from "../fixtures/task-mutation";

const present = (...paths: readonly string[]): readonly ChangedPath[] => paths.map((path) => ({ path, present: true }));
const deleted = (path: string): ChangedPath => ({ path, present: false });
const manifest = mutationManifest({ cwd: "engine" });

const PASSED: StepVerdict = { kind: "passed", detail: "fine" };
const FAILED: StepVerdict = { kind: "failed", findings: ["broken"] };
const NOT_OWED: StepVerdict = { kind: "not-owed", reason: "nothing to judge" };
const UNDECIDED: StepVerdict = { kind: "undecided", reason: "no answer" };

const reported = (...cases: readonly JunitCase[]): MatrixTestRun => ({
  kind: "exited", exitCode: cases.some(({ outcome }) => outcome === "failed") ? 1 : 0, signal: null,
  report: { kind: "produced", bytes: junitReport(cases), runRoot: RUN_ROOT },
});
const pass: JunitCase = { file: "a.test.ts", name: "adds", outcome: "passed" };
const fail: JunitCase = { file: "a.test.ts", name: "refuses", outcome: "failed" };
/** Vitest names the one testcase of a file that failed to load after the file. */
const unloaded: JunitCase = { file: "a.test.ts", name: "a.test.ts", outcome: "failed" };
const TIMED_OUT: MatrixTestRun = { kind: "timed-out", elapsedMs: 900 };
const NO_START: MatrixTestRun = { kind: "spawn-failed", message: "no such runner" };

describe("changeScopeOf", () => {
  it("sorts a diff into what each step reads", () => {
    const scope = changeScopeOf([
      ...present("README.md", "engine/src/a.ts", "engine/src/a.test.ts", "engine/src/a.d.ts", "pi/b.ts"),
      deleted("engine/src/gone.ts"),
    ], manifest);
    expect(scope).toMatchObject({
      present: ["README.md", "engine/src/a.ts", "engine/src/a.test.ts", "engine/src/a.d.ts", "pi/b.ts"],
      compiled: ["engine/src/a.ts", "engine/src/a.test.ts", "engine/src/a.d.ts", "pi/b.ts", "engine/src/gone.ts"],
      code: ["engine/src/a.ts", "pi/b.ts", "engine/src/gone.ts"],
      tests: ["engine/src/a.test.ts"],
      mutable: ["engine/src/a.ts"],
      affecting: ["engine/src/a.ts", "engine/src/a.test.ts"],
    });
  });

  it("hands test support to the runner and never mutates it", () => {
    const scope = changeScopeOf(present("fixtures/repo.ts"), mutationManifest({ testSupportRoots: ["fixtures"] }));
    expect(scope).toMatchObject({ code: [], mutable: [], affecting: ["fixtures/repo.ts"] });
  });

  it("reaches no test without a declared runner", () => {
    const scope = changeScopeOf(present("src/a.ts", "src/a.test.ts"), null);
    expect(scope).toMatchObject({ code: ["src/a.ts"], tests: [], mutable: [], affecting: [], runner: { kind: "undeclared" } });
    const settled = { kind: "settled", verdict: { kind: "not-owed", reason: expect.stringContaining("affectedRunner") } };
    expect(affectedTestsPlan(scope)).toMatchObject(settled);
    expect(mutationPlanFor(scope, PASSED)).toMatchObject(settled);
    expect(fixProofPlan("fix", scope)).toMatchObject(settled);
  });

  it("never hands a deleted file to lint, the runner or the mutator", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.record({
        path: fc.tuple(fc.constantFrom("engine/", "pi/", ""), fc.stringMatching(/^[a-z]{1,6}$/), fc.constantFrom(".ts", ".test.ts", ".md"))
          .map((parts) => parts.join("")),
        present: fc.boolean(),
      }), { selector: ({ path }) => path }),
      (changed) => {
        const gone = new Set(changed.filter((file) => !file.present).map(({ path }) => path));
        const scope = changeScopeOf(changed, manifest);
        expect([...scope.present, ...scope.tests, ...scope.mutable, ...scope.affecting].filter((path) => gone.has(path))).toEqual([]);
      },
    ));
  });
});

describe("the plans", () => {
  const scope = changeScopeOf(present("engine/src/a.ts", "engine/src/a.test.ts"), manifest);
  const docs = changeScopeOf(present("README.md"), manifest);

  it("runs the affected tests over the changed source and tests, or owes nothing", () => {
    expect(affectedTestsPlan(scope)).toMatchObject({ kind: "run", files: ["engine/src/a.ts", "engine/src/a.test.ts"] });
    expect(affectedTestsPlan(docs)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
  });

  it.each([[FAILED], [UNDECIDED]])("mutates nothing once the affected tests did not pass (%o)", (affected) => {
    expect(mutationPlanFor(scope, affected)).toMatchObject({ kind: "settled", verdict: { kind: "undecided" } });
  });

  it.each([[PASSED], [NOT_OWED]])("mutates changed source when the affected tests did not object (%o)", (affected) => {
    expect(mutationPlanFor(scope, affected)).toMatchObject({ kind: "run", mutable: ["engine/src/a.ts"], tests: ["engine/src/a.test.ts"] });
  });

  it("owes no mutation without changed source, or when the operator switched it off", () => {
    expect(mutationPlanFor(docs, PASSED)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
    const off = changeScopeOf(present("src/a.ts"), mutationManifest({ taskMutationCheck: "off" }));
    expect(mutationPlanFor(off, PASSED)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed", reason: expect.stringContaining("off") } });
  });

  it("proves a fix by its changed tests, taking back the changed source alone", () => {
    expect(fixProofPlan("fix", scope)).toMatchObject({ kind: "run", tests: ["engine/src/a.test.ts"], revert: ["engine/src/a.ts"] });
  });

  it("fails a fix that changed no test, and asks nothing of a change that is no fix or touches no source", () => {
    const untested = changeScopeOf(present("engine/src/a.ts"), manifest);
    expect(fixProofPlan("fix", untested)).toMatchObject({ kind: "settled", verdict: { kind: "failed" } });
    expect(fixProofPlan("change", untested)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
    expect(fixProofPlan("fix", docs)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
  });
});

describe("the verdicts", () => {
  it("lint: violations fail, an engine error alone is undecided, clean files pass", () => {
    const clean = { kind: "clean" } as const;
    const error = { kind: "error", text: "rules did not load" } as const;
    expect(lintVerdict([])).toMatchObject({ kind: "not-owed" });
    expect(lintVerdict([clean, clean])).toMatchObject({ kind: "passed" });
    expect(lintVerdict([clean, error])).toEqual({ kind: "undecided", reason: "rules did not load" });
    expect(lintVerdict([error, { kind: "violations", text: "a.ts: no" }])).toEqual({ kind: "failed", findings: ["a.ts: no"] });
  });

  it("typecheck: any diagnostic of the project fails, and a project with no answer is undecided", () => {
    const completed = { kind: "completed", diagnostics: [], global: [] } as const;
    const caller = { file: "/r/src/caller.ts", line: 2, column: 5, code: 2554, message: "Expected 1 arguments" };
    expect(typecheckVerdict([])).toMatchObject({ kind: "not-owed" });
    expect(typecheckVerdict([{ project: "tsconfig.json", outcome: completed }])).toMatchObject({ kind: "passed" });
    expect(typecheckVerdict([{ project: "tsconfig.json", outcome: { ...completed, diagnostics: [caller] } }]))
      .toEqual({ kind: "failed", findings: ["/r/src/caller.ts:2:5 TS2554: Expected 1 arguments"] });
    expect(typecheckVerdict([{ project: "tsconfig.json", outcome: { ...completed, global: [{ code: 18003, message: "No inputs" }] } }]))
      .toEqual({ kind: "failed", findings: ["tsconfig.json: TS18003: No inputs"] });
    for (const outcome of [{ kind: "busy" }, { kind: "timed-out", afterMs: 5 }, { kind: "failed", reason: "crashed" }] as const) {
      expect(typecheckVerdict([{ project: "a", outcome: completed }, { project: "b", outcome }]))
        .toMatchObject({ kind: "undecided", reason: expect.stringMatching(/^b: /) });
    }
  });

  it.each<[string, MatrixTestRun, StepVerdict["kind"], StepVerdict["kind"]]>([
    ["every test passes", reported(pass), "passed", "failed"],
    ["one test fails", reported(pass, fail), "failed", "passed"],
    ["no test runs", reported(), "not-owed", "undecided"],
    ["a test file does not load", reported(unloaded), "failed", "undecided"],
    ["the run hangs", TIMED_OUT, "undecided", "undecided"],
    ["the runner does not start", NO_START, "undecided", "undecided"],
  ])("when %s, the affected tests and the fix proof read it oppositely", (_when, run, affected, fixProof) => {
    expect(affectedTestsVerdict(run).kind).toBe(affected);
    expect(fixProofVerdict(run).kind).toBe(fixProof);
  });

  it("mutation: survivors fail by name, and a run that judged nothing is undecided", () => {
    const survivor = {
      mutant: {
        id: "m", path: "src/a.ts", line: 2, column: 3, start: 0, end: 1, operator: "guard-removal" as const,
        original: "if (x) throw e;", replacement: ";",
      },
      outcome: "survived" as const,
    };
    expect(mutationVerdict(taskMutationResultOf([survivor], 1)))
      .toMatchObject({ kind: "failed", findings: [expect.stringContaining("src/a.ts:2:3 guard-removal")] });
    expect(mutationVerdict(talliedResult({ killed: 3, candidates: 9 }))).toMatchObject({ kind: "passed" });
    expect(mutationVerdict(talliedResult({ candidates: 0 }))).toMatchObject({ kind: "not-owed" });
    expect(mutationVerdict(talliedResult({ invalid: 2, candidates: 2 }))).toMatchObject({ kind: "undecided" });
    expect(mutationVerdict(taskMutationUnavailable("no worktree"))).toEqual({ kind: "undecided", reason: "no worktree" });
  });
});

describe("the outcome and the receipt", () => {
  const verdict = fc.constantFrom(PASSED, FAILED, NOT_OWED, UNDECIDED);
  const steps = fc.array(verdict.map((value): StepRecord => ({ step: "lint", verdict: value, durationMs: 1 })), { maxLength: 6 });

  it("passes exactly when no step failed and none was undecided", () => {
    fc.assert(fc.property(steps, (records) => {
      const kinds = new Set(records.map((record) => record.verdict.kind));
      const outcome = changeGateOutcome(records);
      expect(outcome === "passed").toBe(!kinds.has("failed") && !kinds.has("undecided"));
      expect(outcome === "failed").toBe(kinds.has("failed"));
    }));
  });

  it("binds the digest to the base and to every byte, whatever the order of the files", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const a = { path: "a.ts", bytes: bytes("a") };
    const b = { path: "b.ts", bytes: bytes("b") };
    expect(changeDigest("base", [a, b])).toBe(changeDigest("base", [b, a]));
    const others = [
      changeDigest("other", [a, b]),
      changeDigest("base", [a]),
      changeDigest("base", [a, { ...b, bytes: bytes("c") }]),
      changeDigest("base", [a, { ...b, bytes: null }]),
    ];
    expect(new Set([changeDigest("base", [a, b]), ...others]).size).toBe(5);
  });

  it("renders each step with its answer, and indents what it found", () => {
    const receipt = changeGateReceipt(
      { mode: "fix", base: "0123456789abcdef", digest: changeDigest("base", []), startedAt: "2026-12-21T00:00:00.000Z" },
      [{ step: "lint", verdict: FAILED, durationMs: 1500 }, { step: "typecheck", verdict: UNDECIDED, durationMs: 0 }],
    );
    expect(receipt.outcome).toBe("failed");
    expect(renderChangeGate(receipt)).toBe([
      "Change Gate: failed (against 0123456789ab)",
      "- lint (1.5 s) FAILED: 1 finding(s)",
      "    broken",
      "- typecheck (0.0 s) UNDECIDED: no answer",
    ].join("\n"));
  });
});
