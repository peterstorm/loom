import { describe, it, expect } from "vitest";
import {
  collectDiff,
  collectNewTestEvidence,
  type DiffDeps,
} from "../../src/handlers/subagent-stop/update-task-status";
import type { NewTestRunEvidence } from "../../src/core/new-test-observation";
import { readTestReportText, testRunSummary } from "../../src/core/structured-test-report";
import { AGENT_COMMAND_EVIDENCE } from "../../src/core/test-evidence-policy";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";
import { createdPatch, modifiedPatch } from "../fixtures/git-patch";
import { gitSha } from "../fixtures/git-sha";
import { parseTestcaseIdentity, recordedComparisons, type TestcaseIdentity } from "../../src/core/testcase-comparison";

const diff = (value: string) => ({ ok: true as const, diff: value });

function fakeDeps(overrides: Partial<DiffDeps> = {}): DiffDeps {
  return {
    isTracked: (f) => ({ ok: true, tracked: !f.startsWith("untracked/") }),
    diffFiles: (files) => diff(files.length ? `diff --tracked\n${files.map((f) => `+modified ${f}`).join("\n")}` : ""),
    diffFilesStaged: () => diff(""),
    diffFilesSince: () => diff(""),
    diffUntracked: (f) => diff(`diff --untracked ${f}\n+new content in ${f}`),
    inspectFilePresence: () => ({ ok: true, kind: "file" }),
    untrackedLeaves: () => ({ ok: true, paths: [] }),
    jvmAnnotationSources: () => ({ ok: true, sources: [], unread: [] }),
    ...overrides,
  };
}

