/**
 * Java structural linting via the one lazy `java-parser` seam (loom#622, ADR-0102):
 * - `max-function-lines` measures typed methods, generic methods, interface
 *   default/static methods, constructors, record compact constructors, and
 *   block-bodied lambdas instead of missing typed methods with a line heuristic.
 * - `no-io-in-pure-modules` parses Java imports through `java-syntax.ts`,
 *   catching `java.io.*`, `java.nio.file.*`, `java.nio.channels.*`, `java.nio.*`,
 *   `java.net.*`, `java.sql.*`, `javax.sql.*`, `jakarta.servlet.*`,
 *   `javax.servlet.*`, and `java.lang.ProcessBuilder`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { parseJavaFunctions, parseJavaImports } from "../../../src/core/owner-verification/java-syntax";
import { lintFile } from "../../../src/linter/index";
import {
  DEFAULT_MAX_FUNCTION_LINES_OPTIONS as DEFAULTS,
  detectFunctions,
  detectedLongFunctionKeys,
  handler as maxLinesHandler,
  type MaxFunctionLinesOptions,
} from "../../../src/linter/programmatic/max-function-lines";
import { handler as purityHandler, type PurityScope } from "../../../src/linter/programmatic/no-io-in-pure-modules";

const DEFAULT_RULES_DIR = resolve(__dirname, "../../../../lint-rules");
const cleanup: string[] = [];
afterEach(() => cleanup.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const limit = (maxLines: number): MaxFunctionLinesOptions => ({ ...DEFAULTS, maxLines });

const javaMethod = (signature: string, bodyLines: number): string => [
  "public class OrderService {",
  `  ${signature} {`,
  ...Array.from({ length: bodyLines }, (_, i) => `    int v${i} = ${i};`),
  "  }",
  "}",
].join("\n");

describe("Java max-function-lines via java-syntax.ts (loom#622)", () => {
  it("measures typed methods, generic methods, interface default/static methods, constructors, record compact constructors, and block lambdas", () => {
    const source = [
      "package com.example;",
      "import java.util.List;",
      "public class Demo {",
      "  @Deprecated",
      "  public Demo(String id) {",
      "    int a = 1;",
      "    int b = 2;",
      "  }",
      "  @Override",
      "  public <T> List<T> compute(int x) throws Exception {",
      "    Runnable r = () -> {",
      "      int c = 3;",
      "    };",
      "    return List.of();",
      "  }",
      "}",
      "interface Helper {",
      "  default void assist() {",
      "    int d = 4;",
      "  }",
      "  void abstractOnly();",
      "}",
      "record Money(long cents) {",
      "  public Money {",
      "    if (cents < 0) throw new IllegalArgumentException();",
      "  }",
      "}",
    ].join("\n");

    const spans = detectFunctions(source, "src/main/java/com/example/Demo.java");
    expect(spans).toEqual([
      { name: { kind: "named", name: "Demo" }, startLine: 5, bodyLines: 2 },
      { name: { kind: "named", name: "compute" }, startLine: 10, bodyLines: 4 },
      { name: { kind: "anonymous" }, startLine: 11, bodyLines: 1 },
      { name: { kind: "named", name: "assist" }, startLine: 18, bodyLines: 1 },
      { name: { kind: "named", name: "Money" }, startLine: 24, bodyLines: 1 },
    ]);
  });

  it("names a generic Java constructor after its simpleTypeName, measures interface static/package-private/single-line bodies, and ignores abstract methods and expression lambdas", () => {
    const source = [
      "abstract class Box<T> {",
      "  @Deprecated",
      "  public <U> Box(U value) {",
      "    int x = 1;",
      "  }",
      "  @Override",
      "  void packagePrivate() {}",
      "  abstract void unimplemented();",
      "  void usesExprLambda() {",
      "    java.util.function.Function<Integer, Integer> f = n -> n + 1;",
      "  }",
      "}",
      "interface Util {",
      "  static int identity(int n) {",
      "    return n;",
      "  }",
      "}",
    ].join("\n");

    expect(detectFunctions(source, "src/Box.java")).toEqual([
      { name: { kind: "named", name: "Box" }, startLine: 3, bodyLines: 1 },
      { name: { kind: "named", name: "packagePrivate" }, startLine: 7, bodyLines: 0 },
      { name: { kind: "named", name: "usesExprLambda" }, startLine: 9, bodyLines: 1 },
      { name: { kind: "named", name: "identity" }, startLine: 14, bodyLines: 1 },
    ]);
    expect(detectedLongFunctionKeys(source, "src/Box.java", limit(0))).toEqual([
      "src/Box.java::Box",
      "src/Box.java::usesExprLambda",
      "src/Box.java::identity",
    ]);
  });

  it("flags an over-length typed Java method that the previous line regex missed and supports baseline keys", () => {
    const content = javaMethod("public void run()", 55);
    const violations = maxLinesHandler(content, "src/main/java/com/example/OrderService.java", limit(50));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.fixHint).toContain('Function "run" is 55 lines');

    const keys = detectedLongFunctionKeys(content, "src/main/java/com/example/OrderService.java", limit(50));
    expect(keys).toEqual(["src/main/java/com/example/OrderService.java::run"]);
    expect(maxLinesHandler(content, "src/main/java/com/example/OrderService.java", { ...limit(50), baseline: keys })).toEqual([]);
  });

  it("falls back without throwing on an incomplete Java file with syntax errors", () => {
    const broken = [
      "public class Broken {",
      "  public Broken() {",
      ...Array.from({ length: 12 }, (_, i) => `    int x${i} = ${i};`),
      "  }",
      "  public void incomplete( {",
    ].join("\n");
    expect(parseJavaFunctions(broken).ok).toBe(false);
    expect(() => detectFunctions(broken, "src/Broken.java")).not.toThrow();
    expect(detectFunctions(broken, "src/Broken.java")).toEqual([
      { name: { kind: "named", name: "Broken" }, startLine: 2, bodyLines: 12 },
    ]);
  });

  it("property: any typed Java method with N statement lines measures exactly N bodyLines", () => {
    const ident = fc.stringMatching(/^[a-z][a-zA-Z0-9]{1,12}$/);
    const returnType = fc.constantFrom("void", "int", "String", "List<String>", "boolean");
    fc.assert(fc.property(ident, returnType, fc.integer({ min: 0, max: 30 }), (name, ret, count) => {
      const spans = detectFunctions(javaMethod(`public ${ret} ${name}()`, count), "src/Sample.java");
      expect(spans).toEqual([{ name: { kind: "named", name }, startLine: 2, bodyLines: count }]);
    }), { numRuns: 40 });
  });
});

describe("Java no-io-in-pure-modules via java-syntax.ts (loom#622)", () => {
  const scope: PurityScope = {
    pureModules: ["src/main/java/com/example/domain/"],
    impureModules: [{ path: "src/main/java/com/example/domain/FileGateway.java", reason: "reads files on disk" }],
  };
  const domainFile = "src/main/java/com/example/domain/Order.java";

  it.each([
    ["import java.io.File;", "java.io.File"],
    ["import java.io.*;", "java.io.*"],
    ["import java.nio.file.Files;", "java.nio.file.Files"],
    ["import java.nio.file.*;", "java.nio.file.*"],
    ["import static java.nio.file.Files.readString;", "java.nio.file.Files.readString"],
    ["import java.nio.channels.SocketChannel;", "java.nio.channels.SocketChannel"],
    ["import java.nio.*;", "java.nio.*"],
    ["import java.net.URL;", "java.net.URL"],
    ["import java.net.http.HttpClient;", "java.net.http.HttpClient"],
    ["import java.sql.Connection;", "java.sql.Connection"],
    ["import javax.sql.DataSource;", "javax.sql.DataSource"],
    ["import jakarta.servlet.http.HttpServletRequest;", "jakarta.servlet.http.HttpServletRequest"],
    ["import javax.servlet.ServletException;", "javax.servlet.ServletException"],
    ["import java.lang.ProcessBuilder;", "java.lang.ProcessBuilder"],
  ])("flags banned Java I/O import: %s", (imp, expected) => {
    const content = `package com.example.domain;\n${imp}\npublic class Order {}\n`;
    const violations = purityHandler(content, domainFile, scope);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.fixHint).toContain(expected);
  });

  it("allows pure Java imports (including net.*/util.* reverse-DNS packages and prefix lookalikes) and ignores imports in comments or strings", () => {
    const content = [
      "package com.example.domain;",
      "import java.util.List;",
      "import java.time.Clock;",
      "import java.math.BigDecimal;",
      "import java.nio.charset.StandardCharsets;",
      "import java.nio.ByteBuffer;",
      "import net.jcip.annotations.Immutable;",
      "import net.time4j.PlainDate;",
      "import util.MoneyValidator;",
      "import crypto.HashSpec;",
      "import java.ioextra.SafeValue;",
      "import java.lang.ProcessBuilderHelper;",
      "// import java.io.File;",
      "/* import java.net.URL; */",
      "public class Order {",
      '  static final String EXAMPLE = "import java.io.File;";',
      "}",
    ].join("\n");
    expect(purityHandler(content, domainFile, scope)).toEqual([]);
  });

  it("still flags ambient non-deterministic globals (Math.random(), new Date()) in pure Java files", () => {
    const content = [
      "package com.example.domain;",
      "import java.util.Date;",
      "public class Token {",
      "  double r = Math.random();",
      "  Date d = new Date();",
      "}",
    ].join("\n");
    const violations = purityHandler(content, domainFile, scope);
    expect(violations.map(({ line }) => line)).toEqual([4, 5]);
  });

  it("skips declared impureModules shells and files outside pureModules", () => {
    const content = "package com.example.domain;\nimport java.io.File;\npublic class FileGateway {}\n";
    expect(purityHandler(content, "src/main/java/com/example/domain/FileGateway.java", scope)).toEqual([]);
    expect(purityHandler(content, "src/main/java/com/example/infra/FileGateway.java", scope)).toEqual([]);
  });

  it("still flags banned Java I/O imports via fallback on syntax-error edits while skipping commented/quoted imports", () => {
    const broken = [
      "package com.example.domain;",
      "// import java.net.URL;",
      "import static java.nio.file.Files.readString;",
      "import java.io.*;",
      "import net.jcip.annotations.Immutable;",
      'public class Broken { String s = "import java.sql.Connection;"; void f( }',
    ].join("\n");
    expect(parseJavaImports(broken).ok).toBe(false);
    const violations = purityHandler(broken, domainFile, scope);
    expect(violations.map(({ line, fixHint }) => ({ line, fixHint }))).toEqual([
      { line: 3, fixHint: expect.stringContaining("java.nio.file.Files.readString") },
      { line: 4, fixHint: expect.stringContaining("java.io.*") },
    ]);
  });

  it("passes immediate-tier lintFile on a clean pure .java file without tripping the 100ms per-file edit deadline", () => {
    const root = mkdtempSync(join(tmpdir(), "loom-622-imm-"));
    cleanup.push(root);
    const rulesDir = join(root, ".claude", "linter", "rules");
    const javaDir = join(root, "src", "main", "java", "com", "example", "domain");
    mkdirSync(rulesDir, { recursive: true });
    mkdirSync(javaDir, { recursive: true });
    writeFileSync(join(rulesDir, "config.json"), JSON.stringify({
      pureModules: ["src/main/java/com/example/domain/"],
    }));
    const cleanJava = join(javaDir, "Order.java");
    writeFileSync(cleanJava, "package com.example.domain;\nimport net.jcip.annotations.Immutable;\npublic class Order {}\n");
    expect(lintFile(cleanJava, "immediate", DEFAULT_RULES_DIR, rulesDir)).toEqual({ kind: "pass" });
  });
});
