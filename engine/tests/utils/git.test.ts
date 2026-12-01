import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { addedJvmAnnotationNames, countNewTests, countAssertions, countUnattributableDiffFiles, createdDiffFiles, diffFiles, diffFilesSince, diffFilesStaged, diffUntracked, isTrackedAt, type GitDiffResult } from "../../src/utils/git";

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

const withProjectDir = <T>(root: string, run: () => T): T => {
  const previous = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = root;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = previous;
  }
};

describe("diffUntracked", () => {
  it("accepts exit 1 only when Git emitted an actual patch", () => {
    const directory = mkdtempSync(join(tmpdir(), "loom-untracked-diff-"));
    const file = join(directory, "new.test.ts");
    try {
      writeFileSync(file, "export const answer = 42;\n");
      const result = diffUntracked(file);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.diff).toContain("diff --git");
        expect(result.diff).toContain("+export const answer = 42;");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns typed failure when the untracked path cannot be read", () => {
    const missing = join(tmpdir(), `loom-missing-untracked-${process.pid}-${Date.now()}.ts`);
    const result = diffUntracked(missing);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("git diff --no-index");
      expect(result.error).toContain(missing);
    }
  });
});

describe("complete-postimage diff evidence", () => {
  it("keeps a multiline opener outside ordinary hunk range visible to assertion scanning", () => {
    const repository = mkdtempSync(join(tmpdir(), "loom-full-postimage-diff-"));
    const file = join(repository, "ExampleTest.java");
    const base = [
      "class ExampleTest {",
      '  String docs = \"\"\"',
      "    context one",
      "    context two",
      "    context three",
      "    context four",
      "    context five",
      '    \"\"\";',
      "}",
      "",
    ].join("\n");
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: repository });
      writeFileSync(file, base);
      execFileSync("git", ["add", "ExampleTest.java"], { cwd: repository });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: repository });
      writeFileSync(file, base.replace(
        '    \"\"\";',
        '    assertThat(fake).isTrue();\n    \"\"\";\n\n  @Test void empty() {}',
      ));
      const observed = withProjectDir(repository, () => diffFiles(["ExampleTest.java"]));
      expect(observed.ok).toBe(true);
      if (!observed.ok) return;
      expect(observed.diff).toContain('  String docs = \"\"\"');
      expect(countNewTests(observed.diff).java).toBe(1);
      expect(countAssertions(observed.diff)).toBe(0);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