describe("collectDiff", () => {
  it("includes only paths attributed to the current task", () => {
    const result = collectDiff(["src/main.ts"], fakeDeps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toContain("src/main.ts");
    expect(result.value).not.toContain("engine/tests/new.test.ts");
    expect(result.value).not.toContain("apps/web/tests/login.spec.ts");
  });

  it("does not duplicate test files already in filesModified", () => {
    const diffedFiles: string[] = [];
    const deps = fakeDeps({
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff(`diff --untracked ${f}\n+content`);
      },
      isTracked: (f) => ({ ok: true, tracked: f === "src/main.ts" }),
    });

    collectDiff(["src/main.ts", "engine/tests/new.test.ts"], deps);

    expect(diffedFiles.filter((f) => f === "engine/tests/new.test.ts")).toHaveLength(1);
  });

  it("excludes foreign untracked tests that are not in filesModified", () => {
    const diffedFiles: string[] = [];
    collectDiff(["src/main.ts"], fakeDeps({
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff(`diff --untracked ${f}\n+content`);
      },
    }));
    expect(diffedFiles).toEqual([]);
  });

  it("returns an empty successful observation when no path is attributable", () => {
    expect(collectDiff([], fakeDeps())).toEqual({ ok: true, value: "" });
  });

  it("collects an attributed untracked test", () => {
    const result = collectDiff(
      ["engine/tests/new.test.ts"],
      fakeDeps({ isTracked: () => ({ ok: true, tracked: false }) }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toContain("engine/tests/new.test.ts");
  });

  it("returns typed Git tracking failure data", () => {
    expect(collectDiff(
      ["engine/tests/existing.test.ts"],
      fakeDeps({ isTracked: () => ({ ok: false, error: "git index unreadable" }) }),
    )).toEqual({
      ok: false,
      error: { kind: "git-observation-failed", operation: "is-tracked", message: "git index unreadable" },
    });
  });

  it("returns typed file-observation failure data", () => {
    expect(collectDiff(
      ["engine/tests/new.test.ts"],
      fakeDeps({
        isTracked: () => ({ ok: true, tracked: false }),
        inspectFilePresence: () => ({ ok: false, error: "EACCES" }),
      }),
    )).toEqual({
      ok: false,
      error: {
        kind: "filesystem-observation-failed",
        operation: "inspect-file",
        path: "engine/tests/new.test.ts",
        message: "EACCES",
      },
    });
  });

  it("returns typed Git diff failure data", () => {
    expect(collectDiff(
      ["engine/tests/existing.test.ts"],
      fakeDeps({ diffFiles: () => ({ ok: false, error: "git object database unreadable" }) }),
    )).toEqual({
      ok: false,
      error: {
        kind: "git-observation-failed",
        operation: "diff-worktree",
        message: "git object database unreadable",
      },
    });
  });

  it.each([
    [false, "legacy-new-tests-required-false"],
    [{ kind: "waived" as const, reason: "existing-tests-sufficient" as const }, "existing-tests-sufficient"],
  ])("returns waiver evidence directly without touching the diff seam", (requirement, reason) => {
    const evidence = collectNewTestEvidence(
      ["engine/tests/existing.test.ts"],
      requirement,
      undefined,
      fakeDeps({ isTracked: () => { throw new Error("diff seam must not run"); } }),
    );
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "not-written",
        written: false,
        evidence: `verification_policy.new_tests waived: ${reason}`,
      },
    });
  });

  it("proves new tests from tracked unstaged worktree changes for every harness", () => {
    const evidence = collectNewTestEvidence(
      ["engine/tests/existing.test.ts"],
      true,
      undefined,
      fakeDeps({
        diffFiles: () => diff([
          "diff --git a/engine/tests/existing.test.ts b/engine/tests/existing.test.ts",
          "--- a/engine/tests/existing.test.ts",
          "+++ b/engine/tests/existing.test.ts",
          "@@ -0,0 +1,3 @@",
          "+  it(\"covers the fix\", () => {",
          "+    expect(result).toBe(true);",
          "+  });",
        ].join("\n")),
        diffFilesStaged: () => diff(""),
      }),
    );

    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: "1 new test methods, 1 assertions (ts: 1 it/test)",
      },
    });
  });

  it("proves an attributed test committed after the task start SHA", () => {
    const calls: Array<{ revision: string; files: string[] }> = [];
    const evidence = collectNewTestEvidence(
      ["engine/tests/committed.test.ts"],
      true,
      "a".repeat(40),
      fakeDeps({
        diffFiles: () => diff(""),
        diffFilesStaged: () => diff(""),
        diffFilesSince: (revision, files) => {
          calls.push({ revision, files });
          return diff([
            "diff --git a/engine/tests/committed.test.ts b/engine/tests/committed.test.ts",
            "--- a/engine/tests/committed.test.ts",
            "+++ b/engine/tests/committed.test.ts",
            "@@ -0,0 +1,3 @@",
            "+  it(\"survives an agent commit\", () => {",
            "+    expect(result).toBe(true);",
            "+  });",
          ].join("\n"));
        },
      }),
    );

    expect(calls).toEqual([{ revision: "a".repeat(40), files: ["engine/tests/committed.test.ts"] }]);
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: "1 new test methods, 1 assertions (ts: 1 it/test)",
      },
    });
  });

  it("diffs the untracked leaves of a directory artifact, never the directory itself", () => {
    const diffedFiles: string[] = [];
    const result = collectDiff(["calibration/pilot"], fakeDeps({
      isTracked: () => ({ ok: true, tracked: false }),
      inspectFilePresence: () => ({ ok: true, kind: "directory" }),
      untrackedLeaves: () => ({ ok: true, paths: ["calibration/pilot/core.ts", "calibration/pilot/pilot.test.ts"] }),
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff(`diff --untracked ${f}`);
      },
    }));
    expect(result.ok).toBe(true);
    expect(diffedFiles).toEqual(["calibration/pilot/core.ts", "calibration/pilot/pilot.test.ts"]);
  });

  it("keeps a tracked directory as a diff pathspec and adds its new untracked leaves", () => {
    const worktreePathspecs: string[][] = [];
    const diffedFiles: string[] = [];
    collectDiff(["engine/tests"], fakeDeps({
      isTracked: () => ({ ok: true, tracked: true }),
      inspectFilePresence: () => ({ ok: true, kind: "directory" }),
      untrackedLeaves: () => ({ ok: true, paths: ["engine/tests/new.test.ts"] }),
      diffFiles: (files) => {
        worktreePathspecs.push(files);
        return diff("");
      },
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff("");
      },
    }));
    expect(worktreePathspecs).toEqual([["engine/tests"]]);
    expect(diffedFiles).toEqual(["engine/tests/new.test.ts"]);
  });

  it("diffs a leaf named both directly and through its directory exactly once", () => {
    const diffedFiles: string[] = [];
    collectDiff(["calibration/pilot", "calibration/pilot/pilot.test.ts"], fakeDeps({
      isTracked: () => ({ ok: true, tracked: false }),
      inspectFilePresence: (path) => ({ ok: true, kind: path === "calibration/pilot" ? "directory" : "file" }),
      untrackedLeaves: () => ({ ok: true, paths: ["calibration/pilot/pilot.test.ts"] }),
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff("");
      },
    }));
    expect(diffedFiles).toEqual(["calibration/pilot/pilot.test.ts"]);
  });

  it("skips an absent untracked path instead of diffing it", () => {
    const diffedFiles: string[] = [];
    const result = collectDiff(["engine/tests/deleted.test.ts"], fakeDeps({
      isTracked: () => ({ ok: true, tracked: false }),
      inspectFilePresence: () => ({ ok: true, kind: "absent" }),
      diffUntracked: (f) => {
        diffedFiles.push(f);
        return diff("");
      },
    }));
    expect(result.ok).toBe(true);
    expect(diffedFiles).toEqual([]);
  });

  it("returns typed failure data when a directory's untracked leaves cannot be listed", () => {
    expect(collectDiff(
      ["calibration/pilot"],
      fakeDeps({
        inspectFilePresence: () => ({ ok: true, kind: "directory" }),
        untrackedLeaves: () => ({ ok: false, error: "git index unreadable" }),
      }),
    )).toEqual({
      ok: false,
      error: { kind: "git-observation-failed", operation: "list-untracked", message: "git index unreadable" },
    });
  });

  it("does not catch unexpected dependency defects", () => {
    expect(() => collectDiff(
      ["engine/tests/existing.test.ts"],
      fakeDeps({ isTracked: () => { throw new TypeError("bad adapter"); } }),
    )).toThrowError(TypeError);
  });
});

