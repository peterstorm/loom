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
    expect(locateCargoProject(join(root, "src/lib.rs"), { PATH: "" }).ok).toBe(false);

    const advisory = await typeDiagnosticsAdvisory(join(root, "src/lib.rs"), { cacheDir, env: { PATH: binDir } });
    expect(advisory.forModel).toContain("src/lib.rs");
    expect(advisory.forModel).toContain("1:21 E0308 mismatched types");
    expect(advisory.forOperator).toBeNull();
  });

  it("locates Maven (mvnw) and Gradle (gradlew) projects and runs stub JVM compile diagnostics end-to-end", async () => {
    const mavenRoot = scratch("loom-maven-diag-");
    const cacheDir = scratch("loom-jvm-cache-");
    writeFiles(mavenRoot, { "pom.xml": "<project/>", "src/main/java/Order.java": "class Order { int x = \"no\"; }\n" });
    makeExecutable(
      join(mavenRoot, "mvnw"),
      `printf '[ERROR] %s:[1,23] incompatible types: String cannot be converted to int\\n' "${join(mavenRoot, "src/main/java/Order.java")}"\nexit 1`,
    );

    const locatedMaven = locateJvmProject(join(mavenRoot, "src/main/java/Order.java"), { PATH: "" });
    expect(locatedMaven.ok).toBe(true);
    if (locatedMaven.ok) expect(locatedMaven.value.adapterId).toBe("jvm-maven");

    const mavenAdvisory = await typeDiagnosticsAdvisory(join(mavenRoot, "src/main/java/Order.java"), { cacheDir, env: { PATH: "" } });
    expect(mavenAdvisory.forModel).toContain("src/main/java/Order.java");
    expect(mavenAdvisory.forModel).toContain("1:23 javac incompatible types");

    const gradleRoot = scratch("loom-gradle-diag-");
    writeFiles(gradleRoot, { "build.gradle.kts": "plugins {}", "src/main/java/App.java": "class App {}\n" });
    makeExecutable(join(gradleRoot, "gradlew"), "exit 0");
    const locatedGradle = locateJvmProject(join(gradleRoot, "src/main/java/App.java"), { PATH: "" });
    expect(locatedGradle.ok).toBe(true);
    if (locatedGradle.ok) expect(locatedGradle.value.adapterId).toBe("jvm-gradle");
    expect(await typeDiagnosticsAdvisory(join(gradleRoot, "src/main/java/App.java"), { cacheDir, env: { PATH: "" } })).toEqual(NO_ADVISORY);
  });

  it("accepts a custom CompilerDiagnosticAdapter (e.g. Python pyright) through options.adapters", async () => {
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
          adapterId: "python-pyright",
          projectKey: join(root, "pyproject.toml"),
          projectDir: root,
          compilerLabel: "pyright",
          executable: "pyright",
          args: [],
          cwd: root,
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
