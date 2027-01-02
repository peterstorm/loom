/**
 * Extensible per-language compiler-diagnostic adapters in `type-diagnostics-runner.ts`
 * (loom#622): Cargo (Rust), Maven/Gradle (JVM), and custom injected adapters.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NO_ADVISORY } from "../../src/core/type-diagnostics";
import {
  locateCargoProject,
  locateJvmProject,
  typeDiagnosticsAdvisory,
  type CompilerDiagnosticAdapter,
} from "../../src/handlers/type-diagnostics-runner";

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temporary.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function makeExecutable(path: string, script: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

describe("per-language compiler diagnostic adapters (loom#622)", () => {
  it("locates Cargo.toml and runs stub cargo check JSON diagnostics end-to-end", async () => {
    const root = scratch("loom-rust-diag-");
    const cacheDir = scratch("loom-rust-cache-");
    const binDir = scratch("loom-rust-bin-");
    writeFiles(root, { "Cargo.toml": '[package]\nname = "demo"\n', "src/lib.rs": "pub fn f() -> i32 { \"bad\" }\n" });
    const fakeCargo = join(binDir, "cargo");
    const payload = JSON.stringify({
      reason: "compiler-message",
      message: {
        level: "error",
        code: { code: "E0308" },
        message: "mismatched types",
        spans: [{ file_name: "src/lib.rs", line_start: 1, column_start: 21, is_primary: true }],
      },
    });
    makeExecutable(fakeCargo, `printf '%s\\n' '${payload}'\nexit 101`);

    const located = locateCargoProject(join(root, "src/lib.rs"), { PATH: binDir });
    expect(located.ok).toBe(true);
    if (located.ok) expect(located.value.executable).toBe(fakeCargo);
    // env.CARGO takes precedence over PATH, and a directory named cargo is rejected by isExecutable.
    const dirBin = scratch("loom-dir-bin-");
    mkdirSync(join(dirBin, "cargo"));
    expect(locateCargoProject(join(root, "src/lib.rs"), { PATH: dirBin }).ok).toBe(false);
    expect(locateCargoProject(join(root, "src/lib.rs"), { PATH: "", CARGO: fakeCargo })).toMatchObject({ ok: true, value: { executable: fakeCargo } });

    const advisory = await typeDiagnosticsAdvisory(join(root, "src/lib.rs"), { cacheDir, env: { PATH: binDir } });
    expect(advisory.forModel).toContain("src/lib.rs");
    expect(advisory.forModel).toContain("1:21 E0308 mismatched types");
    expect(advisory.forOperator).toBeNull();
  });

  it("resolves Cargo workspace roots so workspace-relative rustc spans match touchedFile and forwards env to child", async () => {
    const ws = scratch("loom-rust-ws-");
    const cacheDir = scratch("loom-rust-ws-cache-");
    const binDir = scratch("loom-rust-ws-bin-");
    writeFiles(ws, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/core"]\n',
      "crates/core/Cargo.toml": '[package]\nname = "core"\n',
      "crates/core/src/lib.rs": "pub fn f() -> i32 { \"bad\" }\n",
    });
    const fakeCargo = join(binDir, "cargo");
    makeExecutable(
      fakeCargo,
      `printf '{"reason":"compiler-message","message":{"level":"error","code":{"code":"E0308"},"message":"env=%s","spans":[{"file_name":"crates/core/src/lib.rs","line_start":1,"column_start":21,"is_primary":true}]}}\\n' "$CUSTOM_CARGO_FLAG"\nexit 101`,
    );

    const touched = join(ws, "crates/core/src/lib.rs");
    const located = locateCargoProject(touched, { PATH: binDir });
    expect(located.ok).toBe(true);
    if (located.ok) {
      expect(located.value.projectDir).toBe(ws);
      expect(located.value.projectKey).toBe(join(ws, "crates/core/Cargo.toml"));
    }

    const advisory = await typeDiagnosticsAdvisory(touched, {
      cacheDir,
      env: { PATH: binDir, CUSTOM_CARGO_FLAG: "from-options-env" },
    });
    expect(advisory.forModel).toContain("crates/core/src/lib.rs");
    expect(advisory.forModel).toContain("E0308 env=from-options-env");
  });

  it("isolates diagnostic memory per member crate in a Cargo workspace so sibling edits do not wipe pre-existing baselines", async () => {
    const ws = scratch("loom-rust-ws-iso-");
    const cacheDir = scratch("loom-rust-ws-iso-cache-");
    const binDir = scratch("loom-rust-ws-iso-bin-");
    writeFiles(ws, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/a", "crates/b"]\n',
      "crates/a/Cargo.toml": '[package]\nname = "a"\n',
      "crates/a/src/lib.rs": "pub fn ok() -> i32 { 1 }\n",
      "crates/b/Cargo.toml": '[package]\nname = "b"\n',
      "crates/b/src/lib.rs": "pub fn ok() -> i32 { 2 }\n",
      "crates/b/src/other.rs": "pub fn broken() -> i32 { \"bad\" }\n",
    });
    // Fake cargo emits zero diagnostics for crate a, and a pre-existing error in crates/b/src/other.rs for crate b.
    makeExecutable(
      join(binDir, "cargo"),
      `case "$*" in *crates/b/Cargo.toml*) printf '{"reason":"compiler-message","message":{"level":"error","code":{"code":"E0308"},"message":"mismatched types","spans":[{"file_name":"crates/b/src/other.rs","line_start":1,"column_start":26,"is_primary":true}]}}\\n'; exit 101 ;; *) exit 0 ;; esac`,
    );

    const crateA = join(ws, "crates/a/src/lib.rs");
    const crateB = join(ws, "crates/b/src/lib.rs");
    let clock = 1_000_000;
    const now = () => { clock += 1_000; return clock; };

    // 1. Establish crate B's baseline with pre-existing error in crates/b/src/other.rs (cold run -> suppressed).
    expect((await typeDiagnosticsAdvisory(crateB, { cacheDir, env: { PATH: binDir }, now })).forModel).toBeNull();
    // 2. Clean edit in sibling crate A must not overwrite crate B's baseline.
    expect((await typeDiagnosticsAdvisory(crateA, { cacheDir, env: { PATH: binDir }, now })).forModel).toBeNull();
    // 3. Subsequent clean edit in crate B still suppresses crates/b/src/other.rs as pre-existing.
    expect((await typeDiagnosticsAdvisory(crateB, { cacheDir, env: { PATH: binDir }, now })).forModel).toBeNull();
  });

  it("locates Maven/Gradle wrappers or PATH fallbacks (including Groovy build.gradle and multi-module parent wrappers) and reports failing/crashing builds", async () => {
    const mavenRoot = scratch("loom-maven-diag-");
    const cacheDir = scratch("loom-jvm-cache-");
    writeFiles(mavenRoot, {
      "mvnw": "#!/bin/sh\necho non-executable\n",
      "module/pom.xml": "<project/>",
      "module/src/main/java/Order.java": "class Order { int x = \"no\"; }\n",
    });
    // Non-executable mvnw falls back to mvn on PATH.
    const binDir = scratch("loom-mvn-bin-");
    makeExecutable(
      join(binDir, "mvn"),
      `printf '[ERROR] %s:[1,23] incompatible types: String cannot be converted to int\\n[ERROR]   required: int\\n' "${join(mavenRoot, "module/src/main/java/Order.java")}"\nexit 1`,
    );
    const locatedViaPath = locateJvmProject(join(mavenRoot, "module/src/main/java/Order.java"), { PATH: binDir });
    expect(locatedViaPath.ok).toBe(true);
    if (locatedViaPath.ok) expect(locatedViaPath.value.executable).toBe(join(binDir, "mvn"));

    const mavenAdvisory = await typeDiagnosticsAdvisory(join(mavenRoot, "module/src/main/java/Order.java"), { cacheDir, env: { PATH: binDir } });
    expect(mavenAdvisory.forModel).toContain("src/main/java/Order.java");
    expect(mavenAdvisory.forModel).toContain("1:23 javac incompatible types");
    expect(mavenAdvisory.forModel).toContain("required: int");

    // Groovy build.gradle with failing plain-javac output, then a nonzero crash without diagnostics.
    const gradleRoot = scratch("loom-gradle-diag-");
    writeFiles(gradleRoot, { "build.gradle": "plugins {}", "src/main/java/App.java": "class App {}\n" });
    makeExecutable(join(gradleRoot, "gradlew"), 'printf "src/main/java/App.java:1: error: cannot find symbol\\n"\nexit 1');
    const locatedGradle = locateJvmProject(join(gradleRoot, "src/main/java/App.java"), { PATH: "" });
    expect(locatedGradle.ok).toBe(true);
    if (locatedGradle.ok) expect(locatedGradle.value.adapterId).toBe("jvm-gradle");
    const gradleFail = await typeDiagnosticsAdvisory(join(gradleRoot, "src/main/java/App.java"), { cacheDir, env: { PATH: "" } });
    expect(gradleFail.forModel).toContain("1:1 javac cannot find symbol");

    makeExecutable(join(gradleRoot, "gradlew"), 'printf "OutOfMemoryError\\n"\nexit 1');
    const gradleCrash = await typeDiagnosticsAdvisory(join(gradleRoot, "src/main/java/App.java"), { cacheDir, env: { PATH: "" } });
    expect(gradleCrash.forModel).toBeNull();
    expect(gradleCrash.forOperator).toContain("gradle compileJava exited with 1 without diagnostics: OutOfMemoryError");

    // Silent when no manifest exists.
    const empty = scratch("loom-no-manifest-");
    writeFiles(empty, { "App.java": "class App {}\n" });
    expect(await typeDiagnosticsAdvisory(join(empty, "App.java"), { cacheDir, env: { PATH: "" } })).toEqual(NO_ADVISORY);
  });

  it("accepts a custom CompilerDiagnosticAdapter (e.g. Python pyright) through options.adapters without fabricating spawn fields", async () => {
    const root = scratch("loom-py-diag-");
    const cacheDir = scratch("loom-py-cache-");
    writeFiles(root, { "pyproject.toml": "[project]\n", "app.py": "x: int = 'bad'\n" });
    const touched = join(root, "app.py");
    const pyAdapter: CompilerDiagnosticAdapter = {
      id: "python-pyright",
      matchesFile: (file) => file.endsWith(".py"),
      locateProject: () => ({
        ok: true,
        value: {
          projectKey: join(root, "pyproject.toml"),
          projectDir: root,
          compilerLabel: "pyright",
        },
      }),
      run: async () => ({
        kind: "completed",
        diagnostics: [{ file: touched, line: 1, column: 10, code: "reportAssignmentType", message: "str is not assignable to int" }],
        global: [],
      }),
    };

    const advisory = await typeDiagnosticsAdvisory(touched, { cacheDir, env: {}, adapters: [pyAdapter] });
    expect(advisory.forModel).toContain("app.py");
    expect(advisory.forModel).toContain("1:10 reportAssignmentType str is not assignable to int");
  });
});
