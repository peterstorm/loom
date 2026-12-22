/**
 * The source-text rule of New-Test Observation for C# and PowerShell (Pester):
 * which added lines declare a test, which assert, and what the lexical
 * projection keeps out of both counts.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { countAssertions, countNewTests } from "../../src/core/new-test-source-text";
import { analyzeNewTests } from "../../src/core/new-test-observation";

const patch = (path: string, ...lines: readonly string[]): string => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  "@@ -0,0 +1 @@",
  ...lines.map((line) => `+${line}`),
].join("\n");

const CSHARP = "gateway/tests/Acme.Core.Tests/BackoffPropertyTests.cs";
const PESTER = "jea/tests/Module.Tests.ps1";
const csharp = (...lines: readonly string[]) => patch(CSHARP, ...lines);
const pester = (...lines: readonly string[]) => patch(PESTER, ...lines);

describe("C# test declarations", () => {
  it.each([
    "[Fact]", "[Theory]", "[Xunit.Fact]", "[FactAttribute]", '[Fact(DisplayName = "routes")]', "[SkippableFact]",
    "[Theory, InlineData(1)]", '[Trait("kind", "fast"), Fact]', '[Trait("kind", "fast")] [Fact]', "[method: Fact]",
    "[Property]", "[Property(Arbitrary = [typeof(Samples)])]", "[Property(MaxTest = 200)] public void P(int n) {",
    "[Test]", "[TestCase(1, 2)]", "[TestCaseSource(nameof(Cases))]", "[TestMethod]", "[DataTestMethod]",
  ])("counts %s", (line) => {
    expect(countNewTests(csharp(`    ${line}`))).toMatchObject({ csharp: 1, total: 1 });
  });

  it.each([
    ["a data row", "[InlineData(-1)]"],
    ["a fixture attribute", "[TestFixture]"],
    ["a suite attribute", "[TestClass]"],
    ["a skipped test", '[Fact(Skip = "flaky")]'],
    ["an attribute argument", "[Trait(Fact, Theory)]"],
    ["an indexer", "var row = rows[Test];"],
    ["a line comment", "// [Fact]"],
    ["a doc comment", "/// <summary>[Fact]</summary>"],
    ["a block comment", "/* [Fact] */"],
    ["a string", 'var s = "; [Fact]";'],
    ["a directive", "#region [Fact]"],
  ])("does not count %s", (_shape, line) => {
    expect(countNewTests(csharp(`    ${line}`)).total).toBe(0);
  });

  it.each(["src/Acme.Core.Tests/Backoff.cs", "src/BackoffTests.cs", "src/BackoffTest.cs", "tests/Backoff.cs"])(
    "treats %s as a test source", (path) => {
      expect(countNewTests(patch(path, "[Fact]")).csharp).toBe(1);
    });

  it("counts nothing in production C#", () => {
    const production = patch("src/Acme.Core/Backoff.cs", "[Fact]", "Assert.True(ok);");
    expect(countNewTests(production).total).toBe(0);
    expect(countAssertions(production)).toBe(0);
  });
});