const ROOT = "/work/alert-bridge";
const WINDOW_TEST = "src/test/java/dk/acme/alert/AlertWindowTest.java";
const ROUTER_TEST = "src/test/java/dk/acme/alert/AlertRouterTest.java";

/** Surefire 3 over a jqwik class: the simple classname, one testcase per `@Example`. */
const SUREFIRE_JQWIK = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="AlertWindowTest" time="0.087" tests="2" errors="0" skipped="0" failures="0">
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0.021"/>
  <testcase name="fourSecondsFromFiveIsEarly" classname="AlertWindowTest" time="0.001"/>
</testsuite>
`;

/** The same class with one testcase failing. */
const SUREFIRE_JQWIK_FAILING = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="AlertWindowTest" time="0.087" tests="2" errors="0" skipped="0" failures="1">
  <testcase name="oneSecondAfterTheWindowIsLate" classname="AlertWindowTest" time="0.021">
    <failure message="expected: LATE but was: ON_TIME" type="org.opentest4j.AssertionFailedError"/>
  </testcase>
  <testcase name="fourSecondsFromFiveIsEarly" classname="AlertWindowTest" time="0.001"/>
</testsuite>
`;

function surefireRun(xml: string, exit = 0): Evidence {
  const report = testRunSummary(readTestReportText(xml), "junit-xml");
  if (report === null) throw new Error("fixture must parse");
  return { kind: "TestRun", origin: AGENT_COMMAND_ORIGIN, command: "mvn -q test", exit, report };
}

const runs = (...events: Evidence[]): NewTestRunEvidence =>
  ({ events, repositoryRoot: ROOT, policy: AGENT_COMMAND_EVIDENCE });

/** A created test class whose test carries an annotation no built-in set names and no source declares. */
const CUSTOM_ANNOTATED_CLASS = [
  "class AlertWindowTest {",
  "  @Edge",
  "  void oneSecondAfterTheWindowIsLate() {",
  "    assertThat(window.classify(late)).isEqualTo(LATE);",
  "  }",
  "}",
];

