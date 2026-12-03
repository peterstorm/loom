import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { countAssertions, countNewTests } from "../../src/core/new-test-source-text";
import {
  ANNOTATION_SOURCE_BUDGET_BYTES,
  diffFiles,
  diffFilesSince,
  diffFilesStaged,
  diffUntracked,
  isTrackedAt,
  jvmAnnotationSourcesAt,
  resolveRepositoryRoot,
  type GitDiffResult,
} from "../../src/utils/git";
import { inspectRepositoryPath } from "../../src/utils/repository-path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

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

describe("diff evidence over Git-quoted paths", () => {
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
});

describe("jvmAnnotationSourcesAt over a real repository (ADR-0112)", () => {
  const DECLARATION = "@Retention(RUNTIME)\n@Test\npublic @interface FastTest {}\n";

  function annotationRepository(): Readonly<{ base: string; root: string }> {
    const base = mkdtempSync(join(tmpdir(), "loom-annotation-sources-"));
    const root = join(base, "repository");
    mkdirSync(join(root, "src"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    writeFileSync(join(root, "src", "FastTest.java"), DECLARATION);
    writeFileSync(join(root, ".gitignore"), "generated/\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "base"], { cwd: root });
    return { base, root };
  }

  it("reads tracked and untracked unignored declarations, and no ignored one", () => {
    const { base, root } = annotationRepository();
    try {
      writeFileSync(join(root, "src", "SmokeTest.java"), "@FastTest\n@interface SmokeTest {}\n");
      mkdirSync(join(root, "generated"));
      writeFileSync(join(root, "generated", "Generated.java"), "@Test\n@interface Generated {}\n");

      const read = jvmAnnotationSourcesAt(root);

      expect(read).toEqual({
        ok: true,
        sources: [
          { path: "src/FastTest.java", content: DECLARATION },
          { path: "src/SmokeTest.java", content: "@FastTest\n@interface SmokeTest {}\n" },
        ],
        unread: [],
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("never reads through a symlinked declaration, tracked or not, and names each one it left unread (loom#287)", () => {
    const { base, root } = annotationRepository();
    try {
      mkdirSync(join(base, "outside"));
      writeFileSync(join(base, "outside", "Outside.java"), "@Test\n@interface Outside {}\n");
      symlinkSync(join(base, "outside", "Outside.java"), join(root, "src", "Outside.java"));
      symlinkSync("../../outside/Outside.java", join(root, "src", "Tracked.java"));
      execFileSync("git", ["add", "src/Tracked.java"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "link"], { cwd: root });

      const read = jvmAnnotationSourcesAt(root);

      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.sources.map(({ path }) => path)).toEqual(["src/FastTest.java"]);
      expect(read.sources.some(({ content }) => content.includes("Outside"))).toBe(false);
      // `git grep` skips a symlink without a word, so the lookup names it.
      expect(read.unread).toEqual([
        { path: "src/Outside.java", reason: "not-a-regular-file" },
        { path: "src/Tracked.java", reason: "not-a-regular-file" },
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("leaves a declaration over the read budget unread, and names it", () => {
    const { base, root } = annotationRepository();
    try {
      const generated = "@Test\n@interface Huge {}\n" + "// padding\n".repeat(Math.ceil(ANNOTATION_SOURCE_BUDGET_BYTES / 11));
      writeFileSync(join(root, "src", "Huge.java"), generated);

      const read = jvmAnnotationSourcesAt(root);

      expect(read).toEqual({
        ok: true,
        sources: [{ path: "src/FastTest.java", content: DECLARATION }],
        unread: [{ path: "src/Huge.java", reason: "over-read-budget" }],
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // Mode 000 does not stop root, so the reproduction means nothing there.
  const runsAsRoot = process.getuid?.() === 0;

  it.skipIf(runsAsRoot)("names a tracked declaration Git cannot read as unreadable instead of skipping it silently (loom#287)", () => {
    const { base, root } = annotationRepository();
    const declaration = join(root, "src", "FastTest.java");
    try {
      writeFileSync(join(root, "src", "SmokeTest.java"), "@Test\n@interface SmokeTest {}\n");
      chmodSync(declaration, 0o000);

      const read = jvmAnnotationSourcesAt(root);

      expect(read).toEqual({
        ok: true,
        sources: [{ path: "src/SmokeTest.java", content: "@Test\n@interface SmokeTest {}\n" }],
        unread: [{ path: "src/FastTest.java", reason: "unreadable" }],
      });
    } finally {
      chmodSync(declaration, 0o644);
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(runsAsRoot)("names a tracked source below a directory Git cannot enter, and an unreadable untracked one, as unreadable", () => {
    const { base, root } = annotationRepository();
    const sealed = join(root, "sealed");
    const untracked = join(root, "src", "Untracked.java");
    try {
      mkdirSync(sealed);
      writeFileSync(join(sealed, "Sealed.java"), "@Test\n@interface Sealed {}\n");
      execFileSync("git", ["add", "sealed/Sealed.java"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "sealed"], { cwd: root });
      writeFileSync(untracked, "@Test\n@interface Untracked {}\n");
      chmodSync(untracked, 0o000);
      chmodSync(sealed, 0o000);

      const read = jvmAnnotationSourcesAt(root);

      expect(read).toEqual({
        ok: true,
        sources: [{ path: "src/FastTest.java", content: DECLARATION }],
        unread: [
          { path: "sealed/Sealed.java", reason: "unreadable" },
          { path: "src/Untracked.java", reason: "unreadable" },
        ],
      });
    } finally {
      chmodSync(sealed, 0o755);
      chmodSync(untracked, 0o644);
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("ignores a tracked Java source deleted from the worktree: Git still lists it, but there is nothing to read", () => {
    const { base, root } = annotationRepository();
    try {
      writeFileSync(join(root, "src", "SmokeTest.java"), "@Test\n@interface SmokeTest {}\n");
      execFileSync("git", ["add", "src/SmokeTest.java"], { cwd: root });
      execFileSync("git", ["-c", "user.name=Loom Test", "-c", "user.email=loom@example.test", "commit", "--quiet", "-m", "smoke"], { cwd: root });
      rmSync(join(root, "src", "FastTest.java"));
      expect(execFileSync("git", ["ls-files", "--", "*.java"], { cwd: root, encoding: "utf8" })).toContain("src/FastTest.java");

      expect(jvmAnnotationSourcesAt(root)).toEqual({
        ok: true,
        sources: [{ path: "src/SmokeTest.java", content: "@Test\n@interface SmokeTest {}\n" }],
        unread: [],
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("reads a repository that declares no annotation type (git grep exit 1) as empty, not as a failure", () => {
    const { base, root } = annotationRepository();
    try {
      rmSync(join(root, "src", "FastTest.java"));
      expect(jvmAnnotationSourcesAt(root)).toEqual({ ok: true, sources: [], unread: [] });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("returns the error arm when git grep fails with any other status", () => {
    const base = mkdtempSync(join(tmpdir(), "loom-annotation-sources-no-repo-"));
    try {
      writeFileSync(join(base, "FastTest.java"), DECLARATION);
      const read = jvmAnnotationSourcesAt(base);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.error).toMatch(/^cannot list Java annotation declarations: exit 128: /);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

/** `CLAUDE_PROJECT_DIR` is a harness-declared working directory: it is
 *  resolved once before any repository read starts from it (ADR-0116), so a
 *  project reached through a symlink passes the strict canonical-root check
 *  every repository-path reader applies. */
describe("resolveRepositoryRoot over a declared CLAUDE_PROJECT_DIR", () => {
  const scratch = (): string => canonicalTempDir("loom-project-dir-");

  it("answers the real root for a project directory reached through a symlink", () => {
    const root = scratch();
    const elsewhere = scratch();
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
      const alias = join(elsewhere, "project");
      symlinkSync(root, alias, "dir");

      withProjectDir(alias, () => {
        const resolved = resolveRepositoryRoot("symlinked project dir test");
        expect(resolved).toBe(root);
        if (resolved === undefined) throw new Error("the symlinked project dir must resolve");
        expect(inspectRepositoryPath(resolved, "src/a.ts", "declared file", { mustExist: true }).absolute)
          .toBe(join(root, "src", "a.ts"));
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("answers no root, and says why, when the declared project directory cannot be resolved", () => {
    const elsewhere = scratch();
    const missing = join(elsewhere, "missing");
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      withProjectDir(missing, () => expect(resolveRepositoryRoot("missing project dir test")).toBeUndefined());
    } finally {
      process.stderr.write = write;
      rmSync(elsewhere, { recursive: true, force: true });
    }
    expect(written.join("")).toContain(
      `loom: CLAUDE_PROJECT_DIR failed at missing project dir test (declared working directory ${missing} cannot be resolved: ENOENT: no such file or directory, realpath '${missing}')`,
    );
  });
});