describe("C# assertions", () => {
  it.each([
    "Assert.Equal(TimeSpan.FromSeconds(1), Backoff.Delay(1, jitter.Value));",
    'Assert.Throws<ArgumentOutOfRangeException>("attempt", () => Backoff.Delay(attempt, 0.5));',
    "await Assert.ThrowsAsync<InvalidOperationException>(run);",
    "Assert.That(actual, Is.EqualTo(4));",
    "CollectionAssert.AreEqual(expected, actual);",
    "result.Should().Be(4);",
    "result.ShouldBe(4);",
    "sink.Verify(s => s.Publish(alert), Times.Once);",
    "sink.VerifyNoOtherCalls();",
    "sink.Received(1).Publish(alert);",
    "sink.DidNotReceive().Publish(alert);",
    "Prop.ForAll<int>(n => n == n).QuickCheckThrowOnFailure();",
    "Check.QuickThrowOnFailure(property);",
  ])("counts %s", (line) => {
    expect(countAssertions(csharp(`        ${line}`))).toBe(1);
  });

  it("counts a property method that returns its check", () => {
    expect(countAssertions(csharp(
      "[Property]",
      "public bool Reversing_twice_is_identity(int[] xs) =>",
      "    xs.Reverse().Reverse().SequenceEqual(xs);",
      "[Property(MaxTest = 50)] public Property Holds(int n) => (n == n).ToProperty();",
    ))).toBe(2);
  });

  it.each([
    ["a boolean helper", ["[Fact]", "public void Routes() { }", "private static bool IsLate(int d) => d > 1;"]],
    ["a skip", ['Assert.Skip("later");', "Assert.Ignore();", "Assert.Inconclusive();"]],
    ["a signature check", ["var ok = rsa.Verify(hash, signature);"]],
    ["a regular string", ['var s = "Assert.True(x)";']],
    ["an escaped quote", [String.raw`var s = "a \" Assert.True(x)";`]],
    ["an interpolated string", ['var s = $"{n} Assert.True(x)";']],
    ["a quote character literal", [`var q = '"'; // Assert.True(x)`]],
    ["a multi-line verbatim string", ['var s = @"C:\\', 'Assert.True(x); ""quoted"" Assert.True(y);', '";']],
    ["a multi-line raw string", ['var s = $$"""', '  "Assert.True(x)" ""', "  Assert.True(y);", '  """;']],
    ["a raw string with a longer fence", ['var s = """"', '  """ Assert.True(x);', '  """";']],
    ["a multi-line block comment", ["/* note", "Assert.True(x);", "*/"]],
  ])("does not count %s", (_shape, lines) => {
    expect(countAssertions(csharp(...lines))).toBe(0);
  });

  it("counts an assertion after each literal closes", () => {
    expect(countAssertions(csharp(
      'var s = @"C:\\"; Assert.True(a);',
      `var q = '"'; Assert.True(b);`,
      'var e = ""; Assert.True(c);',
      'var r = """x"""; Assert.True(d);',
      "/* note */ Assert.True(e);",
    ))).toBe(5);
  });
});

describe("Pester test declarations", () => {
  it.each([
    "It 'exports the functions' {",
    'It "exports the functions" {',
    "it 'exports the functions' {",
    "It -Name 'exports the functions' -Test {",
    "It 'refuses without <Missing>' -ForEach @(",
    "It 'exports' -Skip:$false {",
    "It $title {",
    "Context 'x' { It 'exports' { } }",
  ])("counts %s", (line) => {
    expect(countNewTests(pester(`    ${line}`))).toMatchObject({ powershell: 1, total: 1 });
  });

  it.each([
    ["a suite", "Describe 'It works' {"],
    ["a skipped test", "It 'exports' -Skip {"],
    ["a pending test", "It 'exports' -Pending {"],
    ["a helper named It", "function It {"],
    ["a hashtable key", "$row = @{ It = 1 }"],
    ["a command argument", "Write-Host It works"],
    ["a line comment", "# It 'x' {"],
    ["a block comment", "<# ; It 'x' { #>"],
    ["a string", "$s = \"; It 'x' {\""],
  ])("does not count %s", (_shape, line) => {
    expect(countNewTests(pester(`    ${line}`)).total).toBe(0);
  });

  it.each(["src/Module.Tests.ps1", "src/module.tests.ps1", "tests/Module.ps1", "tests/Support.psm1"])(
    "treats %s as a test source", (path) => {
      expect(countNewTests(patch(path, "It 'x' {")).powershell).toBe(1);
    });

  it("counts nothing in a production module", () => {
    expect(countNewTests(patch("jea/ReclawDiag/ReclawDiag.psm1", "It 'x' {")).total).toBe(0);
  });
});

