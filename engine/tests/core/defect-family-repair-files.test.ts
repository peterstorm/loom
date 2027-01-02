/**
 * Runner-over-files critical-repair checks (loom#621): critical remediation
 * executes operator-frozen `acceptanceRunner` / `affectedRunner` (and secondary
 * toolchain runners under ADR-0207) over explicit test file paths without
 * enrolling permanent `scope: "wave"` entries in `.loom/verification-manifest.json`.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/digest";
import { canonicalJson } from "../../src/core/review-packet";
import {
  authorizeRemediationChecks,
  createCandidateRepositoryWitness,
  createRemediationCheckScope,
  evaluateInstallableDefectFamilyAccounting,
  parseRegisteredRemediationCheckObservation,
  prepareDefectFamilyAccounting,
  prepareDefectFamilyVerification,
} from "../../src/core/defect-family-accounting";
import { VERIFICATION_MANIFEST_KIND, freezeVerificationManifest, parseFrozenVerificationManifest } from "../../src/core/verification-manifest";
import { value } from "../fixtures/parse-result";
import { standaloneFixture } from "../fixtures/standalone-remediation-authority";
import { mixedManifest, runnerWriting } from "../fixtures/second-toolchain";
import { mutationManifest } from "../fixtures/task-mutation";
import { ACCEPTANCE_RUNNER, AFFECTED_RUNNER } from "../fixtures/stop-check-runners";

const digest = (ch: string): string => ch.repeat(64);

const HISTORICAL_RED = Object.freeze({
  kind: "historical-red" as const,
  provenance: "DECLARED" as const,
  statement: "The regression assertion fails against the reviewed vulnerable behavior.",
  reference: null,
});

const TWO_CRITICALS_TRANSCRIPT = [
  "### Machine Summary",
  "CRITICAL_COUNT: 2",
  "ADVISORY_COUNT: 0",
  "",
  "```findings",
  JSON.stringify([
    { severity: "critical", file: "src/main.ts", line: 1, claim: "first critical blocker" },
    { severity: "critical", file: "src/family.ts", line: 2, claim: "second critical blocker" },
  ]),
  "```",
].join("\n");

function source(withTwoCriticals = false) {
  return standaloneFixture(
    ["src/main.ts", "src/family.ts"],
    true,
    withTwoCriticals ? { firstTranscript: TWO_CRITICALS_TRANSCRIPT } : {},
  ).input.standaloneResult;
}

function filesDeclarationRaw(
  inventory: ReturnType<typeof source>,
  checks: readonly unknown[],
): Record<string, unknown> {
  const findingId = inventory.survivingCriticals[0]?.id;
  if (findingId === undefined) throw new Error("expected surviving critical");
  return {
    kind: "declared-defect-family-accounting",
    provenance: "DECLARED",
    dispositions: [{ findingId, status: "repaired", repairGroupId: "group.runner-files" }],
    groups: [{
      kind: "declared-repair-group",
      provenance: "DECLARED",
      repairGroupId: "group.runner-files",
      findingIds: [findingId],
      rootCause: { provenance: "DECLARED", statement: "Invalid state crossed boundary." },
      invariant: { provenance: "DECLARED", statement: "Only validated values cross boundary." },
      siblings: { kind: "none-declared", provenance: "DECLARED", reason: "No sibling paths." },
      checks,
    }],
  };
}

function selectedCommands(
  inv: ReturnType<typeof source>,
  checks: readonly unknown[],
  manifest: Parameters<typeof prepareDefectFamilyVerification>[1],
) {
  const accounting = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, checks)));
  const plan = value(prepareDefectFamilyVerification(accounting, manifest));
  if (plan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
  return plan.commands;
}

describe("runner-over-files critical-repair checks (loom#621)", () => {
  it("authorizes acceptanceRunner over explicit test files when acceptanceRunner shares affectedRunner.cwd", () => {
    const inv = source();
    const manifest = mutationManifest({
      affectedRunner: AFFECTED_RUNNER,
      acceptanceRunner: ACCEPTANCE_RUNNER,
      testFileSuffixes: [".test.ts"],
    });
    const accounting = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/b.test.ts", "tests/a.test.ts"], historicalRed: HISTORICAL_RED },
    ])));
    expect(accounting.selectedCheckIds).toEqual([]);
    expect(accounting.selectedCheckFiles).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);

    const plan = value(prepareDefectFamilyVerification(accounting, manifest));
    if (plan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(plan.commands).toHaveLength(1);
    const [cmd] = plan.commands;
    expect(cmd.checkId).toBe("project:repair-runner");
    expect(cmd.executable).toBe(ACCEPTANCE_RUNNER.executable);
    expect(cmd.args).toEqual(["run", "--reporter=junit", "--outputFile=.loom/completion-reports/acceptance.junit.xml", "tests/a.test.ts", "tests/b.test.ts"]);
    expect(cmd.reportPolicy).toEqual({ kind: "required-file", path: ACCEPTANCE_RUNNER.report.path });
  });

  it("falls back to affectedRunner when acceptanceRunner is absent or has a different cwd", () => {
    const inv = source();
    const accounting = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED },
    ])));

    const withoutAcceptance = mutationManifest({ affectedRunner: AFFECTED_RUNNER, testFileSuffixes: [".test.ts"] });
    const planA = value(prepareDefectFamilyVerification(accounting, withoutAcceptance));
    if (planA.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(planA.commands[0]?.args[0]).toBe("related");
    expect(planA.commands[0]?.reportPolicy.path).toBe(AFFECTED_RUNNER.report.path);

    const mismatchedCwd = mutationManifest({
      affectedRunner: AFFECTED_RUNNER,
      acceptanceRunner: { ...ACCEPTANCE_RUNNER, cwd: "engine" },
      testFileSuffixes: [".test.ts"],
    });
    const planB = value(prepareDefectFamilyVerification(accounting, mismatchedCwd));
    if (planB.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(planB.commands[0]?.args[0]).toBe("related");
    expect(planB.commands[0]?.reportPolicy.path).toBe(AFFECTED_RUNNER.report.path);
  });

  it("routes secondary-toolchain test files to their own frozen toolchain runner (ADR-0207)", () => {
    const inv = source();
    const manifest = mixedManifest();
    const plan = selectedCommands(inv, [{ files: ["src/test/java/AlertTest.java", "scripts/tool.test.ts"], historicalRed: HISTORICAL_RED }], manifest);
    expect(plan).toHaveLength(2);
    expect(plan.find(({ checkId }) => checkId === "project:repair-runner")).toMatchObject({ executable: "mvn", args: ["test", "src/test/java/AlertTest.java"] });
    expect(plan.find(({ checkId }) => checkId.startsWith("project:repair-runner-"))).toMatchObject({ executable: "bun", args: ["test", "scripts/tool.test.ts"] });
  });

  it("unions files checks across multiple repair groups into one runner command without report-path collision", () => {
    const inv = source(true);
    const [first, second] = inv.survivingCriticals;
    if (first === undefined || second === undefined) throw new Error("expected 2 criticals");
    const raw = {
      kind: "declared-defect-family-accounting",
      provenance: "DECLARED",
      dispositions: [
        { findingId: first.id, status: "repaired", repairGroupId: "group.one" },
        { findingId: second.id, status: "repaired", repairGroupId: "group.two" },
      ],
      groups: [
        {
          kind: "declared-repair-group",
          provenance: "DECLARED",
          repairGroupId: "group.one",
          findingIds: [first.id],
          rootCause: { provenance: "DECLARED", statement: "Root cause 1." },
          invariant: { provenance: "DECLARED", statement: "Invariant 1." },
          siblings: { kind: "none-declared", provenance: "DECLARED", reason: "None." },
          checks: [{ files: ["tests/one.test.ts", "tests/shared.test.ts"], historicalRed: HISTORICAL_RED }],
        },
        {
          kind: "declared-repair-group",
          provenance: "DECLARED",
          repairGroupId: "group.two",
          findingIds: [second.id],
          rootCause: { provenance: "DECLARED", statement: "Root cause 2." },
          invariant: { provenance: "DECLARED", statement: "Invariant 2." },
          siblings: { kind: "none-declared", provenance: "DECLARED", reason: "None." },
          checks: [{ files: ["tests/two.test.ts", "tests/shared.test.ts"], historicalRed: HISTORICAL_RED }],
        },
      ],
    };
    const manifest = mutationManifest({
      affectedRunner: AFFECTED_RUNNER,
      acceptanceRunner: ACCEPTANCE_RUNNER,
      testFileSuffixes: [".test.ts"],
    });
    const accounting = value(prepareDefectFamilyAccounting(inv, raw));
    expect(accounting.selectedCheckFiles).toEqual(["tests/one.test.ts", "tests/shared.test.ts", "tests/two.test.ts"]);
    const plan = value(prepareDefectFamilyVerification(accounting, manifest));
    if (plan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0]?.args.slice(-3)).toEqual(["tests/one.test.ts", "tests/shared.test.ts", "tests/two.test.ts"]);
  });

  it("keeps secondary-toolchain files on their toolchain runner when acceptanceRunner shares primary cwd", () => {
    const inv = source();
    const manifest = mixedManifest({ acceptanceRunner: runnerWriting("mvn", "acceptance.xml", ".") });
    const plan = selectedCommands(inv, [{ files: ["src/test/java/AlertTest.java", "scripts/tool.test.ts"], historicalRed: HISTORICAL_RED }], manifest);
    expect(plan).toHaveLength(2);
    expect(plan.find(({ checkId }) => checkId === "project:repair-runner")).toMatchObject({
      executable: "mvn",
      args: ["test", "src/test/java/AlertTest.java"],
      reportPolicy: { kind: "required-file", path: ".loom/completion-reports/acceptance.xml" },
    });
    expect(plan.find(({ checkId }) => checkId.startsWith("project:repair-runner-"))).toMatchObject({
      executable: "bun",
      args: ["test", "scripts/tool.test.ts"],
      reportPolicy: { kind: "required-file", path: ".loom/completion-reports/bun.xml" },
    });
  });

  it("rewrites repair test paths relative to a subdirectory runner cwd and refuses files outside that cwd", () => {
    const inv = source();
    const manifest = mutationManifest({
      affectedRunner: { ...AFFECTED_RUNNER, cwd: "engine" },
      acceptanceRunner: { ...ACCEPTANCE_RUNNER, cwd: "engine" },
      testFileSuffixes: [".test.ts"],
    });
    const insideAcc = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["engine/tests/a.test.ts"], historicalRed: HISTORICAL_RED },
    ])));
    expect(insideAcc.selectedCheckFiles).toEqual(["engine/tests/a.test.ts"]);
    const insidePlan = value(prepareDefectFamilyVerification(insideAcc, manifest));
    if (insidePlan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(insidePlan.commands[0]?.cwd).toBe("engine");
    expect(insidePlan.commands[0]?.args.slice(-1)).toEqual(["tests/a.test.ts"]);

    const outsideAcc = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/outside.test.ts"], historicalRed: HISTORICAL_RED },
    ])));
    const outsideRes = prepareDefectFamilyVerification(outsideAcc, manifest);
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) {
      expect(outsideRes.error.failures[0]?.code).toBe("invalid-verification-authority");
      expect(outsideRes.error.failures[0]?.message).toContain("acceptanceRunner.cwd engine does not contain tests/outside.test.ts");
    }
  });

  it("authorizes both an enrolled manifest checkId and a files check in one declaration", () => {
    const inv = source();
    const manifest = value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2,
      kind: VERIFICATION_MANIFEST_KIND,
      checks: [{
        id: "project:verify",
        scope: "wave",
        executable: "bun",
        args: ["test"],
        cwd: ".",
        timeoutMs: 60_000,
        report: { kind: "required-file", path: ".loom/completion-reports/verify.xml" },
      }],
      acceptanceRunner: ACCEPTANCE_RUNNER,
      affectedRunner: AFFECTED_RUNNER,
      testFileSuffixes: [".test.ts"],
    }))));
    const accounting = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED },
      { checkId: "project:verify", historicalRed: HISTORICAL_RED },
    ])));
    expect(accounting.selectedCheckIds).toEqual(["project:verify"]);
    expect(accounting.selectedCheckFiles).toEqual(["tests/a.test.ts"]);
    if (accounting.declaration.kind !== "declared-defect-family-accounting") throw new Error("expected accounting");
    // Canonical order places manifest checkId entries before files entries.
    expect(accounting.declaration.groups[0].checks[0].checkId).toBe("project:verify");
    expect(accounting.declaration.groups[0].checks[1].files).toEqual(["tests/a.test.ts"]);
    const plan = value(prepareDefectFamilyVerification(accounting, manifest));
    if (plan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    expect(plan.commands.map(({ checkId }) => checkId)).toEqual(["project:repair-runner", "project:verify"]);
  });

  it("refuses malformed files checks, protected paths, non-test files (even without manifest.testFiles), missing affectedRunner, and checkId collisions", () => {
    const inv = source();
    expect(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [])).ok).toBe(false);
    expect(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: [], historicalRed: HISTORICAL_RED }])).ok).toBe(false);
    expect(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: ["tests/a.test.ts", "tests/a.test.ts"], historicalRed: HISTORICAL_RED }])).ok).toBe(false);
    expect(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ checkId: "project:verify", files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED }])).ok).toBe(false);
    expect(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED },
      { files: ["tests/b.test.ts"], historicalRed: HISTORICAL_RED },
    ])).ok).toBe(false);
    // Protected verification and engine-evidence paths are refused at declaration boundary (even alongside valid test files)
    const protectedReport = prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts", ".loom/completion-reports/fake.test.ts"], historicalRed: HISTORICAL_RED },
    ]));
    expect(protectedReport.ok).toBe(false);
    if (!protectedReport.ok) expect(protectedReport.error.failures[0]?.message).toContain("protected authority or evidence");
    const protectedManifest = prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts", ".loom/verification-manifest.json"], historicalRed: HISTORICAL_RED },
    ]));
    expect(protectedManifest.ok).toBe(false);
    if (!protectedManifest.ok) expect(protectedManifest.error.failures[0]?.message).toContain("protected authority or evidence");

    const manifest = mutationManifest({ affectedRunner: AFFECTED_RUNNER, testFileSuffixes: [".test.ts"] });
    const nonTestAcc = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: ["src/main.ts"], historicalRed: HISTORICAL_RED }])));
    const nonTestRes = prepareDefectFamilyVerification(nonTestAcc, manifest);
    expect(nonTestRes.ok).toBe(false);
    if (!nonTestRes.ok) expect(nonTestRes.error.failures[0]?.message).toContain("must be test files");

    // A persisted pre-I6 operator-file manifest without testFiles falls back to ENGINE_DEFAULT_TEST_FILES and still rejects non-test files.
    if (manifest.source.kind !== "operator-file" || manifest.affectedRunner === undefined) throw new Error("expected operator-file manifest with affectedRunner");
    const { affectedRunner } = manifest;
    const rawWithoutTestFiles: Record<string, unknown> = {
      schemaVersion: manifest.schemaVersion,
      kind: manifest.kind,
      source: manifest.source,
      projectChecks: [],
      affectedRunner,
      manifestDigest: sha256Hex(canonicalJson({
        source: { kind: manifest.source.kind, path: manifest.source.path, digest: manifest.source.digest },
        projectChecks: [],
        affectedRunner: {
          executable: affectedRunner.executable,
          args: [...affectedRunner.args],
          cwd: affectedRunner.cwd,
          timeoutMs: affectedRunner.timeoutMs,
          report: { kind: affectedRunner.report.kind, path: affectedRunner.report.path },
        },
      })),
    };
    const withoutTestFiles = value(parseFrozenVerificationManifest(rawWithoutTestFiles));
    expect(withoutTestFiles.testFiles).toBeUndefined();
    const withoutTestFilesRes = prepareDefectFamilyVerification(nonTestAcc, withoutTestFiles);
    expect(withoutTestFilesRes.ok).toBe(false);
    if (!withoutTestFilesRes.ok) expect(withoutTestFilesRes.error.failures[0]?.message).toContain("must be test files");

    const noRunnerManifest = value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2,
      kind: VERIFICATION_MANIFEST_KIND,
      checks: [],
    }))));
    const testAcc = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED }])));
    const noRunnerRes = prepareDefectFamilyVerification(testAcc, noRunnerManifest);
    expect(noRunnerRes.ok).toBe(false);
    if (!noRunnerRes.ok) expect(noRunnerRes.error.failures[0]?.message).toContain("requires an affectedRunner");

    const collidingManifest = value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
      schemaVersion: 2,
      kind: VERIFICATION_MANIFEST_KIND,
      checks: [{
        id: "project:repair-runner",
        scope: "wave",
        executable: "bun",
        args: ["test"],
        cwd: ".",
        timeoutMs: 60_000,
        report: { kind: "required-file", path: ".loom/completion-reports/manual.xml" },
      }],
      affectedRunner: runnerWriting("bun", "affected.xml"),
    }))));
    const collidingAcc = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { checkId: "project:repair-runner", historicalRed: HISTORICAL_RED },
      { files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED },
    ])));
    const collidingRes = prepareDefectFamilyVerification(collidingAcc, collidingManifest);
    expect(collidingRes.ok).toBe(false);
    if (!collidingRes.ok) expect(collidingRes.error.failures.map(({ code }) => code)).toContain("duplicate-repair-check");
  });

  it("authorizes check and mints repair-checked assessment when observation matches acceptanceRunner report", () => {
    const inv = source();
    const manifest = mutationManifest({
      affectedRunner: AFFECTED_RUNNER,
      acceptanceRunner: ACCEPTANCE_RUNNER,
      testFileSuffixes: [".test.ts"],
    });
    const accounting = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [
      { files: ["tests/a.test.ts"], historicalRed: HISTORICAL_RED },
    ])));
    const plan = value(prepareDefectFamilyVerification(accounting, manifest));
    if (plan.kind !== "selected-operator-checks") throw new Error("expected selected-operator-checks");
    const gitFields = { baseTreeDigest: digest("2"), indexDigest: digest("3"), worktreeDigest: digest("4") };
    const gitDigest = sha256Hex(JSON.stringify(gitFields));
    const witness = value(createCandidateRepositoryWitness({
      kind: "candidate-repository-witness",
      repositoryRoot: "/tmp/repo",
      workspaceDigest: digest("1"),
      pathCount: 2,
      observedPaths: ["src/family.ts", "tests/a.test.ts"],
      gitWitness: { ...gitFields, digest: gitDigest },
      generatedReportExclusions: [ACCEPTANCE_RUNNER.report.path],
    }));
    const scope = value(createRemediationCheckScope(plan.source, witness, {
      kind: "standalone-remediation",
      remediationRunId: "run.remediation-files",
      sourceRunId: plan.source.sourceRunId,
      registrationDigest: digest("a"),
      candidateWitnessDigest: witness.digest,
    }));
    const [authorized] = value(authorizeRemediationChecks(plan, scope));
    const obs = value(parseRegisteredRemediationCheckObservation(authorized, witness, witness, {
      kind: "remediation-check-observed",
      checkId: authorized.command.checkId,
      registrationDigest: scope.registrationDigest,
      authorityDigest: authorized.authorityDigest,
      candidateWitnessDigest: witness.digest,
      process: { exitCode: 0, timedOut: false, signal: null },
      report: {
        path: ACCEPTANCE_RUNNER.report.path,
        digest: digest("b"),
        byteLength: 128,
        mode: 0o100644,
        summary: { total: 3, failed: 0, source: "junit-xml" },
      },
      beforeCandidateDigest: witness.digest,
      afterCandidateDigest: witness.digest,
    }));
    const assessment = value(evaluateInstallableDefectFamilyAccounting(plan, witness, {
      auditedInstalledPaths: ["src/family.ts", "tests/a.test.ts"],
      dirtyOrStagedPaths: ["src/family.ts", "tests/a.test.ts"],
    }, [obs]));
    expect(assessment.status).toBe("repair-checked");
  });

  it("property: permutation of files inside a files check produces identical canonical declaration and plan", () => {
    const inv = source();
    const manifest = mutationManifest({
      affectedRunner: AFFECTED_RUNNER,
      acceptanceRunner: ACCEPTANCE_RUNNER,
      testFileSuffixes: [".test.ts"],
    });
    const testPath = fc.stringMatching(/^[a-z]{1,8}$/).map((name) => `tests/${name}.test.ts`);
    fc.assert(fc.property(fc.uniqueArray(testPath, { minLength: 1, maxLength: 6 }), (paths) => {
      const forward = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: paths, historicalRed: HISTORICAL_RED }])));
      const reversed = value(prepareDefectFamilyAccounting(inv, filesDeclarationRaw(inv, [{ files: [...paths].reverse(), historicalRed: HISTORICAL_RED }])));
      expect(forward.declaration).toEqual(reversed.declaration);
      expect(forward.selectedCheckFiles).toEqual(reversed.selectedCheckFiles);
      const planF = value(prepareDefectFamilyVerification(forward, manifest));
      const planR = value(prepareDefectFamilyVerification(reversed, manifest));
      expect(planF).toEqual(planR);
    }));
  });
});
