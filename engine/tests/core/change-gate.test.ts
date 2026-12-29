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
  titleDeclaresFix,
  typecheckVerdict,
  wholeChangeSteps,
  type ChangedPath,
  type ChangeScope,
  type ChangeGateStep,
  type ChangeGateSteps,
  type CheckedProject,
  type StepRecord,
  type StepVerdict,
} from "../../src/core/change-gate";
import type { MatrixTestRun } from "../../src/core/owner-verification/types";
import { NO_EVIDENCE_TEXT, taskMutationResultOf, taskMutationUnavailable } from "../../src/core/task-mutation-check";
import { RUN_ROOT } from "../fixtures/mocha-report";
import { mixedManifest } from "../fixtures/second-toolchain";
import { ACCEPTANCE_REPORT, ACCEPTANCE_RUNNER, AFFECTED_REPORT } from "../fixtures/stop-check-runners";
import { junitReport, mutationManifest, talliedResult, type JunitCase } from "../fixtures/task-mutation";

const present = (...paths: readonly string[]): readonly ChangedPath[] => paths.map((path) => ({ path, standing: "file" }));
const gone = (path: string): ChangedPath => ({ path, standing: "gone" });
const manifest = mutationManifest({ cwd: "engine" });

const PASSED: StepVerdict = { kind: "passed", detail: "fine" };
const FAILED: StepVerdict = { kind: "failed", findings: ["broken"] };
const NOT_OWED: StepVerdict = { kind: "not-owed", reason: "nothing to judge" };
const UNDECIDED: StepVerdict = { kind: "undecided", reason: "no answer" };

const reported = (...cases: readonly JunitCase[]): Extract<MatrixTestRun, { kind: "exited" }> => ({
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
      gone("engine/src/gone.test.ts"),
      gone("pi/gone.ts"),
    ], ["engine/src/other.test.ts"], manifest);
    expect(scope).toMatchObject({
      present: ["README.md", "engine/src/a.ts", "engine/src/a.test.ts", "engine/src/a.d.ts", "pi/b.ts"],
      compiled: ["engine/src/a.ts", "engine/src/a.test.ts", "engine/src/a.d.ts", "pi/b.ts"],
      unplaced: ["engine/src/gone.test.ts", "pi/gone.ts"],
      code: ["engine/src/a.ts", "pi/b.ts", "pi/gone.ts"],
      tests: ["engine/src/a.test.ts"],
      mutable: ["engine/src/a.ts"],
      affecting: ["engine/src/a.ts", "engine/src/a.test.ts"],
    });
  });

  it("hands test support to the runner and never mutates it", () => {
    const scope = changeScopeOf(present("fixtures/repo.ts"), [], mutationManifest({ testSupportRoots: ["fixtures"] }));
    expect(scope).toMatchObject({ code: [], mutable: [], affecting: ["fixtures/repo.ts"] });
  });

  it("reaches no test without a declared runner", () => {
    const scope = changeScopeOf(present("src/a.ts", "src/a.test.ts"), [], null);
    expect(scope).toMatchObject({ code: ["src/a.ts"], tests: [], mutable: [], affecting: [], runner: { kind: "undeclared" } });
    const settled = { kind: "settled", verdict: { kind: "not-owed", reason: expect.stringContaining("affectedRunner") } };
    expect(affectedTestsPlan(scope)).toMatchObject(settled);
    expect(mutationPlanFor(scope, PASSED)).toMatchObject(settled);
    expect(fixProofPlan("fix", scope)).toMatchObject(settled);
  });

  it.each([
    ["source", "engine/src/gone.mjs", {}],
    ["test support", "engine/fixtures/gone.mjs", { testSupportRoots: ["engine/fixtures"] }],
  ])("runs every test beneath the runner's cwd once %s is gone, for no runner can say what it affected", (_what, path, declared) => {
    const tree = ["engine/a.test.ts", "engine/src/b.test.ts", "engine/src/b.ts", "pi/c.test.ts", "README.md"];
    const scope = changeScopeOf([gone(path)], tree, mutationManifest({ cwd: "engine", ...declared }));
    expect(affectedTestsPlan(scope)).toMatchObject({ kind: "run", files: ["engine/a.test.ts", "engine/src/b.test.ts"] });
    expect(scope).toMatchObject({ tests: [], mutable: [] });
  });

  it("owes no run for a deletion nothing can test", () => {
    for (const path of ["engine/src/gone.test.ts", "engine/gone.md", "pi/gone.ts"]) {
      expect(affectedTestsPlan(changeScopeOf([gone(path)], ["engine/a.test.ts"], manifest))).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
    }
    expect(affectedTestsPlan(changeScopeOf([gone("engine/src/gone.ts")], [], manifest))).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
  });

  it("asks for the projects around a changed tsconfig, whatever its name", () => {
    const scope = changeScopeOf([...present("engine/tsconfig.json", "tsconfig.app.json", "package.json"), gone("tsconfig.old.json")], [], manifest);
    expect(scope).toMatchObject({ compiled: [], unplaced: ["engine/tsconfig.json", "tsconfig.app.json", "tsconfig.old.json"] });
  });

  it("never hands a file that is gone to lint, the compiler's lookup, the runner or the mutator", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.record({
        path: fc.tuple(fc.constantFrom("engine/", "pi/", ""), fc.stringMatching(/^[a-z]{1,6}$/), fc.constantFrom(".ts", ".test.ts", ".md"))
          .map((parts) => parts.join("")),
        standing: fc.constantFrom("file" as const, "gone" as const),
      }), { selector: ({ path }) => path }),
      (changed) => {
        const missing = new Set(changed.filter(({ standing }) => standing === "gone").map(({ path }) => path));
        const tree = ["engine/kept.test.ts", ...changed.filter(({ standing }) => standing === "file").map(({ path }) => path)];
        const scope = changeScopeOf(changed, tree, manifest);
        const handed = [...scope.present, ...scope.compiled, ...scope.tests, ...scope.mutable, ...scope.affecting];
        expect(handed.filter((path) => missing.has(path))).toEqual([]);
        expect(new Set(scope.affecting).size).toBe(scope.affecting.length);
      },
    ));
  });
});

