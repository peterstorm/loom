import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  addedJvmAnnotationNames,
  countAssertions,
  countNewTests,
  countUnattributableDiffFiles,
  createdDiffFiles,
  JVM_TEST_ANNOTATIONS,
  modifiedDiffFiles,
  testDefiningJvmAnnotations,
  type JvmAnnotationSource,
} from "../../src/core/new-test-source-text";

/**
 * Wrap added lines in the exact patch shape Git emits: one `diff --git` entry,
 * its `---`/`+++` prelude, and one hunk.
 *
 * Evidence is path-bound, so a bare `+line` is not a shape Git produces and is
 * deliberately not counted. Fixtures use this instead of loose `+line` arrays so
 * every fixture states which path its lines are attributed to.
 */
const patch = (path: string, ...lines: string[]): string => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  "@@ -0,0 +1 @@",
  ...lines,
].join("\n");

describe("countNewTests (pure)", () => {
  it("counts Java @Test annotations", () => {
    const diff = patch(
      "ExampleTest.java",
      "+    @Test",
      "+    void shouldValidateOrder() {",
      "+    @Property",
      "+    void orderTotalInvariant() {",
      "-    @Test",
      "     void existingTest() {",
    );
    const result = countNewTests(diff);
    expect(result.java).toBe(2);
    expect(result.total).toBe(2);
  });

  it("counts TypeScript test cases but not describe-only suites", () => {
    const diff = patch(
      "example.test.ts",
      '+  it("should validate input", () => {',
      '+  test("handles edge case", () => {',
      '+  describe("validation", () => {',
      '-  it("old test", () => {',
    );
    const result = countNewTests(diff);
    expect(result.ts).toBe(2);
    expect(result.total).toBe(2);
  });

  it.each([
    "it.each(cases)('works', value => {})",
    "test.concurrent('works', async () => {})",
    "it.concurrent.each(cases)('works', value => {})",
  ])("counts parameterized/concurrent TypeScript declaration: %s", (declaration) => {
    expect(countNewTests(patch("example.test.ts", `+${declaration}`)).ts).toBe(1);
  });

  it("counts Python test functions and methods, not their collection class", () => {
    const diff = patch(
      "tests/test_validation.py",
      "+def test_validates_input():",
      "+class TestValidation:",
      "+    def test_edge_case(self):",
      "-def test_old():",
    );
    const result = countNewTests(diff);
    expect(result.python).toBe(2);
    expect(result.total).toBe(2);
  });

  it("does not count TypeScript helpers named test as runner invocations", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1,2 @@",
      "+export function test(value: string) { return value; }",
      "+class Helper { test(value: string) { return value; } }",
      "+expect(test('helper')).toBe('helper');",
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(0);
    expect(countAssertions(diff)).toBe(1);
  });

  it.each([
    ["a string title", ['+  test(', '+    "FR-001: refuses before any network call",', "+    async () => {"]],
    ["a template title", ["+  it.concurrent(", "+    `CT-2 acquisition (${model})`,", "+    () => {"]],
    ["a title after a blank and a comment line", ["+  test(", "+", "+    // FR-028: one decision per gate", "+    'records one approval',", "+    () => {"]],
    ["a test.each table call", ["+  test.each(rows)(", '+    "case %s",', "+    (row) => {"]],
  ])("counts a runner call whose title opens the next line: %s", (_shape, lines) => {
    const diff = patch("example.test.ts", ...lines, "+      expect(result).toBe(true);", "+    },", "+  );");

    expect(countNewTests(diff).ts).toBe(1);
  });

  it("counts each formatter-wrapped call once beside one-line calls", () => {
    const diff = patch(
      "example.test.ts",
      '+  test("one line", () => {});',
      "+  test(",
      '+    "wrapped",',
      "+    () => {},",
      "+  );",
    );

    expect(countNewTests(diff).ts).toBe(2);
  });

  it.each([
    ["a multiline method signature", "example.test.ts", ["+class Helper {", "+  test(", "+    value: string,", "+  ): void {}", "+}"]],
    ["a title held in a variable", "example.test.ts", ["+  test(", "+    title,", "+    () => {},", "+  );"]],
    ["an open call with no further line", "example.test.ts", ["+  test("]],
    ["an open call in a non-test source", "src/production.ts", ["+  test(", '+    "title",', "+    () => {},", "+  );"]],
  ])("does not count %s as a runner call", (_shape, path, lines) => {
    expect(countNewTests(patch(path, ...lines)).ts).toBe(0);
  });

  it("does not carry an open call across a file boundary", () => {
    const diff = [
      patch("first.test.ts", "+  test("),
      patch("second.test.ts", '+  , "continuation in another file"'),
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(0);
  });

  it.each([
    ["a hunk header", ["+  test(", "@@ -40,0 +41,1 @@", '+  , "continuation in a later hunk"']],
    ["an unchanged context line", ["+  test(", '   "an unchanged title",', '+  , "continuation after context"']],
  ])("does not carry an open call across %s", (_boundary, lines) => {
    expect(countNewTests(patch("example.test.ts", ...lines)).ts).toBe(0);
  });

  it("carries an open call over a removed line, which is not in the postimage", () => {
    const diff = patch("example.test.ts", "+  test(", '-    "old title",', '+    "new title",', "+    () => {},", "+  );");

    expect(countNewTests(diff).ts).toBe(1);
  });

  it("does not count a Python test collection class without test methods", () => {
    const diff = [
      "diff --git a/tests/test_support.py b/tests/test_support.py",
      "--- a/tests/test_support.py",
      "+++ b/tests/test_support.py",
      "@@ -0,0 +1,3 @@",
      "+class TestSupport:",
      "+    def helper(self):",
      "+        assert self is not None",
    ].join("\n");

    expect(countNewTests(diff).python).toBe(0);
    expect(countAssertions(diff)).toBe(1);
  });

  it("counts executable Rust tests", () => {
    const diff = [
      "diff --git a/tests/evidence.rs b/tests/evidence.rs",
      "--- a/tests/evidence.rs",
      "+++ b/tests/evidence.rs",
      "@@ -0,0 +1,4 @@",
      "+#[test]",
      "+fn proves_behavior() {",
      "+  assert_eq!(actual, expected);",
      "+}",
    ].join("\n");

    expect(countNewTests(diff).rust).toBe(1);
    expect(countAssertions(diff)).toBe(1);
  });

  it("counts Rust tests colocated in ordinary source files", () => {
    const diff = [
      "diff --git a/src/lib.rs b/src/lib.rs",
      "--- a/src/lib.rs",
      "+++ b/src/lib.rs",
      "@@ -0,0 +1,3 @@",
      "+#[test]",
      "+fn proves_behavior() { assert_eq!(actual, expected); }",
    ].join("\n");

    expect(countNewTests(diff).rust).toBe(1);
    expect(countAssertions(diff)).toBe(1);
  });

  it("returns zeros for no tests", () => {
    const result = countNewTests(patch("example.test.ts", "+const x = 42;", "+function doStuff() {}"));
    expect(result.total).toBe(0);
  });

  it("handles mixed languages", () => {
    const diff = [
      patch("ExampleTest.java", "+    @Test"),
      patch("example.test.ts", '+  it("foo", () => {'),
      patch("tests/test_evidence.py", "+def test_bar():"),
    ].join("\n");
    const result = countNewTests(diff);
    expect(result.java).toBe(1);
    expect(result.ts).toBe(1);
    expect(result.python).toBe(1);
    expect(result.total).toBe(3);
  });


  it("refuses a +++ b/ header forged inside hunk content", () => {
    // A source line whose text is `++ b/fake.test.ts` is rendered by Git as
    // `+++ b/fake.test.ts`. Reading it as a path boundary let two lines in any
    // non-test file claim a test-source language and fabricate new-test proof.
    const diff = [
      "diff --git a/src/helper.py b/src/helper.py",
      "--- a/src/helper.py",
      "+++ b/src/helper.py",
      "@@ -1 +1,3 @@",
      " x",
      "++ b/fake.test.ts",
      '+it("pwned", () => expect(1).toBe(1));',
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("refuses a forged prelude for an entry that never began", () => {
    const diff = [
      "diff --git a/src/helper.py b/src/helper.py",
      "--- a/src/helper.py",
      "+++ b/src/helper.py",
      "@@ -1 +1,2 @@",
      " x",
      "+x",
      "+++ b/fake.test.ts",
      "+it('pwned', () => {});",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
  });

  it("refuses additions with no Git path boundary at all", () => {
    const diff = '+it("unattributed", () => expect(1).toBe(1));';

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("counts a C-quoted non-UTF-8 path as unattributable instead of silently dropping its lines", () => {
    // Git C-quotes non-ASCII/control filenames with octal escapes; a path
    // whose decoded bytes are not valid UTF-8 refuses the fatal decode and its
    // entry becomes invalid. The added lines are dropped (fail-closed: nothing
    // is fabricated), and the unattributable count names the projection gap so
    // the evidence reason can distinguish "no test declarations found" from
    // "test evidence could not be projected".
    const diff = [
      'diff --git "a/tests/caf\\377.test.ts" "b/tests/caf\\377.test.ts"',
      '--- "a/tests/caf\\377.test.ts"',
      '+++ "b/tests/caf\\377.test.ts"',
      "@@ -0,0 +1 @@",
      '+it("unprojectable", () => expect(1).toBe(1));',
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
    expect(countUnattributableDiffFiles(diff)).toBe(1);
  });

  it("keeps the unattributable count at zero for attributable and /dev/null entries", () => {
    expect(countUnattributableDiffFiles(patch("example.test.ts", '+it("counted", () => {});'))).toBe(0);
    const deletion = [
      "diff --git a/gone.ts b/gone.ts",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-const gone = true;",
    ].join("\n");
    expect(countUnattributableDiffFiles(deletion)).toBe(0);
  });
});

describe("countAssertions (pure)", () => {
  it("counts Java assertions", () => {
    expect(countAssertions(patch(
      "ExampleTest.java",
      "+    assertThat(result).isEqualTo(expected);",
      "+    assertThrows(Exception.class, () -> run());",
      "+    verify(mock).someMethod();",
    ))).toBe(3);
  });

  it("counts TypeScript assertions", () => {
    expect(countAssertions(patch(
      "example.test.ts",
      "+    expect(result).toBe(42);",
      "+    expect(fn).toThrow();",
      "+    expect(arr).toEqual([1, 2]);",
    ))).toBe(3);
  });

  it("counts Python assertions", () => {
    expect(countAssertions(patch(
      "tests/test_evidence.py",
      "+    assert result == 42",
      "+    assertIn('key', data)",
    ))).toBe(2);
  });

  it("ignores removed lines", () => {
    const diff = patch(
      "example.test.ts",
      "-    expect(old).toBe(true);",
      "+    const x = 1;",
    );
    expect(countAssertions(diff)).toBe(0);
  });

  it("does not launder empty tests through matcher text in titles or comments", () => {
    const diff = patch(
      "example.test.ts",
      '+  it("uses toBe and expect(", () => {});',
      "+  // expect(value).toEqual(true)",
      "+  /* assertThat(value).isTrue();",
      "+     pytest.raises(ExpectedError) */",
      "+  const note = `toThrow and .should.`;",
    );

    expect(countNewTests(diff).ts).toBe(1);
    expect(countAssertions(diff)).toBe(0);
  });

  it.each([
    ["Python triple-quoted string", "tests/test_evidence.py", "'''"],
    ["Java text block", "ExampleTest.java", '"""'],
  ])("does not count assertion text inside a %s", (_name, path, delimiter) => {
    const assertion = path.endsWith(".py")
      ? "+    assert result == 42"
      : "+    assertThat(result).isEqualTo(42);";
    const diff = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,8 +1,9 @@",
      ` ${delimiter}`,
      " context one",
      " context two",
      " context three",
      " context four",
      assertion,
      ` ${delimiter}`,
      path.endsWith(".py") ? "+def test_empty(): pass" : "+@Test void empty() {}",
    ].join("\n");

    expect(countNewTests(diff).python + countNewTests(diff).java).toBe(1);
    expect(countAssertions(diff)).toBe(0);
  });

  it("counts top-level TypeScript test declarations in a bound test source", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1 @@",
      "+test('works', () => {});",
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(1);
  });

  it("rejects quoted or malformed Git paths instead of granting headerless compatibility", () => {
    const diff = [
      'diff --git "a/src/prod\\"uction.ts" "b/src/prod\\"uction.ts"',
      '--- "a/src/prod\\"uction.ts"',
      '+++ "b/src/prod\\"uction.ts"',
      "@@ -0,0 +1,2 @@",
      "+test(fake);",
      "+expect(fake);",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects executable-looking additions in a bound non-test TypeScript source", () => {
    const diff = [
      "diff --git a/src/production.ts b/src/production.ts",
      "--- a/src/production.ts",
      "+++ b/src/production.ts",
      "@@ -0,0 +1,2 @@",
      "+test(fake);",
      "+expect(fake);",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects assertion-shaped prose in Markdown", () => {
    const diff = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,2 @@",
      "+This test(fake) example calls expect(fake) in prose.",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects JavaScript regex-literal contents as evidence", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1,2 @@",
      "+const pattern = / test(fake) expect(fake) \\/ [a-z/]+/gi;",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects regex contents used as control-flow statement bodies", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1,3 @@",
      "+if (enabled) /.should./.test(value);",
      "+while (ready()) /expect(fake)/.test(value);",
      "+for (; next(); ) /test(fake)/.test(value);",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects regex contents after a statement-closing brace", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1 @@",
      "+if (enabled) {} /test(fake) expect(fake)/.test(value);",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it.each([
    ["TypeScript", "example.test.ts", `const docs = "prose${String.fromCharCode(92)}`, 'test(fake) expect(fake)";'],
    ["Python", "tests/test_evidence.py", `docs = "prose${String.fromCharCode(92)}`, 'def test_fake(): assert fabricated"'],
  ])("does not expose evidence inside a %s line-continuation string", (_language, path, opener, content) => {
    const diff = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -0,0 +1,2 @@",
      `+${opener}`,
      `+${content}`,
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("rejects JSX prose returned directly from a function", () => {
    const diff = [
      "diff --git a/example.test.tsx b/example.test.tsx",
      "--- a/example.test.tsx",
      "+++ b/example.test.tsx",
      "@@ -0,0 +1,3 @@",
      "+function View() { return <div>",
      "+  test(fake) expect(fake)",
      "+</div>; }",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("retains tests after TSX generic-arrow helpers with nested and quoted constraints", () => {
    const diff = [
      "diff --git a/example.test.tsx b/example.test.tsx",
      "--- a/example.test.tsx",
      "+++ b/example.test.tsx",
      "@@ -0,0 +1,4 @@",
      "+const identity = <T,>(value: T) => value;",
      "+const nested = <T extends Record<string, Array<number>>>(value: T) => value;",
      "+const quoted = <T extends Record<'closing>token', number>>(value: T) => value;",
      "+const defaulted = <T = string,>(value: T) => value;",
      "+test('works', () => expect(defaulted(nested(quoted(identity({ value: [1] }))))).toBeDefined());",
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(1);
    expect(countAssertions(diff)).toBe(1);
  });

  it("rejects multiline TSX prose while retaining operators and brace expressions", () => {
    const text = [
      "diff --git a/components/Panel.test.tsx b/components/Panel.test.tsx",
      "--- a/components/Panel.test.tsx",
      "+++ b/components/Panel.test.tsx",
      "@@ -1 +1,5 @@",
      "+const prose = <div>",
      "+  it(fake) expect(fake)",
      "+</div>;",
    ].join("\n");
    const expression = [
      "diff --git a/components/Panel.test.tsx b/components/Panel.test.tsx",
      "--- a/components/Panel.test.tsx",
      "+++ b/components/Panel.test.tsx",
      "@@ -1 +1,3 @@",
      "+test('comparison', () => expect(value > 0).toBe(true));",
      "+const result = <Panel value={expect(actual).toBe(expected)} />;",
    ].join("\n");

    expect(countNewTests(text).total).toBe(0);
    expect(countAssertions(text)).toBe(0);
    expect(countNewTests(expression).ts).toBe(1);
    expect(countAssertions(expression)).toBe(2);
  });

  it("rejects nested JSX text while retaining its surrounding expression", () => {
    const diff = [
      "diff --git a/components/Panel.test.tsx b/components/Panel.test.tsx",
      "--- a/components/Panel.test.tsx",
      "+++ b/components/Panel.test.tsx",
      "@@ -1 +1,3 @@",
      "+const result = <div>{condition ? <span>",
      "+  expect(fabricated).toBe(true)",
      "+</span> : expect(actual).toBe(expected)}</div>;",
    ].join("\n");

    expect(countAssertions(diff)).toBe(1);
  });

  it("treats #[ as a comment in bound Python sources", () => {
    const diff = [
      "diff --git a/tests/test_evidence.py b/tests/test_evidence.py",
      "--- a/tests/test_evidence.py",
      "+++ b/tests/test_evidence.py",
      "@@ -0,0 +1 @@",
      "+#[docs] def test_fabricated(): assert fabricated",
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it.each([
    ["Python", "tests/test_evidence.py", "'''", "\\'''", "def test_fabricated():", "assert fabricated"],
    ["Java", "ExampleTest.java", '\"\"\"', '\\\"\"\"', "@Test void fabricated() {}", "assertThat(fabricated).isTrue();"],
  ])("keeps evidence inert after an escaped %s triple-quote sequence", (_language, path, delimiter, escaped, test, assertion) => {
    const diff = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -0,0 +1,5 @@",
      `+${delimiter}`,
      `+${escaped}`,
      `+${test}`,
      `+${assertion}`,
      `+${delimiter}`,
    ].join("\n");

    expect(countNewTests(diff).total).toBe(0);
    expect(countAssertions(diff)).toBe(0);
  });

  it("retains executable evidence after non-nesting TypeScript block-comment text", () => {
    const diff = [
      "diff --git a/example.test.ts b/example.test.ts",
      "--- a/example.test.ts",
      "+++ b/example.test.ts",
      "@@ -0,0 +1,2 @@",
      "+/* outer /* text */",
      "+test('works', () => expect(value).toBe(true));",
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(1);
    expect(countAssertions(diff)).toBe(1);
  });

  it("closes JSX attribute quotes even when preceded by a backslash", () => {
    const diff = [
      "diff --git a/example.test.tsx b/example.test.tsx",
      "--- a/example.test.tsx",
      "+++ b/example.test.tsx",
      "@@ -0,0 +1,2 @@",
      "+const view = <div title=\"ends\\\\\">text</div>;",
      "+test('works', () => expect(value).toBe(true));",
    ].join("\n");

    expect(countNewTests(diff).ts).toBe(1);
    expect(countAssertions(diff)).toBe(1);
  });

  it("rejects multiline Rust ordinary and byte-string contents as evidence", () => {
    for (const prefix of ["", "b"]) {
      const diff = [
        "diff --git a/tests/evidence.rs b/tests/evidence.rs",
        "--- a/tests/evidence.rs",
        "+++ b/tests/evidence.rs",
        "@@ -0,0 +1,4 @@",
        `+let docs = ${prefix}\"`,
        "+#[test]",
        "+assert_eq!(fabricated, true);",
        "+\";",
      ].join("\n");

      expect(countNewTests(diff).total).toBe(0);
      expect(countAssertions(diff)).toBe(0);
    }
  });

  it("rejects Rust raw-string and nested-comment contents as evidence", () => {
    const rawString = [
      "diff --git a/tests/evidence.rs b/tests/evidence.rs",
      "--- a/tests/evidence.rs",
      "+++ b/tests/evidence.rs",
      "@@ -1 +1,5 @@",
      "+let docs = r###\"",
      "+#[test]",
      "+assert!(fabricated);",
      "+\"###;",
    ].join("\n");
    const nestedComment = [
      "diff --git a/tests/evidence.rs b/tests/evidence.rs",
      "--- a/tests/evidence.rs",
      "+++ b/tests/evidence.rs",
      "@@ -1 +1,6 @@",
      "+/* outer",
      "+   /* nested */",
      "+   #[test]",
      "+   assert_eq!(fabricated, true);",
      "+*/",
    ].join("\n");

    expect(countNewTests(rawString).total).toBe(0);
    expect(countAssertions(rawString)).toBe(0);
    expect(countNewTests(nestedComment).total).toBe(0);
    expect(countAssertions(nestedComment)).toBe(0);
  });

  it("resets multiline literal state at each file boundary", () => {
    const diff = [
      "diff --git a/first.py b/first.py",
      "--- a/first.py",
      "+++ b/first.py",
      "@@ -1 +1 @@",
      "+'''",
      "diff --git a/second.test.ts b/second.test.ts",
      "--- a/second.test.ts",
      "+++ b/second.test.ts",
      "@@ -1 +1 @@",
      "+expect(result).toBe(true);",
    ].join("\n");

    expect(countAssertions(diff)).toBe(1);
  });

  it("does not let removed lexical state hide an added assertion", () => {
    const diff = patch(
      "example.test.ts",
      "-  /* deleted unterminated comment",
      "+  expect(result).toBe(true);",
    );

    expect(countAssertions(diff)).toBe(1);
  });

  it("still counts executable assertions containing string arguments", () => {
    const diff = [
      patch("example.test.ts", '+  expect(message).toBe("toEqual in a value");'),
      patch("tests/test_evidence.py", "+  assert reason == 'expect(fake)'"),
    ].join("\n");

    expect(countAssertions(diff)).toBe(2);
  });
});

describe("the source-text fallback covers every test-defining declaration (loom#281)", () => {
  const JAVA = "src/test/java/dk/acme/alert/AlertWindowTest.java";

  it.each([
    "@Test", "@Property", "@Example", "@ParameterizedTest", "@RepeatedTest(3)", "@TestFactory", "@TestTemplate",
    "@net.jqwik.api.Example", "@org.junit.jupiter.api.RepeatedTest(value = 5, name = \"{displayName} {currentRepetition}\")",
    "@CartesianTest", "@FuzzTest", "@ArchTest",
  ])("counts a Java method declared by %s", (annotation) => {
    expect(countNewTests(patch(JAVA, `+    ${annotation}`, "+    void fourSecondsFromFiveIsEarly() {")).java).toBe(1);
  });

  it("counts T57's jqwik @Example cases", () => {
    const diff = patch(
      JAVA,
      "+    @Example",
      "+    void oneSecondAfterTheWindowIsLate() {",
      "+        assertThat(window.classify(Duration.ofMillis(1_000_4))).isEqualTo(LATE);",
      "+    }",
      "+    @Example",
      "+    void fourSecondsFromFiveIsEarly() {",
      "+        assertThat(window.classify(Duration.ofMillis(5_000_1))).isEqualTo(EARLY);",
      "+    }",
    );
    expect(countNewTests(diff)).toMatchObject({ java: 2, total: 2 });
    expect(countAssertions(diff)).toBe(2);
  });

  it("counts a custom annotation only when the caller's annotation set holds it", () => {
    const diff = patch(JAVA, "+    @FastTest", "+    void routesByTenant() {");
    expect(countNewTests(diff).java).toBe(0);
    expect(countNewTests(diff, new Set(["Test", "FastTest"])).java).toBe(1);
  });

  it("reads no annotation out of a string, a comment or an annotation-type declaration name", () => {
    const diff = patch(
      JAVA,
      '+    String label = "@Example";',
      "+    // @RepeatedTest(3) would repeat it",
      "+    /* @TestFactory */",
      "+    public @interface Example {}",
      "+    @ExampleProvider",
      "+    @Tested",
    );
    expect(countNewTests(diff).java).toBe(0);
  });

  it("names every annotation an added Java test line carries, for the meta-annotation lookup", () => {
    const diff = [
      patch(JAVA, "+    @FastTest @DisplayName(\"routes\")", '+    String s = "@Hidden";', "-    @Removed"),
      patch("src/main/java/dk/acme/Router.java", "+    @Service"),
    ].join("\n");
    expect([...addedJvmAnnotationNames(diff)].sort()).toEqual(["DisplayName", "FastTest"]);
  });

  it.each([
    "#[test]", "#[tokio::test]", "#[tokio::test(flavor = \"multi_thread\")]", "#[async_std::test]",
    "#[test_log::test]", "#[rstest]", "#[test_case(1, 2 ; \"one and two\")]", "#[quickcheck]", "#[wasm_bindgen_test]",
  ])("counts a Rust test declared by %s", (attribute) => {
    expect(countNewTests(patch("src/window.rs", `+    ${attribute}`, "+    fn rejects_late_alerts() {")).rust).toBe(1);
  });

  it("does not count Rust attributes that declare no test", () => {
    expect(countNewTests(patch("src/window.rs", "+#[cfg(test)]", "+#[should_panic]", "+#[derive(Debug)]")).rust).toBe(0);
  });

  it.each([
    'it.only("routes", () => {});',
    'test.fails("rejects", () => {});',
    'test.sequential("orders", () => {});',
    'test.prop([fc.nat()])("never negative", (n) => {});',
    'it.for([1, 2])("handles %i", (n) => {});',
  ])("counts a TypeScript runner call with a modifier: %s", (line) => {
    expect(countNewTests(patch("src/window.test.ts", `+${line}`)).ts).toBe(1);
  });

  const LUA = "tests/core/window_spec.lua";

  it.each([
    'it("rejects late alerts", function()',
    "it('rejects late alerts', function()",
    "it([[rejects late alerts]], function()",
    'it(("handles %s"):format(kind), function()',
    "it(title, function()",
    'test("rejects late alerts", function()',
    'spec("rejects late alerts", function()',
    'T["rejects late alerts"] = function()',
    'T["window"]["rejects late alerts"] = function()',
    "function test_rejects_late_alerts()",
    "function TestWindow:testRejectsLateAlerts()",
    "function TestWindow.test_rejects_late_alerts()",
  ])("counts a Lua test declared by %s", (line) => {
    expect(countNewTests(patch(LUA, `+  ${line}`))).toMatchObject({ lua: 1, total: 1 });
  });

  it("counts each Lua runner call on a line, and one whose title opens the next line", () => {
    expect(countNewTests(patch(
      LUA,
      '+  it("a", function() eq(1, 1) end) it("b", function() eq(2, 2) end)',
      "+  it(",
      '+    "wrapped title",',
      "+    function() end",
      "+  )",
    )).lua).toBe(3);
  });

  it.each([
    ["a skipped test", 'pending("later", function() end)'],
    ["a suite", 'describe("window", function()'],
    ["the runner's own definition", "function _G.it(name, fn)"],
    ["a local helper named it", "local function it(name, fn) end"],
    ["a method call named it", 'runner.it("x", function() end)'],
    ["a self call named test", 'self:test("x")'],
    ["a local luaunit-shaped function", "local function test_helper() end"],
    ["a non-test function on a suite", "function TestWindow:setUp()"],
    ["an ordinary table field", 'helpers["fixture"] = load_fixture()'],
    ["a call in a comment", '-- it("x", function() end)'],
    ["a call in a long comment", '--[[ it("x", function() end) ]]'],
    ["a call in a string", 'local s = "it(x, function() end)"'],
    ["a call in a long string", 'local s = [==[ it("x", function() end) ]==]'],
  ])("does not count %s as a Lua test", (_shape, line) => {
    expect(countNewTests(patch(LUA, `+  ${line}`)).lua).toBe(0);
  });

  it("does not count Lua runner calls outside a test source", () => {
    expect(countNewTests(patch("lua/lookout/core/window.lua", '+  it("x", function() end)')).total).toBe(0);
  });

  it("observes a Lua acceptance spec's new tests and assertions together", () => {
    const diff = patch(
      "tests/acceptance/overlay_spec.lua",
      '+describe("CT-2: Overlay", function()',
      '+  it("AS-001: marks a line a PR changes", function()',
      "+    local world = overlay_world.new()",
      "+    eq({ kind = \"exact\" }, world:mark(12))",
      "+  end)",
      "+end)",
    );
    expect(countNewTests(diff)).toMatchObject({ lua: 1, total: 1 });
    expect(countAssertions(diff)).toBe(1);
  });
});

describe("assertions the stub guard recognises (loom#281)", () => {
  const JAVA = "src/test/java/dk/acme/alert/AlertWindowTest.java";

  it.each([
    "assertTrue(window.isOpen());",
    "assertFalse(window.isOpen());",
    "Assertions.assertNull(result);",
    "assertAll(() -> assertEquals(1, x));",
    "assertThatThrownBy(() -> window.close()).isInstanceOf(IllegalStateException.class);",
    "assertThatCode(() -> window.close()).doesNotThrowAnyException();",
    "verifyNoInteractions(sink);",
    "then(sink).should().publish(alert);",
    "fail(\"unreachable\");",
    "assert window.isOpen() : \"open\";",
  ])("counts the Java assertion %s", (line) => {
    expect(countAssertions(patch(JAVA, `+        ${line}`))).toBe(1);
  });

  it("counts a jqwik property or example that returns its check as a boolean", () => {
    expect(countAssertions(patch(
      JAVA,
      "+    @Property(tries = 200)",
      "+    boolean reversingTwiceIsIdentity(@ForAll List<Integer> xs) {",
      "+        return reverse(reverse(xs)).equals(xs);",
      "+    }",
      "+    @Example Boolean emptyWindowIsClosed() {",
    ))).toBe(2);
  });

  it("does not count a boolean helper no jqwik annotation declares", () => {
    expect(countAssertions(patch(
      JAVA,
      "+    @Test",
      "+    void routes() {",
      "+    }",
      "+    private boolean isLate(Duration d) {",
    ))).toBe(0);
  });

  it("counts TypeScript assert-style checks", () => {
    expect(countAssertions(patch(
      "src/window.test.ts",
      "+  assert.equal(result, 4);",
      "+  fc.assert(fc.property(fc.nat(), (n) => n >= 0));",
      "+  expectTypeOf(result).toEqualTypeOf<number>();",
    ))).toBe(3);
  });

  it("counts every Rust assertion macro", () => {
    expect(countAssertions(patch(
      "src/window.rs",
      "+    assert_matches!(result, Ok(_));",
      "+    prop_assert_eq!(a, b);",
    ))).toBe(2);
  });

  it.each([
    "assert(result.ok, \"expected ok\")",
    "assert.are.same({ 1, 2 }, xs)",
    "assert.is_true(window.open)",
    "assert_equal(4, n)",
    "expect.equality(4, n)",
    "MiniTest.expect.error(function() run() end)",
    "eq(4, n)",
    "t.eq(4, n)",
    "neq(4, n)",
    "truthy(window.open, \"open\")",
  ])("counts the Lua assertion %s", (line) => {
    expect(countAssertions(patch("tests/core/window_spec.lua", `+    ${line}`))).toBe(1);
  });

  it.each([
    "tests/core/window_spec.lua",
    "spec/window_spec.lua",
    "lua/window_spec.lua",
    "lua/window_test.lua",
  ])("treats %s as a Lua test source", (path) => {
    expect(countAssertions(patch(path, "+  eq(4, n)"))).toBe(1);
  });

  it("does not count Lua assertions outside a test source", () => {
    expect(countAssertions(patch("lua/lookout/core/window.lua", "+  assert(n > 0, \"positive\")"))).toBe(0);
  });

  it("does not launder an empty Lua test through comments, strings or helper definitions", () => {
    expect(countAssertions(patch(
      "tests/core/window_spec.lua",
      '+  it("eq(a, b) holds", function() end)',
      "+  -- eq(4, n)",
      "+  --[[ assert(x)",
      "+       truthy(y) ]]",
      "+  --[==[ eq(1, 1) ]] still a comment",
      "+  ]==]",
      "+  local doc = [[",
      "+    assert(x)",
      "+  ]]",
      "+  local s = 'expect.equality(1, 1)'",
      "+  local function eq(expected, actual) end",
      "+  function M.truthy(v) end",
      "+  property(100, gen, function(case) end)",
    ))).toBe(0);
  });

  it("counts Lua assertions after a long comment or long string closes on the same line", () => {
    expect(countAssertions(patch(
      "tests/core/window_spec.lua",
      "+  --[[ note ]] eq(4, n)",
      "+  local s = [==[ ]] ]==] truthy(s)",
      "+  local q = a // b; eq(q, 2)",
    ))).toBe(3);
  });
});

describe("createdDiffFiles (pure)", () => {
  it("names the files a patch creates and no file it modifies", () => {
    const created = [
      "diff --git a/src/test/java/dk/acme/AlertWindowTest.java b/src/test/java/dk/acme/AlertWindowTest.java",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/test/java/dk/acme/AlertWindowTest.java",
      "@@ -0,0 +1 @@",
      "+class AlertWindowTest {}",
    ].join("\n");
    const deleted = [
      "diff --git a/src/Old.java b/src/Old.java",
      "deleted file mode 100644",
      "--- a/src/Old.java",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-class Old {}",
    ].join("\n");
    const diff = [created, patch("src/test/java/dk/acme/AlertRouterTest.java", "+  @Test"), deleted].join("\n");
    expect(createdDiffFiles(diff)).toEqual(["src/test/java/dk/acme/AlertWindowTest.java"]);
  });

  it("names a created file of an untracked --no-index diff", () => {
    const diff = [
      "diff --git a/src/window.test.ts b/src/window.test.ts",
      "new file mode 100644",
      "index 0000000..e69de29",
      "--- /dev/null",
      "+++ b/src/window.test.ts",
      "@@ -0,0 +1 @@",
      "+it('x', () => {});",
    ].join("\n");
    expect(createdDiffFiles(diff)).toEqual(["src/window.test.ts"]);
  });
});

describe("modifiedDiffFiles (pure, ADR-0118)", () => {
  const created = [
    "diff --git a/src/window.test.ts b/src/window.test.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/window.test.ts",
    "@@ -0,0 +1 @@",
    "+it('x', () => {});",
  ].join("\n");
  const deleted = [
    "diff --git a/src/Old.java b/src/Old.java",
    "deleted file mode 100644",
    "--- a/src/Old.java",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-class Old {}",
  ].join("\n");
  const ROUTER = "src/test/java/dk/acme/AlertRouterTest.java";

  it("names each file a patch changes in place, once, and no file it creates or deletes", () => {
    const diff = [created, patch(ROUTER, "+  @Test"), deleted, patch(ROUTER, "+  @Test")].join("\n");
    expect(modifiedDiffFiles(diff)).toEqual([ROUTER]);
  });

  it("names no file whose patch header cannot be attributed", () => {
    expect(modifiedDiffFiles(["diff --git a/x b/x", "--- a/x", "+++ c/x", "@@ -1 +1 @@", "+  @Test"].join("\n"))).toEqual([]);
  });
});

describe("the files a run decided leave the source-text count (ADR-0118)", () => {
  const ROUTER = "src/test/java/dk/acme/AlertRouterTest.java";
  const WINDOW = "src/window.test.ts";
  const diff = [
    patch(ROUTER, "+  @Test", "+  @Disabled", "+  void later() {}", "+  @Edge void edge() {}"),
    patch(WINDOW, "+it('rejects late alerts', () => {});"),
  ].join("\n");

  it("counts every attributed file when no run decided any", () => {
    expect(countNewTests(diff)).toMatchObject({ java: 1, ts: 1, total: 2 });
  });

  it("reads none of a run-decided file's added lines, neither for tests nor for annotation names", () => {
    expect(countNewTests(diff, JVM_TEST_ANNOTATIONS, new Set([ROUTER]))).toMatchObject({ java: 0, ts: 1, total: 1 });
    expect(addedJvmAnnotationNames(diff)).toEqual(new Set(["Test", "Disabled", "Edge"]));
    expect(addedJvmAnnotationNames(diff, new Set([ROUTER]))).toEqual(new Set());
  });

  it("never raises the count by deciding a file by its run", () => {
    fc.assert(fc.property(fc.subarray([ROUTER, WINDOW]), (decided) => {
      expect(countNewTests(diff, JVM_TEST_ANNOTATIONS, new Set(decided)).total).toBeLessThanOrEqual(countNewTests(diff).total);
    }));
  });
});

const source = (path: string, content: string): JvmAnnotationSource => ({ path, content });

const FAST_TEST = source("src/test/java/dk/acme/support/FastTest.java", `
package dk.acme.support;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

/** A fast unit test: {@code @Test} with the "fast" tag. */
@Target({ElementType.METHOD, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@Tag("fast")
@Test
public @interface FastTest {
}
`);

const SMOKE_TEST = source("src/test/java/dk/acme/support/SmokeTest.java", `
package dk.acme.support;

@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)
@FastTest
@interface SmokeTest {}
`);

const NOT_A_TEST = source("src/main/java/dk/acme/Audited.java", `
package dk.acme;

// @Test would make this a test annotation; it is only a comment here.
@Retention(RetentionPolicy.RUNTIME)
@Documented
public @interface Audited {
  String value() default "@Test";
}
`);

describe("testDefiningJvmAnnotations: JUnit Platform meta-annotations", () => {
  it("covers every JUnit Jupiter and jqwik test-defining annotation without any source", () => {
    for (const name of ["Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate", "Property", "Example"]) {
      expect(JVM_TEST_ANNOTATIONS.has(name)).toBe(true);
    }
    expect(testDefiningJvmAnnotations([])).toEqual(JVM_TEST_ANNOTATIONS);
  });

  it("adds a custom annotation meta-annotated with a test-defining one", () => {
    expect(testDefiningJvmAnnotations([FAST_TEST]).has("FastTest")).toBe(true);
  });

  it("follows meta-annotations transitively, in any source order", () => {
    expect(testDefiningJvmAnnotations([SMOKE_TEST, FAST_TEST]).has("SmokeTest")).toBe(true);
    expect(testDefiningJvmAnnotations([FAST_TEST, SMOKE_TEST]).has("SmokeTest")).toBe(true);
    expect(testDefiningJvmAnnotations([SMOKE_TEST]).has("SmokeTest")).toBe(false);
  });

  it("reads no annotation out of a comment or a string literal", () => {
    expect(testDefiningJvmAnnotations([NOT_A_TEST]).has("Audited")).toBe(false);
  });

  it("finds an annotation type nested in a class", () => {
    const nested = source("src/test/java/dk/acme/Suite.java", `
class Suite {
  @org.junit.jupiter.api.RepeatedTest(3)
  void unrelated() {}

  @Retention(RetentionPolicy.RUNTIME) @net.jqwik.api.Example
  @interface Case {}
}
`);
    expect(testDefiningJvmAnnotations([nested]).has("Case")).toBe(true);
    expect(testDefiningJvmAnnotations([nested]).has("unrelated")).toBe(false);
  });
});

/** A chain Chain0 ← Chain1 ← … where each is meta-annotated with the previous; Chain0 is meta-annotated with @Test. */
const chain = (length: number): JvmAnnotationSource[] =>
  Array.from({ length }, (_, index) => source(
    `src/test/java/Chain${index}.java`,
    `@Retention(RetentionPolicy.RUNTIME)\n@${index === 0 ? "Test" : `Chain${index - 1}`}\npublic @interface Chain${index} {}\n`,
  ));

describe("testDefiningJvmAnnotations — properties", () => {
  it("resolves a chain of any length in any order (order does not matter)", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 12 }).chain((length) => fc.tuple(fc.constant(length), fc.shuffledSubarray(chain(length), { minLength: length, maxLength: length }))),
      ([length, shuffled]) => {
        const resolved = testDefiningJvmAnnotations(shuffled);
        for (let index = 0; index < length; index += 1) expect(resolved.has(`Chain${index}`)).toBe(true);
      },
    ));
  });

  it("is monotone: more sources never remove a test-defining annotation", () => {
    const pool = [FAST_TEST, SMOKE_TEST, NOT_A_TEST, ...chain(4)];
    fc.assert(fc.property(fc.subarray(pool), fc.subarray(pool), (some, more) => {
      const fewer = testDefiningJvmAnnotations(some);
      const wider = testDefiningJvmAnnotations([...some, ...more]);
      for (const name of fewer) expect(wider.has(name)).toBe(true);
    }));
  });

  it("never loses the built-in annotations", () => {
    fc.assert(fc.property(fc.array(fc.string()), (texts) => {
      const resolved = testDefiningJvmAnnotations(texts.map((content, index) => source(`F${index}.java`, content)));
      for (const name of JVM_TEST_ANNOTATIONS) expect(resolved.has(name)).toBe(true);
    }));
  });
});
