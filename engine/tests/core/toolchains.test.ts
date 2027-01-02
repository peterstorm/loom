/** Several toolchains in one manifest (loom#322, ADR-0207): the declaration, its frozen form, and who owns a file. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { nonEmpty } from "../../src/core/orchestration-contract";
import { frozenNonTestFiles, renderTaskScopeProblem } from "../../src/core/task-scope-rules";
import { engineRunnable } from "../../src/core/test-evidence-authority";
import { isTestFile, testFileClassOf, testFileRuleOf } from "../../src/core/test-file-classification";
import { describeOwner, fileRunnerOf, mutationAskers, ownedBy, ownerOf, runnableRunners, runnerOf, testsRunAlone, toolchainRuns } from "../../src/core/toolchains";
import { defaultVerificationManifest, parseFrozenVerificationManifest } from "../../src/core/verification-manifest";
import { canonicalizeManifestSource, frozenReportPaths, manifestExecutables, manifestReportPaths } from "../../src/core/verification-manifest-install";
import { present } from "../fixtures/parse-result";
import { BUN, freezeSource, MAVEN, mixedManifest, mixedSource, runnerWriting, SCRIPTS } from "../fixtures/second-toolchain";

const JAVA_TEST = "src/test/java/a/AlertTest.java";
const SCRIPT_TEST = "scripts/loom-maven-tests.test.ts";

const refusal = (overrides: Readonly<Record<string, unknown>>): readonly string[] => {
  const frozen = freezeSource(mixedSource(overrides));
  return frozen.ok ? [] : frozen.error.errors;
};

const testFilesOf = (manifest = mixedManifest()) => manifest.testFiles;

const runnersOf = (manifest = mixedManifest()) => present("the manifest's runners", runnableRunners(manifest) ?? undefined);

/** The manifest as a State File holds it. */
const storedForm = (manifest = mixedManifest()): Record<string, unknown> => JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;

