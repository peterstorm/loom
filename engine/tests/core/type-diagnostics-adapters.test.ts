/**
 * Pure per-language compiler-diagnostic parsers and exit classifiers (loom#622):
 * Rust (`cargo check --message-format=json`) and JVM (`javac` / Maven / Gradle),
 * plus language-agnostic judging and formatting in `core/type-diagnostics.ts`.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  formatDiagnosticCode,
  isDiagnosticSource,
  isJavaSource,
  isRustSource,
  judgeTypeCheck,
  outcomeOfCargoExit,
  outcomeOfJavacExit,
  parseCargoCheckOutput,
  parseJavacOutput,
  remedyFor,
} from "../../src/core/type-diagnostics";

const PROJECT = "/repo/service";
const T0 = 1_800_000_000_000;

describe("per-language source predicates and code formatting (loom#622)", () => {
  it("recognizes Rust and Java sources and formats numeric vs string diagnostic codes", () => {
    expect(isRustSource("/repo/src/lib.rs")).toBe(true);
    expect(isRustSource("/repo/src/lib.ts")).toBe(false);
    expect(isJavaSource("/repo/src/Order.java")).toBe(true);
    expect(isJavaSource("/repo/src/Order.kt")).toBe(false);
    expect(isDiagnosticSource("/repo/src/lib.rs")).toBe(true);
    expect(isDiagnosticSource("/repo/src/Order.java")).toBe(true);
    expect(isDiagnosticSource("/repo/src/a.d.ts")).toBe(false);
    expect(formatDiagnosticCode(2322)).toBe("TS2322");
    expect(formatDiagnosticCode("E0308")).toBe("E0308");
    expect(formatDiagnosticCode("javac")).toBe("javac");
    expect(remedyFor("E0308")).toContain("fix the value or return expression");
  });
});

describe("parseCargoCheckOutput and outcomeOfCargoExit", () => {
  it("parses compiler-message errors, ignores warnings and non-JSON lines, and separates global errors", () => {
    const output = [
      "   Compiling service v0.1.0 (/repo/service)",
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "warning",
          code: { code: "dead_code" },
          message: "function `unused` is never used",
          spans: [{ file_name: "src/lib.rs", line_start: 1, column_start: 1, is_primary: true }],
        },
      }),
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          code: { code: "E0308" },
          message: "mismatched types",
          spans: [
            { file_name: "src/lib.rs", line_start: 4, column_start: 12, is_primary: false },
            { file_name: "src/lib.rs", line_start: 5, column_start: 9, is_primary: true },
          ],
        },
      }),
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          code: null,
          message: "aborting due to 1 previous error",
          spans: [],
        },
      }),
    ].join("\n");

    const parsed = parseCargoCheckOutput(output, PROJECT);
    expect(parsed.located).toEqual([
      { file: "/repo/service/src/lib.rs", line: 5, column: 9, code: "E0308", message: "mismatched types" },
    ]);
    expect(parsed.global).toEqual([
      { code: "rustc", message: "aborting due to 1 previous error" },
    ]);
  });

  it("classifies exit 0 as completed, exit 101 with diagnostics as completed, and crash without diagnostics as failed", () => {
    const errLine = JSON.stringify({
      reason: "compiler-message",
      message: {
        level: "error",
        code: { code: "E0425" },
        message: "cannot find value `x` in this scope",
        spans: [{ file_name: "src/main.rs", line_start: 2, column_start: 5, is_primary: true }],
      },
    });
    expect(outcomeOfCargoExit({ code: 0, signal: null }, "", PROJECT)).toEqual({ kind: "completed", diagnostics: [], global: [] });
    expect(outcomeOfCargoExit({ code: 101, signal: null }, errLine, PROJECT)).toEqual({
      kind: "completed",
      diagnostics: [{ file: "/repo/service/src/main.rs", line: 2, column: 5, code: "E0425", message: "cannot find value `x` in this scope" }],
      global: [],
    });
    expect(outcomeOfCargoExit({ code: 1, signal: null }, errLine, PROJECT).kind).toBe("completed");
    expect(outcomeOfCargoExit({ code: 101, signal: null }, "error: failed to parse manifest", PROJECT)).toEqual({
      kind: "failed",
      reason: "cargo check exited with 101 without diagnostics: error: failed to parse manifest",
    });
    expect(outcomeOfCargoExit({ code: 2, signal: null }, "bad flag", PROJECT)).toEqual({
      kind: "failed",
      reason: "cargo check exited with 2: bad flag",
    });
  });

  it("handles Cargo edge shapes: non-compiler-message JSON, malformed braces, absolute paths, empty code, non-primary-only spans, and invalid line numbers", () => {
    const output = [
      "{ not valid json",
      JSON.stringify({ reason: "compiler-artifact", target: { name: "demo" } }),
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          code: { code: "" },
          message: "absolute path error",
          spans: [{ file_name: "/abs/crate/src/lib.rs", line_start: 3, column_start: 2, is_primary: true }],
        },
      }),
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          code: { code: "E0001" },
          message: "only secondary span",
          spans: [{ file_name: "src/lib.rs", line_start: 1, column_start: 1, is_primary: false }],
        },
      }),
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          code: { code: "E0002" },
          message: "zero line span",
          spans: [{ file_name: "src/lib.rs", line_start: 0, column_start: 1, is_primary: true }],
        },
      }),
    ].join("\n");
    const parsed = parseCargoCheckOutput(output, PROJECT);
    expect(parsed.located).toEqual([
      { file: "/abs/crate/src/lib.rs", line: 3, column: 2, code: "rustc", message: "absolute path error" },
    ]);
    expect(parsed.global).toEqual([
      { code: "E0001", message: "only secondary span" },
      { code: "E0002", message: "zero line span" },
    ]);
  });

  it("property: structured compiler-message JSON always produces well-formed located or global diagnostics", () => {
    const cargoLine = fc.record({
      reason: fc.constant("compiler-message"),
      message: fc.record({
        level: fc.constantFrom("error", "warning"),
        code: fc.option(fc.record({ code: fc.stringMatching(/^E[0-9]{4}$/) }), { nil: null }),
        message: fc.string({ minLength: 1, maxLength: 60 }),
        spans: fc.array(fc.record({
          file_name: fc.constantFrom("src/lib.rs", "/abs/src/main.rs"),
          line_start: fc.integer({ min: 0, max: 500 }),
          column_start: fc.integer({ min: 0, max: 120 }),
          is_primary: fc.boolean(),
        }), { maxLength: 3 }),
      }),
    }).map((obj) => JSON.stringify(obj));

    fc.assert(fc.property(fc.array(cargoLine, { maxLength: 6 }), (lines) => {
      const parsed = parseCargoCheckOutput(lines.join("\n"), PROJECT);
      for (const d of parsed.located) {
        expect(d.file.startsWith("/")).toBe(true);
        expect(d.line).toBeGreaterThanOrEqual(1);
        expect(d.column).toBeGreaterThanOrEqual(1);
      }
    }));
  });
});

describe("parseJavacOutput and outcomeOfJavacExit", () => {
  it("parses Maven [ERROR] with [ERROR]-prefixed detail lines and plain javac/Gradle diagnostics", () => {
    const output = [
      "[ERROR]   symbol: orphan before any diagnostic",
      "[ERROR] /repo/service/src/main/java/Order.java:[14,22] incompatible types: java.lang.String cannot be converted to int",
      "[ERROR]   required: int",
      "[ERROR]   found:    java.lang.String",
      "[INFO] BUILD FAILURE",
      "src/main/java/Line.java:8: error: cannot find symbol",
      "  symbol:   variable missing",
      "  location: class Line",
    ].join("\n");

    const parsed = parseJavacOutput(output, PROJECT);
    expect(parsed.located).toEqual([
      {
        file: "/repo/service/src/main/java/Order.java",
        line: 14,
        column: 22,
        code: "javac",
        message: "incompatible types: java.lang.String cannot be converted to int\n  required: int\n  found:    java.lang.String",
      },
      {
        file: "/repo/service/src/main/java/Line.java",
        line: 8,
        column: 1,
        code: "javac",
        message: "cannot find symbol\n  symbol:   variable missing\n  location: class Line",
      },
    ]);
    expect(outcomeOfJavacExit({ code: 0, signal: null }, "", PROJECT)).toEqual({ kind: "completed", diagnostics: [], global: [] });
    expect(outcomeOfJavacExit({ code: 1, signal: null }, output, PROJECT, "mvn test-compile").kind).toBe("completed");
    expect(outcomeOfJavacExit({ code: 1, signal: null }, "[ERROR] Could not resolve dependencies", PROJECT, "mvn test-compile")).toEqual({
      kind: "failed",
      reason: "mvn test-compile exited with 1 without diagnostics: [ERROR] Could not resolve dependencies",
    });
  });

  it("judges non-TS diagnostics with remedies and custom compilerLabel in operator notes", () => {
    const touchedFile = "/repo/service/src/lib.rs";
    const judged = judgeTypeCheck({
      touchedFile,
      projectDir: PROJECT,
      now: T0,
      memory: null,
      compilerLabel: "cargo check",
      outcome: {
        kind: "completed",
        diagnostics: [{ file: touchedFile, line: 5, column: 9, code: "E0308", message: "mismatched types" }],
        global: [{ code: "rustc", message: "aborting due to 1 previous error" }],
      },
    });
    expect(judged.advisory.forModel).toContain("5:9 E0308 mismatched types");
    expect(judged.advisory.forModel).toContain("→ Read both types' declarations");
    expect(judged.advisory.forOperator).toContain("cargo check reported project-level errors: rustc aborting due to 1 previous error");

    const timedOut = judgeTypeCheck({
      touchedFile,
      projectDir: PROJECT,
      now: T0,
      memory: null,
      compilerLabel: "cargo check",
      outcome: { kind: "timed-out", afterMs: 30_000 },
    });
    expect(timedOut.advisory.forOperator).toContain("cargo check did not finish within 30s");
  });
});
