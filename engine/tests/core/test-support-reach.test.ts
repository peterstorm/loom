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
  resolveTestSupportReach,
  testSupportQuery,
  type JavaTestTree,
  type TestSupportQuery,
} from "../../src/core/test-support-reach";
import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../src/core/verification-manifest";
import { value } from "../fixtures/parse-result";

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

function query(...paths: string[]): TestSupportQuery {
  const found = testSupportQuery(JAVA, paths);
  if (found === null) throw new Error(`no support file among ${paths.join(", ")}`);
  return found;
}

describe("testSupportQuery", () => {
  it("names a changed fixture under src/test/java that the classification does not call a test, with its root", () => {
    expect(testSupportQuery(JAVA, [NOC_STUB, "svc/src/main/java/dk/acme/Ledger.java", HARNESS_TEST])).toMatchObject({
      support: [{ path: NOC_STUB, identity: { simpleName: "NocStub", root: { modulePrefix: "svc", sourceRoot: "test" } } }],
      roots: [ROOT],
    });
  });

  it("is null when no changed file is test support: test files, production Java, non-Java", () => {
    expect(testSupportQuery(JAVA, [HARNESS_TEST, ROUTING_IT, "svc/src/main/java/dk/acme/Ledger.java", "svc/src/test/resources/a.json"])).toBeNull();
  });

  it("is null under a classification that cannot call a .java file a test, or with none frozen", () => {
    expect(testSupportQuery(frozen([".test.ts"]), [NOC_STUB])).toBeNull();
    expect(testSupportQuery(frozen(null), [NOC_STUB])).toBeNull();
    expect(testSupportQuery(undefined, [NOC_STUB])).toBeNull();
  });

  it("lists each distinct test source root once, sorted, a root-level module included", () => {
    expect(testSupportQuery(JAVA, [NOC_STUB, "src/test/java/a/Fixture.java", HARNESS])?.roots).toEqual(["src/test/java", ROOT]);
  });
});

describe("resolveTestSupportReach", () => {
  const trees = (read: JavaTestTree) => new Map([[ROOT, read]]);

  it("loom#264: a changed fixture runs through the tests that reach it, transitively through the harness", () => {
    const reach = resolveTestSupportReach(query(NOC_STUB, TIMINGS), trees(tree()));
    expect(reach.get(NOC_STUB)).toEqual({ kind: "reached", tests: [HARNESS_TEST] });
    // A static import reaches too, and the tests are sorted.
    expect(reach.get(TIMINGS)).toEqual({ kind: "reached", tests: [HARNESS_TEST, ROUTING_IT] });
  });

  it("a support file no test reaches is unreached: it is not run at all", () => {
    expect(resolveTestSupportReach(query(ORPHAN), trees(tree())).get(ORPHAN)).toEqual({ kind: "unreached" });
  });

  it("a root the shell could not read, or did not read, leaves its support files unresolved, naming why", () => {
    expect(resolveTestSupportReach(query(NOC_STUB), trees({ kind: "unreadable", reason: "more than 5000 Java files" })).get(NOC_STUB))
      .toEqual({ kind: "unresolved", reason: "more than 5000 Java files" });
    expect(resolveTestSupportReach(query(NOC_STUB), new Map()).get(NOC_STUB))
      .toEqual({ kind: "unresolved", reason: `${ROOT} was not read` });
  });

  it("an unparseable test counts as reaching: running one test too many is the safe side", () => {
    const broken = `${ROOT}/dk/acme/BrokenTest.java`;
    const reach = resolveTestSupportReach(query(ORPHAN), trees(tree({ ...TREE, [broken]: "class BrokenTest { void x( {" })));
    expect(reach.get(ORPHAN)).toEqual({ kind: "reached", tests: [broken] });
  });

  it("property: reach is the same whatever order the tree lists its files in", () => {
    const entries = Object.entries(TREE);
    fc.assert(fc.property(fc.shuffledSubarray(entries, { minLength: entries.length, maxLength: entries.length }), (shuffled) => {
      const reordered = resolveTestSupportReach(query(NOC_STUB, TIMINGS, ORPHAN), trees(tree(Object.fromEntries(shuffled))));
      expect([...reordered]).toEqual([...resolveTestSupportReach(query(NOC_STUB, TIMINGS, ORPHAN), trees(tree()))]);
    }));
  });
});
