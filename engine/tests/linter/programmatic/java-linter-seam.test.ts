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

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseJavaFunctions, parseJavaImports } from "../../../src/core/owner-verification/java-syntax";
import {
  DEFAULT_MAX_FUNCTION_LINES_OPTIONS as DEFAULTS,
  detectFunctions,
  detectedLongFunctionKeys,
  handler as maxLinesHandler,
  type MaxFunctionLinesOptions,
} from "../../../src/linter/programmatic/max-function-lines";
import { handler as purityHandler, type PurityScope } from "../../../src/linter/programmatic/no-io-in-pure-modules";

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

  it("allows pure Java imports and ignores imports named inside comments or strings", () => {
    const content = [
      "package com.example.domain;",
      "import java.util.List;",
      "import java.time.Clock;",
      "import java.math.BigDecimal;",
      "import java.nio.charset.StandardCharsets;",
      "import java.nio.ByteBuffer;",
      "// import java.io.File;",
      "/* import java.net.URL; */",
      "public class Order {",
      '  static final String EXAMPLE = "import java.io.File;";',
      "}",
    ].join("\n");
    expect(purityHandler(content, domainFile, scope)).toEqual([]);
  });

  it("skips declared impureModules shells and files outside pureModules", () => {
    const content = "package com.example.domain;\nimport java.io.File;\npublic class FileGateway {}\n";
    expect(purityHandler(content, "src/main/java/com/example/domain/FileGateway.java", scope)).toEqual([]);
    expect(purityHandler(content, "src/main/java/com/example/infra/FileGateway.java", scope)).toEqual([]);
  });

  it("still flags banned Java I/O imports via fallback when a half-edited file has a syntax error", () => {
    const broken = "package com.example.domain;\nimport java.io.File;\npublic class Broken { void f( }\n";
    expect(parseJavaImports(broken).ok).toBe(false);
    const violations = purityHandler(broken, domainFile, scope);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(2);
    expect(violations[0]?.fixHint).toContain("java.io.File");
  });
});