describe("collectNewTestEvidence: the run decides first (loom#281, ADR-0112)", () => {
  const createdWindowTest = (): Partial<DiffDeps> => ({
    isTracked: () => ({ ok: true, tracked: false }),
    diffUntracked: (f) => diff(createdPatch(f, ...CUSTOM_ANNOTATED_CLASS)),
  });

  it("proves new tests from a trusted run of a created test file, whatever annotation declares them", () => {
    const evidence = collectNewTestEvidence(
      [WINDOW_TEST],
      { kind: "required" },
      "a".repeat(40),
      fakeDeps(createdWindowTest()),
      runs(surefireRun(SUREFIRE_JQWIK)),
    );
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: `2 new testcases ran and passed in a trusted run (${WINDOW_TEST}: 2), 1 assertions`,
      },
    });
  });

  it("refuses a run-observed created file whose diff adds no assertion", () => {
    const stub = CUSTOM_ANNOTATED_CLASS.filter((line) => !line.includes("assertThat"));
    const evidence = collectNewTestEvidence(
      [WINDOW_TEST],
      { kind: "required" },
      "a".repeat(40),
      fakeDeps({ ...createdWindowTest(), diffUntracked: (f) => diff(createdPatch(f, ...stub)) }),
      runs(surefireRun(SUREFIRE_JQWIK)),
    );
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "not-written",
        written: false,
        evidence: `2 new testcases ran and passed in a trusted run (${WINDOW_TEST}: 2) but 0 assertions (empty stubs?)`,
      },
    });
  });

  it("falls back to source text when the created file's run failed", () => {
    const failing = surefireRun(SUREFIRE_JQWIK_FAILING, 1);
    const builtInClass = CUSTOM_ANNOTATED_CLASS.map((line) => line.replace("@Edge", "@Test"));
    const evidence = collectNewTestEvidence(
      [WINDOW_TEST],
      { kind: "required" },
      "a".repeat(40),
      fakeDeps({ ...createdWindowTest(), diffUntracked: (f) => diff(createdPatch(f, ...builtInClass)) }),
      runs(failing),
    );
    expect(evidence).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" },
    });
    expect(collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, "a".repeat(40), fakeDeps(createdWindowTest()), runs(failing)))
      .toMatchObject({ ok: true, value: { kind: "not-written", evidence: "no test declarations found in modified files" } });
  });

  it("states a run-observed created file and a source-text count of a modified file in one evidence string", () => {
    const evidence = collectNewTestEvidence(
      [WINDOW_TEST, ROUTER_TEST],
      { kind: "required" },
      "a".repeat(40),
      fakeDeps({
        isTracked: (f) => ({ ok: true, tracked: f === ROUTER_TEST }),
        diffFiles: () => diff(modifiedPatch(ROUTER_TEST, "  @Test", "  void routesByTenant() {", "    assertThat(route).isEqualTo(EU);", "  }")),
        diffUntracked: (f) => diff(createdPatch(f, ...CUSTOM_ANNOTATED_CLASS)),
      }),
      runs(surefireRun(SUREFIRE_JQWIK)),
    );
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "written",
        written: true,
        evidence: `2 new testcases ran and passed in a trusted run (${WINDOW_TEST}: 2); ` +
          "1 new test methods (java: 1 test-defining annotations), 2 assertions",
      },
    });
  });

  it("names the annotation declarations it left unread when new tests stay unobserved", () => {
    const evidence = collectNewTestEvidence(
      [ROUTER_TEST],
      { kind: "required" },
      undefined,
      fakeDeps({
        diffFiles: () => diff(modifiedPatch(ROUTER_TEST, "  @FastTest", "  void routesByTenant() {", "    assertThat(route).isEqualTo(EU);")),
        jvmAnnotationSources: () => ({
          ok: true,
          sources: [],
          unread: [
            { path: "src/test/java/dk/acme/support/Generated.java", reason: "over-read-budget" },
            { path: "src/test/java/dk/acme/support/FastTest.java", reason: "not-a-regular-file" },
          ],
        }),
      }),
      null,
    );
    expect(evidence).toEqual({
      ok: true,
      value: {
        kind: "not-written",
        written: false,
        evidence: "no test declarations found in modified files; annotation declarations left unread, so a test annotation " +
          "they declare is not counted: src/test/java/dk/acme/support/Generated.java (over the read budget), " +
          "src/test/java/dk/acme/support/FastTest.java (not a regular file)",
      },
    });
  });

  it("without a run, falls back to source text, which an undeclared custom annotation defeats", () => {
    const evidence = collectNewTestEvidence(
      [WINDOW_TEST],
      { kind: "required" },
      "a".repeat(40),
      fakeDeps(createdWindowTest()),
      null,
    );
    expect(evidence).toMatchObject({
      ok: true,
      value: { kind: "not-written", evidence: "no test declarations found in modified files" },
    });
  });

  it("credits a created file only from the diff arm that compares against the Task baseline", () => {
    // Without a start SHA the index arm is the baseline comparison; with one,
    // a file new to the index but present at the start SHA is no created file.
    const deps = fakeDeps({
      diffFilesStaged: (files) => diff(files.map((f) => createdPatch(f, ...CUSTOM_ANNOTATED_CLASS)).join("\n")),
      diffFilesSince: (_revision, files) => diff(files.map((f) => modifiedPatch(f, ...CUSTOM_ANNOTATED_CLASS)).join("\n")),
      diffFiles: () => diff(""),
    });
    expect(collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, undefined, deps, runs(surefireRun(SUREFIRE_JQWIK))))
      .toMatchObject({ ok: true, value: { kind: "written" } });
    expect(collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, "a".repeat(40), deps, runs(surefireRun(SUREFIRE_JQWIK))))
      .toMatchObject({ ok: true, value: { kind: "not-written" } });
  });

  it("resolves a repository-declared meta-annotation for a modified test file, and lists declarations only when it must", () => {
    let listed = 0;
    const deps = (declaration: string): DiffDeps => fakeDeps({
      diffFiles: () => diff(modifiedPatch(ROUTER_TEST, "  @FastTest", "  void routesByTenant() {", "    assertThat(route).isEqualTo(EU);", "  }")),
      jvmAnnotationSources: () => {
        listed += 1;
        return { ok: true, sources: [{ path: "src/test/java/dk/acme/support/FastTest.java", content: declaration }], unread: [] };
      },
    });
    const metaAnnotated = "@Retention(RUNTIME)\n@Tag(\"fast\")\n@Test\npublic @interface FastTest {}\n";
    expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, undefined, deps(metaAnnotated), runs())).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: "1 new test methods, 1 assertions (java: 1 test-defining annotations)" },
    });
    expect(listed).toBe(1);
    expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, undefined, deps("public @interface FastTest {}\n"), runs()))
      .toMatchObject({ ok: true, value: { kind: "not-written" } });

    listed = 0;
    const builtIn = fakeDeps({
      diffFiles: () => diff(modifiedPatch(ROUTER_TEST, "  @RepeatedTest(3)", "  void retries() {", "    assertThat(r).isTrue();")),
      jvmAnnotationSources: () => {
        listed += 1;
        return { ok: true, sources: [], unread: [] };
      },
    });
    expect(collectNewTestEvidence([ROUTER_TEST], { kind: "required" }, undefined, builtIn, runs()))
      .toMatchObject({ ok: true, value: { kind: "written" } });
    expect(listed).toBe(0);
  });

  it("returns typed failure data when the annotation declarations cannot be listed", () => {
    expect(collectNewTestEvidence(
      [ROUTER_TEST],
      { kind: "required" },
      undefined,
      fakeDeps({
        diffFiles: () => diff(modifiedPatch(ROUTER_TEST, "  @FastTest", "  void routesByTenant() {")),
        jvmAnnotationSources: () => ({ ok: false, error: "git grep failed" }),
      }),
      null,
    )).toEqual({
      ok: false,
      error: { kind: "git-observation-failed", operation: "list-test-annotations", message: "git grep failed" },
    });
  });
});