describe("the toolchains key", () => {
  it("freezes each toolchain, and reads its own frozen form back", () => {
    const manifest = mixedManifest();
    expect(manifest.toolchainRunners).toEqual([{ directory: "scripts", runner: BUN }]);
    expect(testFilesOf(manifest).toolchains).toEqual([{ directory: "scripts", suffixes: [".test.ts"] }]);
    expect(parseFrozenVerificationManifest(storedForm(manifest))).toEqual({ ok: true, value: manifest });
  });

  it("holds two toolchains whose directories only begin alike, each with its own runner", () => {
    const oldRunner = runnerWriting("bun", "old.xml");
    const manifest = mixedManifest({ toolchains: [SCRIPTS, { directory: "scripts-old", testFileSuffixes: [".spec.ts"], affectedRunner: oldRunner }] });
    expect(parseFrozenVerificationManifest(storedForm(manifest))).toEqual({ ok: true, value: manifest });
    expect(toolchainRuns(runnersOf(manifest), [SCRIPT_TEST, "scripts-old/a.spec.ts", JAVA_TEST])).toEqual([
      { owner: "scripts", runner: BUN, files: [SCRIPT_TEST] },
      { owner: "scripts-old", runner: oldRunner, files: ["scripts-old/a.spec.ts"] },
      { owner: null, runner: MAVEN, files: [JAVA_TEST] },
    ]);
  });

  it("freezes the Java test source root for a toolchain that alone names Java tests", () => {
    const backend = { directory: "backend", testFileSuffixes: ["Test.java"], affectedRunner: MAVEN };
    const manifest = mixedManifest({ testFileSuffixes: undefined, affectedRunner: BUN, toolchains: [backend] });
    expect(testFilesOf(manifest)).toMatchObject({ source: "engine-default", supportRoots: [{ kind: "java-test-source" }] });
    expect(testFileClassOf("backend/src/test/java/a/Fixture.java", testFilesOf(manifest))).toBe("test-support");
    expect(parseFrozenVerificationManifest(storedForm(manifest))).toEqual({ ok: true, value: manifest });
  });

  it("adds nothing to a manifest that declares none", () => {
    const manifest = mixedManifest({ toolchains: undefined });
    expect("toolchainRunners" in manifest).toBe(false);
    expect("toolchains" in testFilesOf(manifest)).toBe(false);
    expect(manifest.affectedRunner).toEqual(MAVEN);
    expect("affectedRunner" in mixedManifest({ toolchains: undefined, affectedRunner: undefined })).toBe(false);
  });

  it("lets the engine run a manifest's runners, and none of a manifest that names no runner", () => {
    const manifest = mixedManifest();
    expect(engineRunnable(manifest)).toEqual({ ok: true, value: { manifest, runners: runnableRunners(manifest) } });
    expect(engineRunnable(mixedManifest({ toolchains: undefined, affectedRunner: undefined })))
      .toEqual({ ok: false, error: "the frozen Verification Manifest declares no affectedRunner" });
  });

  it("covers the directory, the suffixes and the runner with the digest", () => {
    const digests = [
      mixedManifest(),
      mixedManifest({ toolchains: [{ ...SCRIPTS, directory: "tools" }] }),
      mixedManifest({ toolchains: [{ ...SCRIPTS, testFileSuffixes: [".spec.ts"] }] }),
      mixedManifest({ toolchains: [{ ...SCRIPTS, affectedRunner: runnerWriting("bun", "other.xml") }] }),
    ].map(({ manifestDigest }) => manifestDigest);
    expect(new Set(digests).size).toBe(4);
  });

  it.each([
    ["runner", { directory: "scripts", suffixes: [".test.ts"], runner: runnerWriting("bun", "other.xml") }],
    ["suffixes", { directory: "scripts", suffixes: [".spec.ts"], runner: BUN }],
    ["directory", { directory: "tools", suffixes: [".test.ts"], runner: BUN }],
  ])("refuses a stored toolchain whose %s was changed after the freeze", (_field, { directory, suffixes, runner }) => {
    const testFiles = { ...testFilesOf(), toolchains: [{ directory, suffixes }] };
    // The source digest covers the operator's bytes, not this: only the manifest digest can tell.
    expect(parseFrozenVerificationManifest({ ...storedForm(), testFiles, toolchainRunners: [{ directory, runner }] }))
      .toMatchObject({ ok: false, error: { errors: [expect.stringContaining("manifestDigest does not match")] } });
  });

  it.each([
    ["an empty list", { toolchains: [] }, "verificationManifest.toolchains must be a non-empty array"],
    ["a value that is no list", { toolchains: "scripts" }, "verificationManifest.toolchains must be a non-empty array"],
    ["an unknown field", { toolchains: [{ ...SCRIPTS, glob: "**" }] }, "glob"],
    ["a directory that is not canonical", { toolchains: [{ ...SCRIPTS, directory: "scripts/" }] }, "toolchains[0].directory must be a repository-relative directory"],
    ["no suffixes", { toolchains: [{ ...SCRIPTS, testFileSuffixes: [] }] }, "toolchains[0].testFileSuffixes must be a non-empty array"],
    ["a runner without {files}", { toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, args: ["test"] } }] }, "toolchains[0].affectedRunner.args must contain exactly one"],
    ["a runner that cannot reach its directory", { toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, cwd: "web" } }] }, "toolchains[0].affectedRunner.cwd web does not hold scripts"],
    ["a runner whose cwd only begins like its directory", { toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, cwd: "script" } }] }, "toolchains[0].affectedRunner.cwd script does not hold scripts"],
    ["one directory twice", { toolchains: [SCRIPTS, { ...SCRIPTS, affectedRunner: runnerWriting("bun", "b.xml") }] }, "scripts and scripts overlap"],
    ["a directory inside a later one", { toolchains: [{ ...SCRIPTS, directory: "scripts/web", affectedRunner: runnerWriting("bun", "b.xml") }, SCRIPTS] }, "scripts/web and scripts overlap"],
    ["a directory inside an earlier one", { toolchains: [SCRIPTS, { ...SCRIPTS, directory: "scripts/web", affectedRunner: runnerWriting("bun", "b.xml") }] }, "scripts and scripts/web overlap"],
    ["no affectedRunner for the other files", { affectedRunner: undefined }, "verificationManifest.toolchains needs an affectedRunner"],
    ["the primary runner's report path", { toolchains: [{ ...SCRIPTS, affectedRunner: { ...BUN, report: MAVEN.report } }] }, "maven.xml is also another runner's report path"],
    ["the acceptance runner's report path", { acceptanceRunner: runnerWriting("mvn", "bun.xml") }, "bun.xml is also another runner's report path"],
    ["a report path two toolchains share", { toolchains: [SCRIPTS, { ...SCRIPTS, directory: "web" }] }, "bun.xml is also another runner's report path"],
    ["schema 1", { schemaVersion: 1, affectedRunner: undefined, testFileSuffixes: undefined }, "toolchains"],
  ])("refuses %s", (_name, overrides, message) => {
    expect(refusal(overrides).join("\n")).toContain(message);
  });

  it("refuses a Wave check that writes a toolchain's report", () => {
    const check = { id: "project:scripts", scope: "wave", executable: "bun", args: ["test"], cwd: ".", timeoutMs: 1000, report: BUN.report };
    expect(refusal({ checks: [check] }).join("\n")).toContain("bun.xml is also a Wave check's report path");
  });

  it("refuses a frozen form whose runners and suffixes name different directories", () => {
    const stored = storedForm();
    const elsewhere = { ...stored, toolchainRunners: [{ directory: "web", runner: BUN }] };
    const { toolchainRunners: _runners, ...without } = stored;
    for (const raw of [elsewhere, without]) {
      expect(parseFrozenVerificationManifest(raw)).toMatchObject({
        ok: false, error: { errors: expect.arrayContaining([expect.stringContaining("must name the same directories")]) },
      });
    }
  });

  const frozenRunner = (entry: unknown) => () => ({ toolchainRunners: [entry] });
  const frozenSuffixes = (entry: unknown) => () => ({ testFiles: { ...testFilesOf(), toolchains: [entry] } });
  it.each<[string, () => Readonly<Record<string, unknown>>, RegExp]>([
    ["runner entry with an unknown field", frozenRunner({ directory: "scripts", runner: BUN, glob: "**" }), /toolchainRunners\[0\].*glob/u],
    ["runner entry that is no object", frozenRunner("scripts"), /toolchainRunners\[0\]/u],
    ["runner entry whose directory is not canonical", frozenRunner({ directory: "scripts/", runner: BUN }), /toolchainRunners\[0\]\.directory must be/u],
    ["suffix entry with an unknown field", frozenSuffixes({ directory: "scripts", suffixes: [".test.ts"], glob: "**" }), /testFiles\.toolchains\[0\].*glob/u],
    ["suffix entry that is no object", frozenSuffixes("scripts"), /testFiles\.toolchains\[0\]/u],
    ["suffix entry without suffixes", frozenSuffixes({ directory: "scripts", suffixes: [] }), /testFiles\.toolchains\[0\]\.suffixes must be/u],
    ["runner that writes another runner's report", frozenRunner({ directory: "scripts", runner: { ...BUN, report: MAVEN.report } }), /maven\.xml is also another runner's report path/u],
    ["Java test source root that no suffix names a file for", () => ({
      testFiles: { source: "operator-manifest", suffixes: [".spec.ts"], supportRoots: [{ kind: "java-test-source" }], toolchains: testFilesOf().toolchains },
    }), /java-test-source only beside a \.java suffix/u],
  ])("refuses a frozen %s, and says which", (_name, overrides, message) => {
    const parsed = parseFrozenVerificationManifest({ ...storedForm(), ...overrides() });
    if (parsed.ok) throw new Error("the changed form was read back");
    expect(parsed.error.errors).toContainEqual(expect.stringMatching(message));
    // A list that did not parse says nothing of the directories it names.
    expect(parsed.error.errors.join("\n")).not.toContain("must name the same directories");
  });

  it("reads the engine default back, and refuses toolchains on it", () => {
    const stored = storedForm(defaultVerificationManifest());
    expect(parseFrozenVerificationManifest(stored)).toEqual({ ok: true, value: defaultVerificationManifest() });
    expect(parseFrozenVerificationManifest({ ...stored, toolchainRunners: [{ directory: "scripts", runner: BUN }] })).toMatchObject({
      ok: false, error: { errors: expect.arrayContaining(["frozenVerificationManifest engine-default source cannot carry toolchains"]) },
    });
  });

  it("names every toolchain's report and executable to the install helper", () => {
    const source = canonicalizeManifestSource(JSON.stringify(mixedSource()));
    if (!source.ok) throw new Error(source.error);
    const reports = [BUN.report.path, MAVEN.report.path];
    expect(manifestReportPaths(source.value)).toEqual(reports);
    expect(frozenReportPaths(mixedManifest())).toEqual(reports);
    expect(manifestExecutables(source.value, ["/bin"]).map(({ label, executable }) => [label, executable]))
      .toEqual([["affectedRunner", "mvn"], ["toolchains scripts", "bun"]]);
  });
});

