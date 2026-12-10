import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { referencesFile, scanFile } from "../../src/core/file-reference";

const test = scanFile;

describe("referencesFile — a file references a target it names or imports", () => {
  it("finds the repository path spelled in the test (loom#300 T43)", () => {
    const pinning = test(
      "scripts/__tests__/verify-shell.test.ts",
      'const script = readFileSync("scripts/verify.sh", "utf8");\nexpect(script).toContain("npm run lint");',
    );
    expect(referencesFile(pinning, "scripts/verify.sh")).toBe(true);
    expect(referencesFile(pinning, "verify.sh")).toBe(false);
    expect(referencesFile(pinning, "scripts/verify.s")).toBe(false);
    expect(referencesFile(pinning, "pts/verify.sh")).toBe(false);
  });

  it("finds a path relative to the test, and a path built from segments below the declared file's directory", () => {
    expect(referencesFile(test("scripts/__tests__/a.test.ts", 'readFileSync("../verify.sh")'), "scripts/verify.sh")).toBe(true);
    expect(referencesFile(test("scripts/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")'), "scripts/verify.sh")).toBe(true);
    expect(referencesFile(test("other/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")'), "scripts/verify.sh")).toBe(false);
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
      expect(referencesFile(test("tests/core/plan.test.ts", text), declared)).toBe(true);
    }
    expect(referencesFile(test("tests/core/plan.test.ts", 'import { plan } from "../../src/core/planner";'), declared)).toBe(false);
    expect(referencesFile(test("src/core/dir/index.test.ts", 'import x from "./index";'), "src/core/dir/index.ts")).toBe(true);
    expect(referencesFile(test("tests/a.test.ts", 'import x from "../src/core/dir";'), "src/core/dir/index.ts")).toBe(true);
  });

  it("resolves a specifier against the referencing file's directory, as TypeScript maps it (loom#365)", () => {
    const deleted = "src/core/a.ts";
    // A `.js` specifier names the `.ts` source; `../` climbs from the importer's own directory.
    expect(referencesFile(test("src/infra/b.ts", 'import { a } from "../core/a.js";'), deleted)).toBe(true);
    expect(referencesFile(test("src/core/sibling.ts", 'import { a } from "./a.js";'), deleted)).toBe(true);
    expect(referencesFile(test("src/core/sibling.ts", 'import { a } from "../core/a.js";'), deleted)).toBe(true);
    expect(referencesFile(test("src/infra/deep/b.ts", 'import { a } from "../core/a.js";'), deleted)).toBe(false);
    expect(referencesFile(test("src/infra/b.ts", 'import { a } from "../core/ab.js";'), deleted)).toBe(false);
    // An index is its directory, with or without the `/index` segment.
    expect(referencesFile(test("src/app/main.ts", 'import { dir } from "../dir/index";'), "src/dir/index.ts")).toBe(true);
    expect(referencesFile(test("src/app/main.ts", 'import { dir } from "../dir/index.js";'), "src/dir/index.ts")).toBe(true);
    expect(referencesFile(test("src/app/main.ts", 'import { dir } from "../dir";'), "src/dir/index.ts")).toBe(true);
    expect(referencesFile(test("src/app/main.ts", 'import { dir } from "../dir";'), "src/dir/other.ts")).toBe(false);
  });

  it("counts type-only imports, type re-exports and import types", () => {
    for (const text of [
      'import type { A } from "../core/a.js";',
      'import { type A } from "../core/a.js";',
      'export type { A } from "../core/a.js";',
      'export * from "../core/a.js";',
      'type A = import("../core/a.js").A;',
      'import {\n  type A,\n  b,\n} from "../core/a.js";',
    ]) {
      expect(referencesFile(test("src/infra/b.ts", text), "src/core/a.ts")).toBe(true);
    }
  });

  it("never resolves a package specifier to a repository file", () => {
    for (const text of ['import { z } from "zod";', 'import x from "@scope/pkg";', 'import x from "@scope/pkg/a";', 'const l = require("lodash");']) {
      for (const target of ["zod.ts", "src/zod.ts", "lodash.ts", "@scope/pkg/a.ts", "src/core/a.ts"]) {
        expect(referencesFile(test("src/infra/b.ts", text), target)).toBe(false);
      }
    }
  });

  it("finds a document or config that spells the repository path", () => {
    expect(referencesFile(test("README.md", "The parser lives in `src/core/a.ts`."), "src/core/a.ts")).toBe(true);
    expect(referencesFile(test("tsconfig.json", '{ "include": ["src/core/a.ts"] }'), "src/core/a.ts")).toBe(true);
    expect(referencesFile(test("README.md", "The parser lives in `src/core/a.tsx`."), "src/core/a.ts")).toBe(false);
    expect(referencesFile(test("README.md", "See `lib/src/core/a.ts`."), "src/core/a.ts")).toBe(false);
  });

  it("reads Java imports, fully qualified names and same-package class references", () => {
    const declared = "src/main/java/com/acme/order/OrderService.java";
    expect(referencesFile(test("src/test/java/com/acme/web/ApiTest.java", "import com.acme.order.OrderService;"), declared)).toBe(true);
    expect(referencesFile(test("src/test/java/com/acme/web/ApiTest.java", "var s = new com.acme.order.OrderService();"), declared)).toBe(true);
    expect(referencesFile(test("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderService s; }"), declared)).toBe(true);
    expect(referencesFile(test("src/test/java/com/acme/web/ApiTest.java", "package com.acme.web;\nclass T { OrderService s; }"), declared)).toBe(false);
    expect(referencesFile(test("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderServiceFactory s; }"), declared)).toBe(false);
  });

  it("reads Kotlin, Scala and Groovy class imports under their own source roots (loom#365)", () => {
    const kotlin = "src/main/kotlin/com/acme/order/OrderService.kt";
    expect(referencesFile(test("src/main/java/com/acme/web/Api.java", "import com.acme.order.OrderService;"), kotlin)).toBe(true);
    expect(referencesFile(test("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.OrderService\n"), kotlin)).toBe(true);
    expect(referencesFile(test("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.*\n"), kotlin)).toBe(true);
    expect(referencesFile(test("src/main/kotlin/com/acme/order/Api.kt", "package com.acme.order\n\nval s = OrderService()\n"), kotlin)).toBe(true);
    expect(referencesFile(test("src/main/kotlin/com/acme/web/Api.kt", "package com.acme.web\n\nval s = OrderService()\n"), kotlin)).toBe(false);
    expect(referencesFile(test("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.OrderServiceFactory\n"), kotlin)).toBe(false);

    const scala = "src/main/scala/com/acme/order/OrderService.scala";
    expect(referencesFile(test("src/main/scala/com/acme/web/Api.scala", "import com.acme.order._\n"), scala)).toBe(true);
    expect(referencesFile(test("src/main/scala/com/acme/web/Api.scala", "import com.acme.order.{Order, OrderService}\n"), scala)).toBe(true);
    expect(referencesFile(test("src/main/scala/com/acme/web/Api.scala", "import com.acme.order.{Order, OrderServices}\n"), scala)).toBe(false);
    expect(referencesFile(test("src/test/groovy/com/acme/web/ApiSpec.groovy", "import com.acme.order.OrderService\n"), "src/main/groovy/com/acme/order/OrderService.groovy")).toBe(true);
  });

  it("reads Rust use paths and mod declarations", () => {
    expect(referencesFile(test("tests/order.rs", "use acme::order::service;"), "src/order/service.rs")).toBe(true);
    expect(referencesFile(test("tests/order.rs", "use crate::order::service::place;"), "src/order/service.rs")).toBe(true);
    expect(referencesFile(test("tests/order.rs", "use acme::order::services;"), "src/order/service.rs")).toBe(false);
    expect(referencesFile(test("tests/order.rs", "use acme::order;"), "src/order/mod.rs")).toBe(true);
    expect(referencesFile(test("src/order/tests.rs", "mod service;"), "src/order/service.rs")).toBe(true);
  });

  it("never matches a test that spells nothing of the path", () => {
    const segment = fc.stringMatching(/^[a-z]{1,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 2, maxLength: 4 }), fc.string(), (segments, noise) => {
      const declared = `${segments.join("/")}.ts`;
      const text = noise.replace(/[a-z/.]/g, "");
      expect(referencesFile(test("tests/x.test.ts", text), declared)).toBe(false);
    }));
  });

  it("always matches a test that spells the declared repository path in quotes", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), fc.constantFrom(".ts", ".sh", ".md", ".json"), (segments, ext) => {
      const declared = `${segments.join("/")}${ext}`;
      expect(referencesFile(test("tests/x.test.ts", `const p = "${declared}";`), declared)).toBe(true);
    }));
  });
});
