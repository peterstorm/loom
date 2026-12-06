import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { testReferencesPath } from "../../src/core/test-reference";

const test = (path: string, text: string) => ({ path, text });

describe("testReferencesPath — a test pins a declared file it names or imports", () => {
  it("finds the repository path spelled in the test (loom#300 T43)", () => {
    const pinning = test(
      "scripts/__tests__/verify-shell.test.ts",
      'const script = readFileSync("scripts/verify.sh", "utf8");\nexpect(script).toContain("npm run lint");',
    );
    expect(testReferencesPath(pinning, "scripts/verify.sh")).toBe(true);
    expect(testReferencesPath(pinning, "verify.sh")).toBe(false);
    expect(testReferencesPath(pinning, "scripts/verify.s")).toBe(false);
    expect(testReferencesPath(pinning, "pts/verify.sh")).toBe(false);
  });

  it("finds a path relative to the test, and a path built from segments below the declared file's directory", () => {
    expect(testReferencesPath(test("scripts/__tests__/a.test.ts", 'readFileSync("../verify.sh")'), "scripts/verify.sh")).toBe(true);
    expect(testReferencesPath(test("scripts/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")'), "scripts/verify.sh")).toBe(true);
    expect(testReferencesPath(test("other/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")'), "scripts/verify.sh")).toBe(false);
  });

  it("resolves relative TS/JS imports, require and dynamic import, with or without an extension", () => {
    const declared = "src/core/plan.ts";
    for (const text of [
      'import { plan } from "../../src/core/plan";',
      "import { plan } from '../../src/core/plan.js';",
      'const plan = require("../../src/core/plan.ts");',
      'const plan = await import("../../src/core/plan");',
      'vi.mock("../../src/core/plan");',
      'export { plan } from "../../src/core/plan";',
    ]) {
      expect(testReferencesPath(test("tests/core/plan.test.ts", text), declared)).toBe(true);
    }
    expect(testReferencesPath(test("tests/core/plan.test.ts", 'import { plan } from "../../src/core/planner";'), declared)).toBe(false);
    expect(testReferencesPath(test("src/core/dir/index.test.ts", 'import x from "./index";'), "src/core/dir/index.ts")).toBe(true);
    expect(testReferencesPath(test("tests/a.test.ts", 'import x from "../src/core/dir";'), "src/core/dir/index.ts")).toBe(true);
  });

  it("reads Java imports, fully qualified names and same-package class references", () => {
    const declared = "src/main/java/com/acme/order/OrderService.java";
    expect(testReferencesPath(test("src/test/java/com/acme/web/ApiTest.java", "import com.acme.order.OrderService;"), declared)).toBe(true);
    expect(testReferencesPath(test("src/test/java/com/acme/web/ApiTest.java", "var s = new com.acme.order.OrderService();"), declared)).toBe(true);
    expect(testReferencesPath(test("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderService s; }"), declared)).toBe(true);
    expect(testReferencesPath(test("src/test/java/com/acme/web/ApiTest.java", "package com.acme.web;\nclass T { OrderService s; }"), declared)).toBe(false);
    expect(testReferencesPath(test("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderServiceFactory s; }"), declared)).toBe(false);
  });

  it("reads Rust use paths and mod declarations", () => {
    expect(testReferencesPath(test("tests/order.rs", "use acme::order::service;"), "src/order/service.rs")).toBe(true);
    expect(testReferencesPath(test("tests/order.rs", "use crate::order::service::place;"), "src/order/service.rs")).toBe(true);
    expect(testReferencesPath(test("tests/order.rs", "use acme::order::services;"), "src/order/service.rs")).toBe(false);
    expect(testReferencesPath(test("tests/order.rs", "use acme::order;"), "src/order/mod.rs")).toBe(true);
    expect(testReferencesPath(test("src/order/tests.rs", "mod service;"), "src/order/service.rs")).toBe(true);
  });

  it("never matches a test that spells nothing of the path", () => {
    const segment = fc.stringMatching(/^[a-z]{1,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 2, maxLength: 4 }), fc.string(), (segments, noise) => {
      const declared = `${segments.join("/")}.ts`;
      const text = noise.replace(/[a-z/.]/g, "");
      expect(testReferencesPath(test("tests/x.test.ts", text), declared)).toBe(false);
    }));
  });

  it("always matches a test that spells the declared repository path in quotes", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), fc.constantFrom(".ts", ".sh", ".md", ".json"), (segments, ext) => {
      const declared = `${segments.join("/")}${ext}`;
      expect(testReferencesPath(test("tests/x.test.ts", `const p = "${declared}";`), declared)).toBe(true);
    }));
  });
});