describe("who owns a file", () => {
  it.each([
    [JAVA_TEST, "test"],
    [SCRIPT_TEST, "test"],
    ["scripts/loom-maven-tests.ts", "implementation"],
    // Each directory is read by its own suffixes alone.
    ["scripts/AlertTest.java", "implementation"],
    ["web/a.test.ts", "implementation"],
    ["scripts-old/a.test.ts", "implementation"],
  ])("classes %s as %s", (path, expected) => {
    expect(testFileClassOf(path, testFilesOf())).toBe(expected);
    expect(isTestFile(path, testFileRuleOf(testFilesOf()))).toBe(expected === "test");
  });

  it("refuses a test file no toolchain owns, and says each toolchain's suffixes", () => {
    const manifest = mixedManifest();
    expect(frozenNonTestFiles(manifest, [JAVA_TEST, SCRIPT_TEST, "web/a.test.ts"])).toEqual(["web/a.test.ts"]);
    const refused = (frozen: ReturnType<typeof mixedManifest>) =>
      renderTaskScopeProblem({ kind: "no-test-file", taskId: "T1", testFiles: testFileRuleOf(testFilesOf(frozen)) });
    expect(refused(manifest)).toContain("frozen suffixes: Test.java; beneath scripts: .test.ts;");
    expect(refused(mixedManifest({ toolchains: undefined })))
      .toContain("(frozen suffixes: Test.java; a file in deleted_files is not one)");
  });

  it("gives a file its directory's runner, source files included, and every other file the affectedRunner", () => {
    const manifest = mixedManifest();
    expect(runnerOf(manifest, "scripts/loom-maven-tests.ts")).toEqual(BUN);
    expect(runnerOf(manifest, "scripts-old/a.ts")).toEqual(MAVEN);
    expect(ownerOf(manifest, SCRIPT_TEST)).toBe("scripts");
    expect(ownerOf(manifest, JAVA_TEST)).toBeNull();
    expect(runnerOf(undefined, JAVA_TEST)).toBeUndefined();
  });

  it("names an owner's files in their order, and its runner in words", () => {
    const manifest = mixedManifest();
    const files = ["scripts/b.test.ts", JAVA_TEST, SCRIPT_TEST];
    const scripts = ownerOf(manifest, SCRIPT_TEST);
    expect(ownedBy(manifest, scripts, files)).toEqual(["scripts/b.test.ts", SCRIPT_TEST]);
    expect(ownedBy(manifest, null, files)).toEqual([JAVA_TEST]);
    expect(ownedBy(undefined, null, files)).toEqual(files);
    expect([describeOwner(scripts), describeOwner(null)]).toEqual(["the runner of the toolchain `scripts`", "the affectedRunner"]);
  });

  it("lets only the affectedRunner's files meet the tests run alone, and gives every file its own runner over that runner's tests", () => {
    const runners = runnersOf();
    const tests = [SCRIPT_TEST, JAVA_TEST];
    const [java, script] = ["src/main/java/a/Alert.java", "scripts/loom-maven-tests.ts"];
    expect(mutationAskers(runners, tests, "run alone", java)).toEqual({ kind: "primary", runner: MAVEN, tests: [JAVA_TEST], alone: "run alone" });
    expect(mutationAskers(runners, tests, "run alone", script)).toEqual({ kind: "owner-only", runner: BUN, tests: [SCRIPT_TEST] });
    expect(mutationAskers(runners, tests, null, java)).toEqual({ kind: "owner-only", runner: MAVEN, tests: [JAVA_TEST] });
  });

  it("lets only the affectedRunner's tests be run alone, whether the change holds them or its run found them", () => {
    const runners = runnersOf();
    const found = [{ path: "scripts/b.test.ts", tookMs: 1 }, { path: "src/test/java/a/OtherTest.java", tookMs: 2 }];
    expect(testsRunAlone(runners, { changed: [SCRIPT_TEST, JAVA_TEST], found })).toEqual({ changed: [JAVA_TEST], found: [found[1]] });
  });

  it("picks acceptanceRunner over affectedRunner for direct file runs only when both share a cwd", () => {
    const sameCwd = mixedManifest({ acceptanceRunner: runnerWriting("bun", "acc.xml", ".") });
    const otherCwd = mixedManifest({ acceptanceRunner: runnerWriting("bun", "acc.xml", "other") });
    const noAcceptance = mixedManifest({ acceptanceRunner: undefined });
    const affected = present("affectedRunner", sameCwd.affectedRunner);
    const sameAcc = present("acceptanceRunner", sameCwd.acceptanceRunner);
    const otherAcc = present("acceptanceRunner", otherCwd.acceptanceRunner);
    const { cwd: _a, ...sameFile } = sameAcc;
    const { cwd: _m, ...affectedFile } = affected;
    expect(fileRunnerOf(affected, sameAcc)).toEqual(sameFile);
    expect(fileRunnerOf(affected, otherAcc)).toEqual(affectedFile);
    expect(fileRunnerOf(present("affectedRunner", noAcceptance.affectedRunner), undefined)).toEqual(affectedFile);
  });

  it("splits files into one run per owner, losing and repeating none", () => {
    const runners = runnersOf();
    expect(toolchainRuns(runners, [SCRIPT_TEST, JAVA_TEST, "scripts/b.test.ts"])).toEqual([
      { owner: "scripts", runner: BUN, files: [SCRIPT_TEST, "scripts/b.test.ts"] },
      { owner: null, runner: MAVEN, files: [JAVA_TEST] },
    ]);
    const path = fc.tuple(fc.constantFrom("scripts/", "scripts-old/", "src/", ""), fc.stringMatching(/^[a-z]{1,8}$/)).map(([directory, name]) => `${directory}${name}.test.ts`);
    fc.assert(fc.property(fc.uniqueArray(path, { minLength: 1 }), (paths) => {
      const files = nonEmpty(paths);
      if (files === null) return;
      const runs = toolchainRuns(runners, files);
      expect(runs.flatMap((run) => run.files).sort()).toEqual([...paths].sort());
      expect(new Set(runs.map(({ owner }) => owner)).size).toBe(runs.length);
      for (const run of runs) for (const file of run.files) {
        expect([run.owner, run.runner.executable]).toEqual(file.startsWith("scripts/") ? ["scripts", "bun"] : [null, "mvn"]);
      }
    }));
  });
});