describe("the plans", () => {
  const scope = changeScopeOf(present("engine/src/a.ts", "engine/src/a.test.ts"), [], manifest);
  const docs = changeScopeOf(present("README.md"), [], manifest);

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

  it.each([
    ["the acceptance runner, which runs exactly that file", "engine", ACCEPTANCE_REPORT],
    ["the affected runner when the acceptance runner launches elsewhere", ".", AFFECTED_REPORT],
    ["the affected runner when no acceptance runner is declared", null, AFFECTED_REPORT],
  ])("tries one test file with %s", (_which, cwd, path) => {
    const declared = mutationManifest({ cwd: "engine", ...(cwd === null ? {} : { acceptanceRunner: { ...ACCEPTANCE_RUNNER, cwd } }) });
    const plan = mutationPlanFor(changeScopeOf(present("engine/src/a.ts"), [], declared), PASSED);
    expect(plan).toMatchObject({ kind: "run", runners: { affectedRunner: { report: { path: AFFECTED_REPORT } } }, fileRunner: { report: { path } } });
    expect(plan.kind === "run" && "cwd" in plan.fileRunner).toBe(false);
  });

  it("owes no mutation without changed source, or when the operator switched it off", () => {
    expect(mutationPlanFor(docs, PASSED)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
    const off = changeScopeOf(present("src/a.ts"), [], mutationManifest({ taskMutationCheck: "off" }));
    expect(mutationPlanFor(off, PASSED)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed", reason: expect.stringContaining("off") } });
  });

  it("proves a fix by its changed tests, taking back the changed source alone", () => {
    expect(fixProofPlan("fix", scope)).toMatchObject({ kind: "run", tests: ["engine/src/a.test.ts"], revert: ["engine/src/a.ts"] });
  });

  it("fails a fix that changed no test, and asks nothing of a change that is no fix or touches no source", () => {
    const untested = changeScopeOf(present("engine/src/a.ts"), [], manifest);
    expect(fixProofPlan("fix", untested)).toMatchObject({ kind: "settled", verdict: { kind: "failed" } });
    expect(fixProofPlan("change", untested)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
    expect(fixProofPlan("fix", docs)).toMatchObject({ kind: "settled", verdict: { kind: "not-owed" } });
  });
});

describe("a change that holds files of another toolchain (loom#322)", () => {
  const JAVA = "src/main/java/a/A.java";
  const [SCRIPT, SCRIPT_TEST] = ["scripts/find.ts", "scripts/find.test.ts"];
  const scopeOf = (...paths: readonly string[]) => changeScopeOf(present(...paths), [], mixedManifest());
  const both = scopeOf(JAVA, SCRIPT, SCRIPT_TEST);
  const naming = (...paths: readonly string[]) => expect.stringMatching(new RegExp(`runs only the affectedRunner.*${paths.join(", ")}$`));
  /** What each step says of the whole change once every one of them said `verdict` of the affected runner's own files. */
  const whole = (scope: ChangeScope, verdict: StepVerdict): readonly StepVerdict[] => {
    const record = <Step extends ChangeGateStep>(step: Step): StepRecord<Step> => ({ step, verdict, durationMs: 7 });
    const steps = wholeChangeSteps(scope, [record("lint"), record("typecheck"), record("affected-tests"), record("mutation"), record("fix-proof")]);
    expect(steps.map(({ step, durationMs }) => [step, durationMs])).toEqual(["lint", "typecheck", "affected-tests", "mutation", "fix-proof"].map((step) => [step, 7]));
    return steps.map((step) => step.verdict);
  };
  const affectedStepVerdict = (scope: ChangeScope, verdict: StepVerdict) => whole(scope, verdict)[2];
  const mutationStepVerdict = (scope: ChangeScope, verdict: StepVerdict) => whole(scope, verdict)[3];
  const fixProofStepVerdict = (scope: ChangeScope, verdict: StepVerdict) => whole(scope, verdict)[4];

  it("leaves lint and typecheck as they are: they judge every toolchain's files", () => {
    for (const verdict of [PASSED, FAILED, NOT_OWED, UNDECIDED]) expect(whole(both, verdict).slice(0, 2)).toEqual([verdict, verdict]);
  });

  it("never hands them to the affected runner", () => {
    expect(both).toMatchObject({ affecting: [JAVA], mutable: [JAVA], tests: [], code: [JAVA, SCRIPT] });
    // A directory that only begins with the toolchain's name is the affected runner's.
    expect(scopeOf("scripts-old/find.ts", SCRIPT)).toMatchObject({ affecting: ["scripts-old/find.ts"], mutable: ["scripts-old/find.ts"] });
    expect(changeScopeOf([gone("src/main/java/a/B.java")], ["src/test/java/a/ATest.java", SCRIPT_TEST], mixedManifest()).affecting).toEqual(["src/test/java/a/ATest.java"]);
  });

  it("leaves the affected tests undecided, naming them, unless a test already failed", () => {
    expect(affectedStepVerdict(both, PASSED)).toEqual({ kind: "undecided", reason: naming(SCRIPT, SCRIPT_TEST) });
    expect(affectedStepVerdict(both, NOT_OWED)).toMatchObject({ kind: "undecided" });
    expect(affectedStepVerdict(both, UNDECIDED)).toEqual({ kind: "undecided", reason: expect.stringMatching(/^no answer; .*scripts\/find\.ts/) });
    expect(affectedStepVerdict(both, FAILED)).toBe(FAILED);
    // A deleted script may still break a script test.
    expect(affectedStepVerdict(changeScopeOf([gone(SCRIPT)], [], mixedManifest()), NOT_OWED)).toMatchObject({ kind: "undecided" });
  });

  it("leaves mutation undecided over their source alone, unless it is switched off", () => {
    expect(mutationStepVerdict(both, PASSED)).toEqual({ kind: "undecided", reason: naming(SCRIPT) });
    expect(mutationStepVerdict(scopeOf(JAVA, SCRIPT_TEST), PASSED)).toBe(PASSED);
    const off = changeScopeOf(present(SCRIPT), [], mixedManifest({ taskMutationCheck: "off" }));
    expect(mutationStepVerdict(off, NOT_OWED)).toBe(NOT_OWED);
  });

  it("keeps what the step did answer before what it leaves open, so the receipt still names the test behind a kill", () => {
    const passed = { kind: "passed", detail: "3 killed; by a.test.ts" } as const;
    expect(mutationStepVerdict(both, passed)).toEqual({ kind: "undecided", reason: `3 killed; by a.test.ts; the Change Gate runs only the affectedRunner, and another toolchain owns ${SCRIPT}` });
    expect(mutationStepVerdict(both, NOT_OWED)).toEqual({ kind: "undecided", reason: `the Change Gate runs only the affectedRunner, and another toolchain owns ${SCRIPT}` });
  });

  it("tells the mutation step every declared runner, so it knows whose test it finds", () => {
    expect(mutationPlanFor(both, PASSED)).toMatchObject({
      kind: "run", mutable: [JAVA], runners: { affectedRunner: { executable: "mvn" }, toolchainRunners: [{ directory: "scripts", runner: { executable: "bun" } }] },
    });
  });

  it("lets one of their tests stand as a fix proof nobody ran, never as one that is missing", () => {
    expect(fixProofPlan("fix", both)).toEqual({ kind: "settled", verdict: { kind: "failed", findings: ["no test file the affectedRunner runs changed, so none of its tests proves the fix"] } });
    // Why the affected runner's own tests prove nothing stays in the reason.
    expect(fixProofStepVerdict(both, { kind: "failed", findings: ["proves nothing", "at all"] }))
      .toEqual({ kind: "undecided", reason: `proves nothing; at all; the Change Gate runs only the affectedRunner, and another toolchain owns ${SCRIPT_TEST}` });
    expect(fixProofStepVerdict(both, PASSED)).toBe(PASSED);
    expect(fixProofStepVerdict(both, NOT_OWED)).toBe(NOT_OWED);
    expect(fixProofStepVerdict(scopeOf(JAVA, SCRIPT), FAILED)).toBe(FAILED);
  });

  it("leaves only the affected tests undecided once such files are deleted: none is left to mutate, or to prove a fix", () => {
    const deleted = changeScopeOf([gone(SCRIPT), gone(SCRIPT_TEST)], [], mixedManifest());
    for (const verdict of [PASSED, FAILED, NOT_OWED, UNDECIDED]) {
      expect([mutationStepVerdict(deleted, verdict), fixProofStepVerdict(deleted, verdict)]).toEqual([verdict, verdict]);
    }
    expect(affectedStepVerdict(deleted, PASSED)).toEqual({ kind: "undecided", reason: naming(SCRIPT, SCRIPT_TEST) });
  });

  it("changes no verdict of a change that holds none of them", () => {
    for (const scope of [scopeOf(JAVA, "scripts/README.md"), changeScopeOf(present("src/a.ts", "src/a.test.ts"), [], mutationManifest())]) {
      for (const verdict of [PASSED, FAILED, NOT_OWED, UNDECIDED]) {
        expect(whole(scope, verdict)).toEqual([verdict, verdict, verdict, verdict, verdict]);
      }
    }
  });
});

describe("the verdicts", () => {
  it("lint: violations fail, an engine error alone is undecided, clean files pass", () => {
    const clean = { kind: "clean" } as const;
    const error = { kind: "error", text: "rules did not load" } as const;
    expect(lintVerdict([])).toMatchObject({ kind: "not-owed" });
    expect(lintVerdict([clean, clean])).toMatchObject({ kind: "passed" });
    expect(lintVerdict([clean, error])).toEqual({ kind: "undecided", reason: "rules did not load" });
    expect(lintVerdict([error, { kind: "violations", text: "a.ts: no" }])).toEqual({ kind: "failed", findings: ["a.ts: no", "rules did not load"] });
  });

  it("typecheck: any diagnostic of the project fails, and a project with no answer is undecided", () => {
    const completed = { kind: "completed", diagnostics: [], global: [] } as const;
    const caller = { file: "/r/src/caller.ts", line: 2, column: 5, code: 2554, message: "Expected 1 arguments" };
    const verdictOf = (projects: readonly CheckedProject[]) => typecheckVerdict({ projects, uncompiled: [], ungoverned: [] });
    expect(verdictOf([])).toMatchObject({ kind: "not-owed" });
    expect(verdictOf([{ project: "tsconfig.json", outcome: completed }])).toMatchObject({ kind: "passed" });
    expect(verdictOf([{ project: "tsconfig.json", outcome: { ...completed, diagnostics: [caller] } }]))
      .toEqual({ kind: "failed", findings: ["/r/src/caller.ts:2:5 TS2554: Expected 1 arguments"] });
    expect(verdictOf([{ project: "tsconfig.json", outcome: { ...completed, global: [{ code: 18003, message: "No inputs" }] } }]))
      .toEqual({ kind: "failed", findings: ["tsconfig.json: TS18003: No inputs"] });
    for (const outcome of [{ kind: "busy" }, { kind: "timed-out", afterMs: 5 }, { kind: "failed", reason: "crashed" },
      { ...completed, diagnostics: [{ ...caller, code: 6305 }, caller] }] as const) {
      expect(verdictOf([{ project: "a", outcome: completed }, { project: "b", outcome }]))
        .toMatchObject({ kind: "undecided", reason: expect.stringMatching(/^b: /) });
    }
  });

  it("typecheck: a governed file no project compiles is undecided, and an ungoverned one is named", () => {
    const project: CheckedProject = { project: "tsconfig.json", outcome: { kind: "completed", diagnostics: [], global: [] } };
    expect(typecheckVerdict({ projects: [project], uncompiled: ["src/left-out.ts"], ungoverned: [] }))
      .toEqual({ kind: "undecided", reason: "no tsconfig.json compiles src/left-out.ts" });
    expect(typecheckVerdict({ projects: [], uncompiled: ["src/left-out.ts"], ungoverned: [] })).toMatchObject({ kind: "undecided" });
    expect(typecheckVerdict({ projects: [project], uncompiled: [], ungoverned: ["tools/x.ts"] }))
      .toMatchObject({ kind: "passed", detail: expect.stringContaining("tools/x.ts") });
  });

  it.each<[string, MatrixTestRun, StepVerdict["kind"], StepVerdict["kind"]]>([
    ["every test passes", reported(pass), "passed", "failed"],
    ["one test fails", reported(pass, fail), "failed", "passed"],
    ["no test runs", reported(), "not-owed", "undecided"],
    ["a test file does not load", reported(unloaded), "failed", "undecided"],
    ["the runner fails though every reported test passes", { ...reported(pass), exitCode: 1 }, "undecided", "undecided"],
    ["a signal ends the runner after a passing report", { ...reported(pass), exitCode: null, signal: "SIGKILL" }, "undecided", "undecided"],
    ["the runner fails and reports no test", { ...reported(), exitCode: 1 }, "undecided", "undecided"],
    ["the run hangs", TIMED_OUT, "undecided", "undecided"],
    ["the run takes the machine's memory", { kind: "out-of-memory", heldBytes: 23 * 1024 ** 3 }, "undecided", "undecided"],
    ["the runner does not start", NO_START, "undecided", "undecided"],
  ])("judges a run where %s", (_when, run, affected, fixProof) => {
    expect(affectedTestsVerdict(run).kind).toBe(affected);
    expect(fixProofVerdict(run).kind).toBe(fixProof);
  });

  it("says of a fix proof that asserted nothing which way it did not", () => {
    expect(fixProofVerdict(reported(unloaded))).toEqual({ kind: "undecided", reason: "without the fix the changed tests only failed to load, so nothing was asserted" });
    expect(fixProofVerdict(reported())).toEqual({ kind: "undecided", reason: "without the fix the changed tests ran nothing, so nothing was asserted" });
  });

  it("names the failed exit that no reported test explains in both steps, and in the affected tests' also when no test ran", () => {
    const named = { kind: "undecided", reason: expect.stringContaining("the runner exited with code 7 and signal null") };
    const crashed = { ...reported(pass), exitCode: 7 };
    expect([affectedTestsVerdict(crashed), fixProofVerdict(crashed), affectedTestsVerdict({ ...reported(), exitCode: 7 })]).toEqual([named, named, named]);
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
    expect(mutationVerdict(talliedResult({ invalid: 2, candidates: 2 }))).toEqual({ kind: "undecided",
      reason: `all 2 mutant(s) only ${NO_EVIDENCE_TEXT}; check that your tests import the changed file and run` });
    // loom#469: how the runner exited for the mutants that crashed it, and the advice for that alone.
    expect(mutationVerdict(talliedResult({ invalid: 2, crashes: [{ exit: "the runner exited with code 7 and signal null", mutants: 2 }], candidates: 2 }))).toEqual({ kind: "undecided",
      reason: `all 2 mutant(s) only ${NO_EVIDENCE_TEXT}; in 2 of them the runner exited with code 7 and signal null; ` +
        "find why the runner exits as failed though no test fails: it crashed, lost a test, or failed a check of its own" });
    expect(mutationVerdict(taskMutationUnavailable("no worktree"))).toEqual({ kind: "undecided", reason: "no worktree" });
  });

  it("mutation: a pass and an open step end with what the test files run alone said, and no answer changes for it", () => {
    const evidence = { kills: [{ by: "a.test.ts", mutant: { path: "a.ts", line: 2, column: 3 } }], notAsked: ["b.test.ts (fails alone)"] };
    const said = "; killed by one test file run alone: a.test.ts (a.ts:2:3); what the tests that import a mutated file could not say alone: b.test.ts (fails alone)";
    expect(mutationVerdict(talliedResult({ killed: 3, candidates: 9 }), evidence)).toEqual({ kind: "passed", detail: `3 mutant(s) killed, of 9 site(s) on changed lines${said}` });
    expect(mutationVerdict(taskMutationUnavailable("no worktree"), evidence)).toEqual({ kind: "undecided", reason: `no worktree${said}` });
    expect(mutationVerdict(talliedResult({ invalid: 2, candidates: 2 }), evidence)).toMatchObject({ kind: "undecided", reason: expect.stringContaining(said) });
    expect(mutationVerdict(talliedResult({ candidates: 0 }), evidence)).toEqual(mutationVerdict(talliedResult({ candidates: 0 })));
  });
});

describe("the outcome and the receipt", () => {
  const verdict = fc.constantFrom(PASSED, FAILED, NOT_OWED, UNDECIDED);
  const record = <Step extends ChangeGateStep>(step: Step, value: StepVerdict, durationMs = 1): StepRecord<Step> => ({ step, verdict: value, durationMs });
  const steps = fc.tuple(verdict, verdict, verdict, verdict, verdict).map(([lint, typecheck, affected, mutation, fixProof]): ChangeGateSteps => [
    record("lint", lint), record("typecheck", typecheck), record("affected-tests", affected), record("mutation", mutation), record("fix-proof", fixProof),
  ]);

  it("passes exactly when no step failed and none was undecided", () => {
    fc.assert(fc.property(steps, (records) => {
      const kinds = new Set(records.map((step) => step.verdict.kind));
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
      [record("lint", FAILED, 1500), record("typecheck", UNDECIDED, 0), record("affected-tests", PASSED), record("mutation", NOT_OWED), record("fix-proof", NOT_OWED)],
    );
    expect(receipt.outcome).toBe("failed");
    expect(renderChangeGate(receipt)).toBe([
      "Change Gate: failed (against 0123456789ab)",
      "- lint (1.5 s) FAILED: 1 finding(s)",
      "    broken",
      "- typecheck (0.0 s) UNDECIDED: no answer",
      "- affected-tests (0.0 s) passed: fine",
      "- mutation (0.0 s) not owed: nothing to judge",
      "- fix-proof (0.0 s) not owed: nothing to judge",
    ].join("\n"));
  });
});

describe("titleDeclaresFix", () => {
  it.each(["fix: a", "fix(248)!: a", "Fix the gate", "fixes a crash", "Fixed: a", " fix", "fix-proof runs again"])("reads %j as a fix", (title) => {
    expect(titleDeclaresFix(title)).toBe(true);
  });
  it.each(["feat: fix it later", "fixture: rename", "fixing the gate", "prefix: a", "fix_up", "fixé", ""])("does not read %j as one", (title) => {
    expect(titleDeclaresFix(title)).toBe(false);
  });
});
