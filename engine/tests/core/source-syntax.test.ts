import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderSourceSyntaxProblem, sourceSyntaxProblem } from "../../src/core/owner-verification/source-syntax";

const JAVA_TEST = "src/test/java/com/acme/SettleTest.java";
/** The line loom#376 froze. */
const FROZEN_BROKEN = "class SettleTest {\n  void settles() {\n    (Instant settled = settle(website);)\n  }\n}\n";

describe("sourceSyntaxProblem", () => {
  it.each([
    ["src/order.ts", "export type Order = { readonly id: string };"],
    ["src/order.d.ts", "export declare const order: string;"],
    ["src/view.tsx", "export const View = () => <p>hi</p>;"],
    ["src/order.mjs", "export const order = 1;"],
    [JAVA_TEST, "class SettleTest { void settles() { var settled = settle(website); } }"],
    ["contracts/Settle.java", "record Settle(String id) {}"],
  ])("finds nothing in well-formed %s", (path, text) => {
    expect(sourceSyntaxProblem(path, text)).toBeNull();
  });

  it.each([
    ["src/order.ts", "export type = 1;", "typescript"],
    ["src/order.d.ts", "export declare const = 1;", "typescript"],
    ["src/order.ts", "export const View = () => <p>hi</p>;", "typescript"],
    ["src/order.mjs", "export const = 1;", "typescript"],
    [JAVA_TEST, FROZEN_BROKEN, "java"],
    ["contracts/Settle.java", "record Settle(String id {}", "java"],
  ])("finds the syntax error in %s: %j", (path, text, language) => {
    expect(sourceSyntaxProblem(path, text)).toMatchObject({ path, language });
  });

  it("keeps every diagnostic TypeScript gives, each with its place", () => {
    expect(sourceSyntaxProblem("src/a.ts", "const a = ;\nconst b = ;\n")?.diagnostics)
      .toEqual(["1:11 Expression expected.", "2:11 Expression expected."]);
  });

  it("lets a JavaScript file carry type annotations, as a Flow project's does", () => {
    expect(sourceSyntaxProblem("src/order.js", "// @flow\nconst id: number = 1;\n")).toBeNull();
  });

  it("leaves a language Loom has no parser for alone, whatever its text", () => {
    fc.assert(fc.property(fc.constantFrom("src/Order.kt", "src/order.py", "spec.json"), fc.string(), (path, text) => {
      expect(sourceSyntaxProblem(path, text)).toBeNull();
    }));
  });
});

describe("renderSourceSyntaxProblem", () => {
  it("names the file and every diagnostic", () => {
    expect(renderSourceSyntaxProblem({ path: "src/a.ts", language: "typescript", diagnostics: ["1:1 one", "2:1 two"] }))
      .toBe("'src/a.ts' does not parse: 1:1 one; 2:1 two");
  });

  it("tells the operator what to do when javac accepts what the grammar refuses", () => {
    const problem = sourceSyntaxProblem(JAVA_TEST, "import module java.base; class SettleTest {}");
    if (problem === null) throw new Error("the pinned Java grammar now reads module imports: use another refused form");
    expect(renderSourceSyntaxProblem(problem)).toMatch(/does not parse: Java parsing failed at line 1.*\(if javac accepts it, write that place/u);
  });
});