describe("collectNewTestEvidence: which files are modified (ADR-0118)", () => {
  const START = "a".repeat(40);
  const identity = (name: string): TestcaseIdentity => {
    const minted = parseTestcaseIdentity(name);
    if (minted === null) throw new Error("fixture names are never blank");
    return minted;
  };
  /** A passing run that also carries a comparison of WINDOW_TEST crediting one testcase, as if it were a modified file. */
  const comparedWindowRun = (): Evidence => {
    const plain = surefireRun(SUREFIRE_JQWIK);
    if (plain.kind !== "TestRun") throw new Error("unreachable");
    return {
      ...plain,
      testcases: recordedComparisons([{
        file: WINDOW_TEST,
        baselineRevision: gitSha(START),
        baseline: { kind: "observed", testcases: [] },
        current: { kind: "observed", testcases: [{ identity: identity("AlertWindowTest#late"), outcome: "passed" }] },
      }]),
    };
  };

  it("treats a file created since start_sha as created, never as modified, even when a later arm changes it in place", () => {
    // Committed after the start SHA (the since arm creates it), then edited again (the worktree arm modifies it).
    const deps = fakeDeps({
      diffFilesSince: () => diff(createdPatch(WINDOW_TEST, ...CUSTOM_ANNOTATED_CLASS)),
      diffFiles: () => diff(modifiedPatch(WINDOW_TEST, "    // tidied")),
    });
    // Were it also modified, the comparison would credit it a second time: 3 testcases, not 2.
    expect(collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, START, deps, runs(comparedWindowRun()))).toEqual({
      ok: true,
      value: { kind: "written", written: true, evidence: `2 new testcases ran and passed in a trusted run (${WINDOW_TEST}: 2), 1 assertions` },
    });
  });

  it("never reads an untracked file's diff as a modification: it has no baseline bytes to compare", () => {
    const deps = fakeDeps({
      isTracked: () => ({ ok: true, tracked: false }),
      diffUntracked: (f) => diff(modifiedPatch(f, "  @Edge", "  void late() {", "    assertThat(late).isTrue();")),
    });
    // Were it modified, a passing run with no comparison would name it as a fallback.
    expect(collectNewTestEvidence([WINDOW_TEST], { kind: "required" }, START, deps, runs(surefireRun(SUREFIRE_JQWIK)))).toEqual({
      ok: true,
      value: { kind: "not-written", written: false, evidence: "no test declarations found in modified files" },
    });
  });
});
