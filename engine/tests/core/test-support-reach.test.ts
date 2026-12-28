/**
 * Test Support Files and the tests that reach them (loom#264, ADR-0111):
 * - `testSupportQuery` names a changed Java file under a test source root that
 *   the frozen classification does not call a test file, only when the
 *   classification can call a `.java` file a test at all;
 * - `resolveTestSupportReach` finds the test files that reach each one by
 *   Java's reach rule, transitively through other support files, sorted; a
 *   support file no test reaches is `unreached`, one whose root could not be
 *   read is `unresolved`, and an unparseable tree file counts as reaching.
 *
 * The fixture tree mirrors the alert-bridge run in the issue: `NocStub` and
 * `AcceptanceTimings` are fixtures, `AcceptanceHarness` names both, and
 * `AcceptanceHarnessTest` names the harness.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseReviewPath, type ReviewPath } from "../../src/core/review-packet";
import {
  NO_TEST_SUPPORT_REACH,
  resolveTestSupportReach,
  testSupportQuery,
  type JavaTestTree,
  type TestSupportQuery,
} from "../../src/core/test-support-reach";
import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../src/core/verification-manifest";
import { present, value } from "../fixtures/parse-result";
import { BUN, MAVEN, mixedManifest } from "../fixtures/second-toolchain";

function frozen(suffixes: readonly string[] | null): FrozenVerificationManifest {
  const document = { kind: "loom-verification-manifest", schemaVersion: 2, checks: [], ...(suffixes === null ? {} : { testFileSuffixes: suffixes }) };
  return value(freezeVerificationManifest(new TextEncoder().encode(JSON.stringify(document))));
}

const JAVA = frozen(["Test.java", "IT.java"]);
const ROOT = "svc/src/test/java";
const FIXTURES = `${ROOT}/dk/acme/testfixtures/acceptance`;
const NOC_STUB = `${FIXTURES}/NocStub.java`;
const TIMINGS = `${FIXTURES}/AcceptanceTimings.java`;
const HARNESS = `${FIXTURES}/AcceptanceHarness.java`;
const HARNESS_TEST = `${ROOT}/dk/acme/acceptance/AcceptanceHarnessTest.java`;
const ROUTING_IT = `${ROOT}/dk/acme/acceptance/AlertRoutingIT.java`;
const LEDGER_TEST = `${ROOT}/dk/acme/ledger/LedgerTest.java`;
const ORPHAN = `${FIXTURES}/OrphanBuilder.java`;

const TREE: Readonly<Record<string, string>> = {
  [NOC_STUB]: "package dk.acme.testfixtures.acceptance;\n\npublic final class NocStub {\n  public String page() { return \"ok\"; }\n}\n",
  [TIMINGS]: "package dk.acme.testfixtures.acceptance;\n\npublic final class AcceptanceTimings {\n  public static final long TICK = 5;\n}\n",
  [HARNESS]: "package dk.acme.testfixtures.acceptance;\n\npublic final class AcceptanceHarness {\n  private final NocStub noc = new NocStub();\n  long tick() { return AcceptanceTimings.TICK; }\n}\n",
  [HARNESS_TEST]: "package dk.acme.acceptance;\n\nimport dk.acme.testfixtures.acceptance.AcceptanceHarness;\nimport org.junit.jupiter.api.Test;\n\nclass AcceptanceHarnessTest {\n  @Test void runs() { new AcceptanceHarness(); }\n}\n",
  [ROUTING_IT]: "package dk.acme.acceptance;\n\nimport static dk.acme.testfixtures.acceptance.AcceptanceTimings.TICK;\nimport org.junit.jupiter.api.Test;\n\nclass AlertRoutingIT {\n  @Test void routes() { long t = TICK; }\n}\n",
  [LEDGER_TEST]: "package dk.acme.ledger;\n\nimport org.junit.jupiter.api.Test;\n\nclass LedgerTest {\n  @Test void balances() {}\n}\n",
  [ORPHAN]: "package dk.acme.testfixtures.acceptance;\n\npublic final class OrphanBuilder {}\n",
};

const path = (raw: string): ReviewPath => value(parseReviewPath(raw));
const tree = (files: Readonly<Record<string, string>> = TREE): JavaTestTree =>
  ({ kind: "read", files: Object.entries(files).map(([raw, text]) => ({ path: path(raw), text })) });

const paths = (...raw: string[]): readonly ReviewPath[] => raw.map(path);

function query(...raw: string[]): TestSupportQuery {
  const found = testSupportQuery(JAVA, paths(...raw));
  if (found === null) throw new Error(`no support file among ${raw.join(", ")}`);
  return found;
}

describe("testSupportQuery", () => {
  it("names a changed fixture under src/test/java that the classification does not call a test, with its root", () => {
    expect(testSupportQuery(JAVA, paths(NOC_STUB, "svc/src/main/java/dk/acme/Ledger.java", HARNESS_TEST))).toMatchObject({
      support: [{ path: NOC_STUB, identity: { simpleName: "NocStub", root: { modulePrefix: "svc", sourceRoot: "test" } } }],
      roots: [ROOT],
    });
  });

  it("is null when no changed file is test support: test files, production Java, non-Java", () => {
    expect(testSupportQuery(JAVA, paths(HARNESS_TEST, ROUTING_IT, "svc/src/main/java/dk/acme/Ledger.java", "svc/src/test/resources/a.json"))).toBeNull();
  });

  it("is null under a classification that cannot call a .java file a test, or with none frozen", () => {
    expect(testSupportQuery(frozen([".test.ts"]), paths(NOC_STUB))).toBeNull();
    expect(testSupportQuery(frozen(null), paths(NOC_STUB))).toBeNull();
    expect(testSupportQuery(undefined, paths(NOC_STUB))).toBeNull();
  });

  it("lists each distinct test source root once, sorted, a root-level module included", () => {
    expect(testSupportQuery(JAVA, paths(NOC_STUB, "src/test/java/a/Fixture.java", HARNESS))?.roots).toEqual(["src/test/java", ROOT]);
  });
});

describe("resolveTestSupportReach", () => {
  const trees = (read: JavaTestTree) => new Map([[ROOT, read]]);

  it("loom#264: a changed fixture runs through the tests that reach it, transitively through the harness", () => {
    const reach = resolveTestSupportReach(query(NOC_STUB, TIMINGS), trees(tree()));
    expect(reach(path(NOC_STUB))).toEqual({ kind: "reached", tests: [HARNESS_TEST] });
    // A static import reaches too, and the tests are sorted.
    expect(reach(path(TIMINGS))).toEqual({ kind: "reached", tests: [HARNESS_TEST, ROUTING_IT] });
  });

  it("reads each test by the suffixes of its own directory, when a toolchain alone names Java tests (ADR-0207)", () => {
    const manifest = mixedManifest({
      testFileSuffixes: [".test.ts"], affectedRunner: BUN, toolchains: [{ directory: "svc", testFileSuffixes: ["Test.java"], affectedRunner: MAVEN }],
    });
    const found = present("the changed fixture", testSupportQuery(manifest, paths(TIMINGS, HARNESS_TEST)) ?? undefined);
    expect(found.support.map((file) => file.path)).toEqual([TIMINGS]);
    // `AlertRoutingIT` names it too, but `IT.java` is no suffix of this toolchain.
    expect(resolveTestSupportReach(found, trees(tree()))(path(TIMINGS))).toEqual({ kind: "reached", tests: [HARNESS_TEST] });
  });

  it("a support file no test reaches is unreached: it is not run at all", () => {
    expect(resolveTestSupportReach(query(ORPHAN), trees(tree()))(path(ORPHAN))).toEqual({ kind: "unreached" });
  });

  it("a path the query did not hold reads as unresolved: it goes to the runner as itself", () => {
    expect(resolveTestSupportReach(query(ORPHAN), trees(tree()))(path(NOC_STUB))).toEqual(NO_TEST_SUPPORT_REACH(path(NOC_STUB)));
    expect(NO_TEST_SUPPORT_REACH(path(NOC_STUB))).toMatchObject({ kind: "unresolved" });
  });

  it("a root the shell could not read, or did not read, leaves its support files unresolved, naming why", () => {
    expect(resolveTestSupportReach(query(NOC_STUB), trees({ kind: "unreadable", reason: "more than 5000 Java files" }))(path(NOC_STUB)))
      .toEqual({ kind: "unresolved", reason: "more than 5000 Java files" });
    expect(resolveTestSupportReach(query(NOC_STUB), new Map())(path(NOC_STUB)))
      .toEqual({ kind: "unresolved", reason: `${ROOT} was not read` });
  });

  it("an unparseable test counts as reaching: running one test too many is the safe side", () => {
    const broken = `${ROOT}/dk/acme/BrokenTest.java`;
    const reach = resolveTestSupportReach(query(ORPHAN), trees(tree({ ...TREE, [broken]: "class BrokenTest { void x( {" })));
    expect(reach(path(ORPHAN))).toEqual({ kind: "reached", tests: [broken] });
  });

  it("PTA-2: a cycle of support files that name each other terminates, and finds the test reaching it", () => {
    const left = `${FIXTURES}/Left.java`;
    const right = `${FIXTURES}/Right.java`;
    const cycleTest = `${ROOT}/dk/acme/acceptance/CycleTest.java`;
    const cycle = tree({
      [left]: "package dk.acme.testfixtures.acceptance;\n\npublic final class Left { Right right; }\n",
      [right]: "package dk.acme.testfixtures.acceptance;\n\npublic final class Right { Left left; }\n",
      [cycleTest]: "package dk.acme.acceptance;\n\nimport dk.acme.testfixtures.acceptance.Left;\n\nclass CycleTest { Left left; }\n",
    });
    const reach = resolveTestSupportReach(query(left, right), trees(cycle));
    expect(reach(path(left))).toEqual({ kind: "reached", tests: [cycleTest] });
    expect(reach(path(right))).toEqual({ kind: "reached", tests: [cycleTest] });
  });

  it("property: reach is the same whatever order the tree lists its files in", () => {
    const entries = Object.entries(TREE);
    const support = [NOC_STUB, TIMINGS, ORPHAN];
    const expected = resolveTestSupportReach(query(...support), trees(tree()));
    fc.assert(fc.property(fc.shuffledSubarray(entries, { minLength: entries.length, maxLength: entries.length }), (shuffled) => {
      const reordered = resolveTestSupportReach(query(...support), trees(tree(Object.fromEntries(shuffled))));
      for (const file of support) expect(reordered(path(file))).toEqual(expected(path(file)));
    }));
  });
});
