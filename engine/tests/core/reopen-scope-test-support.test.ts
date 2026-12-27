/**
 * loom#379, ADR-0152: a Reopen Scope lists a Task's test and implementation
 * files only. A Test Support File (a fixture under a test root) is in neither
 * list: a tests-only attempt may change it, a refactor's change to it is no
 * implementation change, and the stored partition leaves it out by name.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { declaredAsGone } from "../../src/core/declared-deletions";
import { frozenRedThenGreenEra } from "../../src/core/proof-obligations";
import {
  classifyRefactorScope,
  classifyTestsOnlyScope,
  commentsOnlyPartition,
  parseReopenScope,
  partitionsFileList,
  reopenScopeDispatchAppendix,
  testSupportFilesOf,
  type ReopenScope,
} from "../../src/core/reopen-scope";
import { REQUIRED_VERIFICATION_POLICY } from "../../src/core/verification-policy";
import { classifyImplementationWindow } from "../../src/core/implementation-window";
import { SPAWN_WIDTH } from "../../src/core/spawn-width";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { renderTaskImplementationBrief } from "../../src/orchestration/implementation-brief";
import type { Task, TaskGraph } from "../../src/types";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { noAgentsNow } from "../fixtures/graph-agents";
import { operatorManifest } from "../fixtures/i6-runner-manifest";
import {
  byId,
  expectScopedRoundTrip,
  IMPL as ORDER,
  implemented,
  PAY_FILES,
  parseWithStoredTask,
  reopeningGraph,
  reopeningOperations,
  reopenRequest,
  storedScopeOf,
  TEST as ORDER_TEST,
} from "../fixtures/scoped-reopening";

const JAVA = operatorManifest({ schemaVersion: 2, testFileSuffixes: ["Test.java"] });
const PRE_ADR_JAVA = (() => {
  const { supportRoots: _dropped, ...rootless } = JAVA.testFiles ?? { source: "operator-manifest" as const, suffixes: ["Test.java"] as const };
  return { kind: "owed-if-new-tests" as const, testFiles: rootless };
})();

const MAIN = "svc/src/main/java/a/Brand.java";
const TEST = "svc/src/test/java/a/BrandTest.java";
const FIXTURE = "svc/src/test/java/a/testfixtures/BrandStates.java";
const FILE_LIST = [MAIN, FIXTURE, TEST] as const;
const NONE_GONE = declaredAsGone({});
const PASS = { kind: "regression-test-pass" } as const;

const scopeOf = <T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: unknown }>): T => {
  if (!result.ok) throw new Error(`expected a scope, got ${JSON.stringify(result.error)}`);
  return result.value;
};

describe("the scopes a reopening classifies", () => {
  it("a tests-only scope leaves the fixture off both lists, so it is not off limits", () => {
    expect(scopeOf(classifyTestsOnlyScope(FILE_LIST, JAVA, 0, NONE_GONE)))
      .toEqual({ testFiles: [TEST], implementationFiles: [MAIN], reopening: 0 });
  });

  it("a refactor scope never takes the fixture as its implementation file", () => {
    expect(scopeOf(classifyRefactorScope(FILE_LIST, JAVA, 1, NONE_GONE)))
      .toEqual({ needs: "refactor", testFiles: [TEST], implementationFiles: [MAIN], reopening: 1 });
    expect(classifyRefactorScope([FIXTURE, TEST], JAVA, 1, NONE_GONE))
      .toEqual({ ok: false, error: { kind: "no-implementation-files" } });
  });

  it("a comments-only partition measures only the implementation files", () => {
    expect(scopeOf(commentsOnlyPartition(FILE_LIST, JAVA, NONE_GONE, REQUIRED_VERIFICATION_POLICY)))
      .toEqual({ implementationFiles: [MAIN], testFiles: [TEST] });
  });

  it("names the Test Support Files of a file list under the frozen era, none before I6 or before ADR-0152", () => {
    expect(testSupportFilesOf(FILE_LIST, frozenRedThenGreenEra(JAVA))).toEqual([FIXTURE]);
    expect(testSupportFilesOf(FILE_LIST, { kind: "not-owed" })).toEqual([]);
    expect(testSupportFilesOf(FILE_LIST, PRE_ADR_JAVA)).toEqual([]);
  });
});

describe("the stored partition", () => {
  it("leaves a Test Support File out of both lists by name", () => {
    expect(partitionsFileList([TEST], [MAIN], { fileList: FILE_LIST, deleted: [], support: [FIXTURE] })).toBe(true);
    expect(partitionsFileList([TEST], [MAIN], { fileList: FILE_LIST, deleted: [], support: [] })).toBe(false);
    expect(partitionsFileList([TEST], [MAIN, FIXTURE], { fileList: FILE_LIST, deleted: [], support: [FIXTURE] })).toBe(false);
    expect(partitionsFileList([FIXTURE, TEST], [MAIN], { fileList: FILE_LIST, deleted: [], support: [FIXTURE] })).toBe(false);
  });

  it("property: every classified scope parses back against its file list's Test Support Files", () => {
    const path = fc.tuple(
      fc.constantFrom("svc/src/main/java/a/", "svc/src/test/java/a/", "svc/src/test/java/a/testfixtures/"),
      fc.stringMatching(/^[A-Z][a-z]{1,5}$/),
      fc.constantFrom(".java", "Test.java"),
    ).map(([root, name, suffix]) => `${root}${name}${suffix}`);
    fc.assert(fc.property(fc.uniqueArray(path, { maxLength: 8 }), (fileList) => {
      const support = testSupportFilesOf(fileList, frozenRedThenGreenEra(JAVA));
      const scopes: readonly ReopenScope[] = [
        classifyTestsOnlyScope(fileList, JAVA, 0, NONE_GONE),
        classifyRefactorScope(fileList, JAVA, 0, NONE_GONE),
      ].flatMap((result) => (result.ok ? [result.value] : []));
      for (const scope of scopes) {
        expect(parseReopenScope(JSON.parse(JSON.stringify(scope)), { fileList, deleted: [], support })).toEqual({ ok: true, value: scope });
      }
    }), { numRuns: 200 });
  });
});

describe("the dispatch appendix", () => {
  const scope = scopeOf(classifyRefactorScope(FILE_LIST, JAVA, 0, NONE_GONE));

  it("names the Test Support Files a scope leaves out, as files the attempt may change", () => {
    const appendix = reopenScopeDispatchAppendix(scope, PASS, testSupportFilesOf(FILE_LIST, frozenRedThenGreenEra(JAVA)));
    expect(appendix).toContain(
      "Test support files (yours to change: no run executes them, and a change to one is never an implementation change, ADR-0152):\n" +
        `- \`${FIXTURE}\``,
    );
  });

  it("reads exactly as before for a scope with none", () => {
    expect(reopenScopeDispatchAppendix(scope, PASS, [])).not.toContain("Test support files");
    expect(reopenScopeDispatchAppendix(scope, PASS, [])).toMatch(/Test files \(run them green first\):\n- `[^`]+`$/);
  });
});

describe("a scoped reopening of a Task that declares a Test Support File, through the State File", () => {
  const FIXTURES = "src/fixtures/orders.ts";
  const manifest = operatorManifest({ schemaVersion: 2, testSupportRoots: ["src/fixtures"] });
  const files = [ORDER, FIXTURES, ORDER_TEST] as const;
  const state = (): TaskGraph => reopeningGraph([implemented("T1", files), implemented("T2", PAY_FILES)], { verification_manifest: manifest });

  /** The files the dispatch of `task` lists as Test Support Files, one bullet a line; undefined when it has no such section. */
  const supportSection = (task: Task, graph: TaskGraph): string | undefined => {
    const derivation = deriveTaskImplementationDispatch(task, graph);
    if (derivation.kind !== "dispatch") throw new Error(`expected a dispatch, got ${derivation.kind}`);
    return derivation.dispatch.promptAppendix?.split(/^Test support files \(yours to change.*\n/mu)[1];
  };

  it.each<[string, Readonly<Record<string, unknown>>]>([
    ["tests-only", { testFiles: [ORDER_TEST], implementationFiles: [ORDER], reopening: 0 }],
    ["refactor", { needs: "refactor", implementationFiles: [ORDER], testFiles: [ORDER_TEST], reopening: 0 }],
  ])("a %s reopening scopes the Task without its fixture, names the fixture in the dispatch and round-trips", (needs, expected) => {
    const { committed } = reopeningOperations(reopenRequest(needs === "tests-only" ? "tests" : "refactor", ["T1"], "r"));
    const reopened = committed(state());
    const t1 = byId(reopened, "T1");
    expect(t1.reopen_scope).toEqual(expected);
    expect(supportSection(t1, reopened)).toBe(`- \`${FIXTURES}\``);
    expectScopedRoundTrip(reopened);
  });

  it.each(["tests", "refactor"])("the surfaces that offer a %s dispatch name the fixture: the implementation window and the rendered brief (loom#392)", (needs) => {
    const { committed } = reopeningOperations(reopenRequest(needs, ["T1"], "r"));
    const reopened = committed(state());
    const listed = `Test support files (yours to change: no run executes them, and a change to one is never an implementation change, ADR-0152):\n- \`${FIXTURES}\``;

    const window = classifyImplementationWindow(reopened, noAgentsNow(), [], SPAWN_WIDTH["claude-code"]);
    if (window.kind !== "window" || window.recovery.kind !== "spawn-wave-implementation") throw new Error(`expected an offer, got ${JSON.stringify(window)}`);
    expect(window.recovery.dispatches.map(({ taskId }) => taskId)).toEqual(["T1"]);
    expect(window.recovery.dispatches[0].promptAppendix).toContain(listed);

    const root = canonicalTempDir("loom-reopened-support-");
    try {
      const graphPath = join(root, ".claude", "state", "active_task_graph.json");
      mkdirSync(dirname(graphPath), { recursive: true });
      writeFileSync(graphPath, JSON.stringify(reopened));
      const brief = renderTaskImplementationBrief(graphPath, LOOM_PACKAGE_ROOT, { taskId: "T1", operatorNotes: [] });
      expect(brief.ok ? brief.value.prompt : brief.error).toContain(listed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a fixture the Task deletes out of the dispatch: there is nothing in it to change (loom#392)", () => {
    const { committed } = reopeningOperations(reopenRequest("refactor", ["T1"], "r"));
    const builders = "src/fixtures/builders.ts";
    const deleting = (deleted_files: readonly [string, ...string[]]): TaskGraph => committed(reopeningGraph(
      [{ ...implemented("T1", [...files, builders]), deleted_files }, implemented("T2", PAY_FILES)], { verification_manifest: manifest },
    ));
    const one = deleting([FIXTURES]);
    expect(supportSection(byId(one, "T1"), one)).toBe(`- \`${builders}\``);
    expectScopedRoundTrip(one);
    const both = deleting([FIXTURES, builders]);
    expect(supportSection(byId(both, "T1"), both)).toBeUndefined();
    expectScopedRoundTrip(both);
  });

  it("refuses a stored scope that lists the fixture as an implementation file", () => {
    const { committed } = reopeningOperations(reopenRequest("refactor", ["T1"], "r"));
    const parsed = parseWithStoredTask(committed(state()), "T1", (task) =>
      ({ ...task, reopen_scope: { ...storedScopeOf(task), implementationFiles: [ORDER, FIXTURES] } }));
    expect(parsed.ok ? "" : parsed.error).toContain("must partition file_list, less its deleted test files and its test support files");
  });
});