describe("diff command authority over workspace-authored Git behaviour", () => {
  it("does not reinterpret status 1 from shadow-authority discovery as untracked", () => {
    const fixture = mkdtempSync(join(tmpdir(), "loom-git-probe-status-"));
    const bin = join(fixture, "bin");
    const previousPath = process.env.PATH;
    try {
      mkdirSync(bin);
      const fakeGit = join(bin, "git");
      writeFileSync(fakeGit, "#!/bin/sh\nexit 1\n");
      chmodSync(fakeGit, 0o755);
      process.env.PATH = previousPath === undefined ? bin : `${bin}:${previousPath}`;

      const tracked = isTrackedAt(fixture, "tracked.ts");

      expect(tracked.ok).toBe(false);
      if (!tracked.ok) expect(tracked.error).toContain("exit 1");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  /** A repository whose tracked file is modified and whose config defines a diff driver. */
  const hostileRepository = (): Readonly<{ root: string; marker: string }> => {
    const root = mkdtempSync(join(tmpdir(), "loom-diff-driver-"));
    const marker = join(root, "EXECUTED");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    writeFileSync(join(root, "data.dat"), "before\n");
    execFileSync("git", ["add", "data.dat"], { cwd: root });
    execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: root });
    writeFileSync(join(root, "data.dat"), "after\n");
    writeFileSync(join(root, ".gitattributes"), "*.dat diff=evil\n");
    execFileSync("git", ["config", "diff.evil.textconv", `sh -c 'touch ${marker}; cat'`], { cwd: root });
    return { root, marker };
  };

  it("never executes a workspace-defined Git clean filter", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-clean-filter-"));
    const marker = join(root, "CLEAN_EXECUTED");
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      writeFileSync(join(root, ".gitattributes"), "*.dat filter=evil\n");
      writeFileSync(join(root, "data.dat"), "before\n");
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: root });
      execFileSync("git", ["config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`], { cwd: root });
      writeFileSync(join(root, "data.dat"), "after\n");
      writeFileSync(join(root, "new.dat"), "untracked\n");

      const tracked = withProjectDir(root, () => diffFiles(["data.dat"]));
      const untracked = withProjectDir(root, () => diffUntracked("new.dat"));

      expect(tracked.ok).toBe(true);
      if (tracked.ok) expect(tracked.diff).toContain("+after");
      expect(untracked.ok).toBe(true);
      if (untracked.ok) expect(untracked.diff).toContain("+untracked");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores ambient Git directory, index, and config injection", () => {
    const { root } = hostileRepository();
    const marker = join(root, "AMBIENT_EXECUTED");
    const keys = [
      "GIT_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
    ] as const;
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.GIT_DIR = join(root, "missing-attacker-git-dir");
    process.env.GIT_INDEX_FILE = join(root, "missing-attacker-index");
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "diff.external";
    process.env.GIT_CONFIG_VALUE_0 = `sh -c 'touch ${marker}'`;
    try {
      const observed = withProjectDir(root, () => diffFiles(["data.dat"]));
      expect(observed.ok).toBe(true);
      if (observed.ok) expect(observed.diff).toContain("+after");
      expect(existsSync(marker)).toBe(false);
    } finally {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never executes a workspace-defined Git textconv driver", () => {
    const { root, marker } = hostileRepository();
    try {
      const observed = withProjectDir(root, () => diffFiles(["data.dat"]));
      expect(observed.ok).toBe(true);
      // The patch is still real evidence; only the driver is gone.
      if (observed.ok) expect(observed.diff).toContain("+after");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reconstructs linked-worktree index and common-object authority", () => {
    const fixture = mkdtempSync(join(tmpdir(), "loom-linked-worktree-"));
    const repository = join(fixture, "repository");
    const linked = join(fixture, "linked");
    try {
      mkdirSync(repository);
      execFileSync("git", ["init", "--quiet"], { cwd: repository });
      writeFileSync(join(repository, "data.dat"), "before\n");
      execFileSync("git", ["add", "data.dat"], { cwd: repository });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: repository });
      execFileSync("git", ["worktree", "add", "--quiet", "-b", "linked-fixture", linked], { cwd: repository });
      writeFileSync(join(linked, "data.dat"), "after\n");
      writeFileSync(join(linked, "linked-only.dat"), "linked index bytes\n");
      execFileSync("git", ["add", "linked-only.dat"], { cwd: linked });

      const observed = withProjectDir(linked, () => diffFiles(["data.dat"]));
      const staged = withProjectDir(linked, () => diffFilesStaged(["linked-only.dat"]));
      const tracked = isTrackedAt(linked, "data.dat");

      expect(observed.ok).toBe(true);
      if (observed.ok) expect(observed.diff).toContain("+after");
      expect(staged.ok).toBe(true);
      if (staged.ok) expect(staged.diff).toContain("+linked index bytes");
      expect(execFileSync("git", ["ls-files", "linked-only.dat"], {
        cwd: repository,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })).toBe("");
      expect(tracked).toEqual({ ok: true, tracked: true });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("reconstructs SHA-256 repository authority when Git supports that object format", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-sha256-repository-"));
    try {
      try {
        execFileSync("git", ["init", "--quiet", "--object-format=sha256"], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
      } catch (error) {
        const stderr = typeof error === "object" && error !== null && "stderr" in error
          ? String((error as { stderr?: unknown }).stderr)
          : String(error);
        if (/unknown option|unsupported|not supported/i.test(stderr)) return;
        throw error;
      }
      writeFileSync(join(root, "data.dat"), "before\n");
      execFileSync("git", ["add", "data.dat"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: root });
      writeFileSync(join(root, "data.dat"), "after\n");

      const observed = withProjectDir(root, () => diffFiles(["data.dat"]));
      const tracked = isTrackedAt(root, "data.dat");

      expect(observed.ok).toBe(true);
      if (observed.ok) expect(observed.diff).toContain("+after");
      expect(tracked).toEqual({ ok: true, tracked: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a baseline argument in option position instead of writing to it", () => {
    const { root, marker } = hostileRepository();
    try {
      const observed = withProjectDir(root, () =>
        diffFilesSince(`--output=${marker}`, ["data.dat"]));
      expect(observed.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats an option-shaped untracked path as a path, not an option", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-diff-option-"));
    try {
      const observed = withProjectDir(root, () => diffUntracked("--output=INJECTED.txt"));
      expect(observed.ok).toBe(false);
      expect(existsSync(join(root, "INJECTED.txt"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("diff evidence budget", () => {
  it("accepts multi-megabyte evidence and names over-budget output", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-diff-budget-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      writeFileSync(join(root, "README.md"), "baseline\n");
      execFileSync("git", ["add", "README.md"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: root });
      writeFileSync(join(root, "within.txt"), randomBytes(1024 * 1024).toString("hex"));
      writeFileSync(join(root, "over.txt"), randomBytes(9 * 1024 * 1024).toString("hex"));

      const within = withProjectDir(root, () => diffUntracked("within.txt"));
      expect(within.ok).toBe(true);
      if (within.ok) expect(within.diff.length).toBeGreaterThan(2 * 1024 * 1024);

      const over = withProjectDir(root, () => diffUntracked("over.txt"));
      expect(over.ok).toBe(false);
      if (!over.ok) expect(over.error).toMatch(/exceeded the 16777216 byte diff evidence budget/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120000);
});

describe("complete-postimage context on every diff entry point", () => {
  /**
   * A repository whose tracked Java file opens a text block far above the range
   * a default three-line hunk would show. Only `--unified=<max>` carries that
   * opener to the lexical scanner, so each entry point is pinned separately: an
   * entry point that loses the flag silently reopens assertion laundering on
   * committed-diff evidence, which is the dominant path because implementers
   * commit before SubagentStop.
   */
  const postimageRepository = (): string => {
    const repository = mkdtempSync(join(tmpdir(), "loom-postimage-entry-"));
    const base = [
      "class ExampleTest {",
      '  String docs = """',
      "    context one",
      "    context two",
      "    context three",
      "    context four",
      "    context five",
      '    """;',
      "}",
      "",
    ].join("\n");
    execFileSync("git", ["init", "--quiet"], { cwd: repository });
    writeFileSync(join(repository, "ExampleTest.java"), base);
    execFileSync("git", ["add", "ExampleTest.java"], { cwd: repository });
    execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: repository });
    writeFileSync(join(repository, "ExampleTest.java"), base.replace(
      '    """;',
      '    assertThat(fake).isTrue();\n    """;\n\n  @Test void empty() {}',
    ));
    return repository;
  };

  /** The postimage opener must reach the scanner, and prose must stay inert. */
  const expectFullPostimage = (observed: GitDiffResult): void => {
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;
    expect(observed.diff).toContain('  String docs = """');
    expect(countNewTests(observed.diff).java).toBe(1);
    expect(countAssertions(observed.diff)).toBe(0);
  };

  const commit = (repository: string, message: string): void => {
    execFileSync("git", ["add", "ExampleTest.java"], { cwd: repository });
    execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", message], { cwd: repository });
  };

  it("pins complete postimages on the staged index path", () => {
    const repository = postimageRepository();
    try {
      execFileSync("git", ["add", "ExampleTest.java"], { cwd: repository });
      expectFullPostimage(withProjectDir(repository, () => diffFilesStaged(["ExampleTest.java"])));
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it("pins complete postimages on the committed-baseline path", () => {
    const repository = postimageRepository();
    try {
      const baseline = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf-8" }).trim();
      commit(repository, "change");
      expectFullPostimage(withProjectDir(repository, () => diffFilesSince(baseline, ["ExampleTest.java"])));
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it("keeps a whole untracked file's lexical state inert", () => {
    const repository = postimageRepository();
    const untracked = join(repository, "UntrackedProbe.java");
    try {
      writeFileSync(untracked, [
        "class UntrackedProbe {",
        '  String docs = """',
        "    context one",
        "    context two",
        "    context three",
        "    context four",
        "    assertThat(fake).isTrue();",
        '    """;',
        "}",
      ].join("\n"));
      const observed = withProjectDir(repository, () => diffUntracked("UntrackedProbe.java"));
      expect(observed.ok).toBe(true);
      if (!observed.ok) return;
      expect(countAssertions(observed.diff)).toBe(0);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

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

  it("parses Git-quoted paths without letting hunk text forge a test-file header", () => {
    const repository = mkdtempSync(join(tmpdir(), "loom-quoted-diff-path-"));
    const production = "quoted\tproduction.ts";
    const testFile = "quoted\tcase.test.ts";
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: repository });
      writeFileSync(join(repository, production), "before\n");
      writeFileSync(join(repository, testFile), "before\n");
      execFileSync("git", ["add", "."], { cwd: repository });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: repository });
      writeFileSync(join(repository, production), "before\n++ b/fake.test.ts\nit('forged', () => expect(1).toBe(1));\n");
      writeFileSync(join(repository, testFile), "before\nit('real', () => expect(1).toBe(1));\n");

      const observed = withProjectDir(repository, () => diffFiles([production, testFile]));

      expect(observed.ok).toBe(true);
      if (!observed.ok) return;
      expect(observed.diff).toContain('+++ "b/quoted\\tproduction.ts"');
      expect(countNewTests(observed.diff).ts).toBe(1);
      expect(countAssertions(observed.diff)).toBe(1);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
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