describe("Pester assertions", () => {
  it.each([
    "Get-RcSample | Should -Be 'from Private'",
    "{ Import-Module $copy } | Should -Throw '*Get-RcSample*'",
    "| Should -BeNullOrEmpty",
    "Should -Invoke Get-Date -Times 1",
    "$actual | Should-Be 4",
    "$actual | should be 4",
    "Assert-MockCalled Get-Date -Times 1",
    "Assert-VerifiableMock",
    "$path = 'C:\\'; $path | Should -Be 'C:\\'",
    "$n#x | Should -Be 1",
  ])("counts %s", (line) => {
    expect(countAssertions(pester(`        ${line}`))).toBe(1);
  });

  it.each([
    ["a line comment", ["# $x | Should -Be 1", "Get-Date # | Should -Be 1"]],
    ["a multi-line block comment", ["<#", "$x | Should -Be 1", "#>"]],
    ["a title", ["It 'x | Should -Be 1' { }"]],
    ["a doubled quote", ["$s = 'it''s | Should -Be 1'"]],
    ["a backtick-escaped quote", ['$s = "a `" | Should -Be 1"']],
    ["a string over lines", ['$s = "a', "$x | Should -Be 1", '"']],
    ["an expandable here-string", ['$s = @"', "it's \" quoted", "$x | Should -Be 1", '"@']],
    ["a literal here-string", ["$s = @'", "  '@ is not a terminator here", "$x | Should -Be 1", "'@"]],
    ["a helper definition", ["function Should-BeSample {", "function Assert-Sample {"]],
  ])("does not count %s", (_shape, lines) => {
    expect(countAssertions(pester(...lines))).toBe(0);
  });

  it("counts an assertion after each literal closes", () => {
    expect(countAssertions(pester(
      "<# note #> $x | Should -Be 1",
      "$s = @'", "text", "'@ | Should -Be 'text'",
      '"a `" b" | Should -Be 2',
      '`"x | Should -Be 3',
    ))).toBe(4);
  });
});

describe("the verdict over C# and Pester", () => {
  it("observes the new tests of an xUnit and FsCheck file", () => {
    const evidence = analyzeNewTests(csharp(
      "[Property(Arbitrary = [typeof(Samples)])]",
      "public void Never_over_the_ceiling(Jitter jitter) =>",
      "    Assert.InRange(Backoff.Delay(1, jitter.Value), One, Ceiling);",
      "[Theory]", "[InlineData(0)]",
      "public void Below_one_is_a_defect(int attempt) =>",
      '    Assert.Throws<ArgumentOutOfRangeException>("attempt", () => Backoff.Delay(attempt, 0.5));',
    ), true);
    expect(evidence).toMatchObject({ written: true, evidence: "2 new test methods, 2 assertions (csharp: 2 test attributes)" });
  });

  it("observes a Pester file, and refuses its empty stub", () => {
    expect(analyzeNewTests(pester("It 'exports' {", "    Get-RcSample | Should -Be 'x'", "}"), true))
      .toMatchObject({ written: true, evidence: "1 new test methods, 1 assertions (powershell: 1 It)" });
    expect(analyzeNewTests(pester("It 'exports' { }"), true)).toMatchObject({ written: false });
  });
});

describe("text inside a literal or comment is never evidence", () => {
  const evidenceLine = fc.constantFrom("[Fact]", "Assert.True(x);", "It 'x' {", "$x | Should -Be 1", "plain text", "");
  const body = fc.array(evidenceLine, { maxLength: 8 });

  it.each([
    ["C# block comment", CSHARP, "/*", "*/"],
    ["C# verbatim string", CSHARP, 'var s = @"', '";'],
    ["C# raw string", CSHARP, 'var s = """', '""";'],
    ["PowerShell block comment", PESTER, "<#", "#>"],
    ["PowerShell expandable here-string", PESTER, '$s = @"', '"@'],
    ["PowerShell literal here-string", PESTER, "$s = @'", "'@"],
  ])("%s", (_shape, path, open, close) => {
    fc.assert(fc.property(body, (lines) => {
      const diff = patch(path, open, ...lines, close);
      expect(countNewTests(diff).total).toBe(0);
      expect(countAssertions(diff)).toBe(0);
      // The literal closes: the next line is code again.
      const assertion = path === CSHARP ? "Assert.True(x);" : "$x | Should -Be 1";
      expect(countAssertions(patch(path, open, ...lines, close, assertion))).toBe(1);
    }));
  });
});
