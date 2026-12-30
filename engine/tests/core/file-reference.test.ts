import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { isModuleConfig, referenceCorpus, referencesFile, scanFile, unreadImportNotices, type ScannedFile } from "../../src/core/file-reference";

/**
 * `text` at `path`, its imports resolved against a corpus of `files` (with
 * `path` itself and every config), the configs' texts read from `configs`.
 */
const scanned = (path: string, text: string, files: readonly string[] = [], configs: Readonly<Record<string, string>> = {}): ScannedFile =>
  scanFile(referenceCorpus([path, ...files, ...Object.keys(configs)], new Map(Object.entries(configs))), path, text);

/** Whether `text` at `path` references `target`, in a repository holding `target` and `others`. */
const references = (path: string, text: string, target: string, others: readonly string[] = [], configs: Readonly<Record<string, string>> = {}): boolean =>
  referencesFile(scanned(path, text, [target, ...others], configs), target);

/** The files of `files` that `text` at `path` references, sorted. */
const referenced = (path: string, text: string, files: readonly string[], configs: Readonly<Record<string, string>> = {}): readonly string[] => {
  const file = scanned(path, text, files, configs);
  return files.filter((target) => referencesFile(file, target)).sort();
};

describe("referencesFile — a file references a target it names or imports", () => {
  it("finds the repository path spelled in the test (loom#300 T43)", () => {
    const pinning = scanned(
      "scripts/__tests__/verify-shell.test.ts",
      'const script = readFileSync("scripts/verify.sh", "utf8");\nexpect(script).toContain("npm run lint");',
    );
    expect(referencesFile(pinning, "scripts/verify.sh")).toBe(true);
    expect(referencesFile(pinning, "verify.sh")).toBe(false);
    expect(referencesFile(pinning, "scripts/verify.s")).toBe(false);
    expect(referencesFile(pinning, "pts/verify.sh")).toBe(false);
  });

  it("finds a path relative to the test, and a path built from segments below the declared file's directory", () => {
    expect(references("scripts/__tests__/a.test.ts", 'readFileSync("../verify.sh")', "scripts/verify.sh")).toBe(true);
    expect(references("scripts/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")', "scripts/verify.sh")).toBe(true);
    expect(references("other/__tests__/a.test.ts", 'join(__dirname, "..", "verify.sh")', "scripts/verify.sh")).toBe(false);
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
      expect(references("tests/core/plan.test.ts", text, declared)).toBe(true);
    }
    expect(references("tests/core/plan.test.ts", 'import { plan } from "../../src/core/planner";', declared)).toBe(false);
    expect(references("src/core/dir/index.test.ts", 'import x from "./index";', "src/core/dir/index.ts")).toBe(true);
    expect(references("tests/a.test.ts", 'import x from "../src/core/dir";', "src/core/dir/index.ts")).toBe(true);
  });

  it("resolves a specifier against the referencing file's directory, as TypeScript maps it (loom#365)", () => {
    const deleted = "src/core/a.ts";
    // A `.js` specifier names the `.ts` source; `../` climbs from the importer's own directory.
    expect(references("src/infra/b.ts", 'import { a } from "../core/a.js";', deleted)).toBe(true);
    expect(references("src/core/sibling.ts", 'import { a } from "./a.js";', deleted)).toBe(true);
    expect(references("src/core/sibling.ts", 'import { a } from "../core/a.js";', deleted)).toBe(true);
    expect(references("src/infra/deep/b.ts", 'import { a } from "../core/a.js";', deleted)).toBe(false);
    expect(references("src/infra/b.ts", 'import { a } from "../core/ab.js";', deleted)).toBe(false);
    // `.mjs` names the `.mts` source and `.cjs` the `.cts` one.
    expect(references("src/infra/b.ts", 'import { a } from "../core/a.mjs";', "src/core/a.mts")).toBe(true);
    expect(references("src/infra/b.ts", 'const a = require("../core/a.cjs");', "src/core/a.cts")).toBe(true);
    // An index is its directory, with or without the `/index` segment.
    expect(references("src/app/main.ts", 'import { dir } from "../dir/index";', "src/dir/index.ts")).toBe(true);
    expect(references("src/app/main.ts", 'import { dir } from "../dir/index.js";', "src/dir/index.ts")).toBe(true);
    expect(references("src/app/main.ts", 'import { dir } from "../dir";', "src/dir/index.ts")).toBe(true);
    expect(references("src/app/main.ts", 'import { dir } from "../dir";', "src/dir/other.ts")).toBe(false);
  });

  it("resolves a specifier to one file: the path, then its extensions, then its directory's index (loom#365)", () => {
    const both = ["src/config.ts", "src/config/index.ts"];
    expect(referenced("src/main.ts", 'import { c } from "./config";', both)).toEqual(["src/config.ts"]);
    expect(referenced("src/main.ts", 'import { c } from "./config/index";', both)).toEqual(["src/config/index.ts"]);
    expect(referenced("src/main.ts", 'import { c } from "./config";', ["src/config/index.ts"])).toEqual(["src/config/index.ts"]);
    // TypeScript's source before the emitted file a `.js` specifier spells, and before a sibling JavaScript file.
    expect(referenced("src/main.ts", 'import { c } from "./config";', ["src/config.ts", "src/config.js"])).toEqual(["src/config.ts"]);
    // An extensionless file is the path itself.
    expect(referenced("bin/run.js", 'require("./cli")', ["bin/cli", "bin/cli.js"])).toEqual(["bin/cli"]);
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
      expect(references("src/infra/b.ts", text, "src/core/a.ts")).toBe(true);
    }
  });

  it("never resolves a package specifier to a repository file", () => {
    for (const text of ['import { z } from "zod";', 'import x from "@scope/pkg";', 'import x from "@scope/pkg/a";', 'const l = require("lodash");']) {
      for (const target of ["zod.ts", "src/zod.ts", "lodash.ts", "@scope/pkg/a.ts", "src/core/a.ts"]) {
        expect(references("src/infra/b.ts", text, target)).toBe(false);
      }
    }
  });

  it("finds a document or config that spells the repository path", () => {
    expect(references("README.md", "The parser lives in `src/core/a.ts`.", "src/core/a.ts")).toBe(true);
    expect(references("tsconfig.json", '{ "include": ["src/core/a.ts"] }', "src/core/a.ts")).toBe(true);
    expect(references("README.md", "The parser lives in `src/core/a.tsx`.", "src/core/a.ts")).toBe(false);
    expect(references("README.md", "See `lib/src/core/a.ts`.", "src/core/a.ts")).toBe(false);
  });

  it("reads Java imports, fully qualified names and same-package class references", () => {
    const declared = "src/main/java/com/acme/order/OrderService.java";
    expect(references("src/test/java/com/acme/web/ApiTest.java", "import com.acme.order.OrderService;", declared)).toBe(true);
    expect(references("src/test/java/com/acme/web/ApiTest.java", "var s = new com.acme.order.OrderService();", declared)).toBe(true);
    expect(references("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderService s; }", declared)).toBe(true);
    expect(references("src/test/java/com/acme/web/ApiTest.java", "package com.acme.web;\nclass T { OrderService s; }", declared)).toBe(false);
    expect(references("src/test/java/com/acme/order/OrderServiceTest.java", "package com.acme.order;\nclass T { OrderServiceFactory s; }", declared)).toBe(false);
  });

  it("reads Kotlin, Scala and Groovy class imports under their own source roots (loom#365)", () => {
    const kotlin = "src/main/kotlin/com/acme/order/OrderService.kt";
    expect(references("src/main/java/com/acme/web/Api.java", "import com.acme.order.OrderService;", kotlin)).toBe(true);
    expect(references("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.OrderService\n", kotlin)).toBe(true);
    expect(references("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.*\n", kotlin)).toBe(true);
    expect(references("src/main/kotlin/com/acme/order/Api.kt", "package com.acme.order\n\nval s = OrderService()\n", kotlin)).toBe(true);
    expect(references("src/main/kotlin/com/acme/web/Api.kt", "package com.acme.web\n\nval s = OrderService()\n", kotlin)).toBe(false);
    expect(references("src/main/kotlin/com/acme/web/Api.kt", "import com.acme.order.OrderServiceFactory\n", kotlin)).toBe(false);

    const scala = "src/main/scala/com/acme/order/OrderService.scala";
    expect(references("src/main/scala/com/acme/web/Api.scala", "import com.acme.order._\n", scala)).toBe(true);
    expect(references("src/main/scala/com/acme/web/Api.scala", "import com.acme.order.{Order, OrderService}\n", scala)).toBe(true);
    expect(references("src/main/scala/com/acme/web/Api.scala", "import com.acme.order.{Order, OrderServices}\n", scala)).toBe(false);
    expect(references("src/test/groovy/com/acme/web/ApiSpec.groovy", "import com.acme.order.OrderService\n", "src/main/groovy/com/acme/order/OrderService.groovy")).toBe(true);
  });

  it("reads Rust use paths and mod declarations", () => {
    expect(references("tests/order.rs", "use acme::order::service;", "src/order/service.rs")).toBe(true);
    expect(references("tests/order.rs", "use crate::order::service::place;", "src/order/service.rs")).toBe(true);
    expect(references("tests/order.rs", "use acme::order::services;", "src/order/service.rs")).toBe(false);
    expect(references("tests/order.rs", "use acme::order;", "src/order/mod.rs")).toBe(true);
    expect(references("src/order/tests.rs", "mod service;", "src/order/service.rs")).toBe(true);
  });

  it("never matches a test that spells nothing of the path", () => {
    const segment = fc.stringMatching(/^[a-z]{1,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 2, maxLength: 4 }), fc.string(), (segments, noise) => {
      const declared = `${segments.join("/")}.ts`;
      const text = noise.replace(/[a-z/.]/g, "");
      expect(references("tests/x.test.ts", text, declared)).toBe(false);
    }));
  });

  it("always matches a test that spells the declared repository path in quotes", () => {
    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/);
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 4 }), fc.constantFrom(".ts", ".sh", ".md", ".json"), (segments, ext) => {
      const declared = `${segments.join("/")}${ext}`;
      expect(references("tests/x.test.ts", `const p = "${declared}";`, declared)).toBe(true);
    }));
  });
});

describe("referencesFile — non-relative specifiers (loom#365)", () => {
  const ROOTS = ["src/config.ts", "lib/config.ts", "src/util/date.ts"];

  it("resolves an alias through the nearest config's paths, to the one file the mapping names", () => {
    const configs = { "tsconfig.json": '// app\n{ "compilerOptions": { "paths": { "@/*": ["./src/*"], }, } }' };
    expect(referenced("src/app/main.ts", 'import { c } from "@/config";', ROOTS, configs)).toEqual(["src/config.ts"]);
    expect(referenced("src/app/main.ts", 'import { d } from "@/util/date.js";', ROOTS, configs)).toEqual(["src/util/date.ts"]);
    // A mapped alias that resolves nowhere names nothing: never a guess by suffix.
    expect(referenced("src/app/main.ts", 'import { m } from "@/missing";', [...ROOTS, "lib/missing.ts"], configs)).toEqual([]);
  });

  it("follows the config's extends chain through the corpus, and a jsconfig.json where no tsconfig.json governs", () => {
    const chained = {
      "packages/app/tsconfig.json": '{ "extends": "../../tsconfig.base.json" }',
      "tsconfig.base.json": '{ "compilerOptions": { "paths": { "~/*": ["lib/*"] } } }',
    };
    expect(referenced("packages/app/main.ts", 'import { c } from "~/config";', ROOTS, chained)).toEqual(["lib/config.ts"]);
    const js = { "web/jsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }' };
    expect(referenced("web/main.js", 'import { c } from "@/config";', [...ROOTS, "web/src/config.js"], js)).toEqual(["web/src/config.js"]);
  });

  it("resolves a bare specifier against baseUrl, after the paths that do not resolve it", () => {
    const configs = { "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src", "paths": { "#gen/*": ["gen/*"] } } }' };
    expect(referenced("src/app/main.ts", 'import { d } from "util/date";', ROOTS, configs)).toEqual(["src/util/date.ts"]);
    expect(referenced("src/app/main.ts", 'import { c } from "config";', ROOTS, configs)).toEqual(["src/config.ts"]);
    expect(referenced("src/app/main.ts", 'import { z } from "zod";', ROOTS, configs)).toEqual([]);
  });

  it("falls back to the one file a suffix names when no clean mapping covers the specifier, and to none when several could be meant", () => {
    // No config at all.
    expect(referenced("src/app/main.ts", 'import { d } from "@/util/date";', ROOTS)).toEqual(["src/util/date.ts"]);
    expect(referenced("src/app/main.ts", 'import { c } from "@/config";', ROOTS)).toEqual([]);
    expect(referenced("src/app/main.ts", 'import { c } from "~/config";', ["src/config.ts", "src/config/index.ts"])).toEqual(["src/config.ts"]);
    expect(referenced("src/app/main.ts", 'import { d } from "src/util/date";', [...ROOTS, "packages/x/src/util/date.ts"])).toEqual([]);
    // A config that does not parse, or whose chain leaves the corpus, is no clean mapping.
    const broken = { "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] }' };
    expect(referenced("src/app/main.ts", 'import { d } from "@/util/date";', ROOTS, broken)).toEqual(["src/util/date.ts"]);
    const packaged = { "tsconfig.json": '{ "extends": "@tsconfig/strictest/tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }' };
    expect(referenced("src/app/main.ts", 'import { c } from "@/config";', ROOTS, packaged)).toEqual([]);
    // A clean mapping that covers no pattern of the specifier leaves it to the suffix rule.
    const other = { "tsconfig.json": '{ "compilerOptions": { "paths": { "#lib/*": ["./lib/*"] } } }' };
    expect(referenced("src/app/main.ts", 'import { d } from "@/util/date";', ROOTS, other)).toEqual(["src/util/date.ts"]);
  });

  describe("an import whose governing config cannot be read", () => {
    const PACKAGED = { "tsconfig.json": '{ "extends": "@tsconfig/strictest/tsconfig.json" }' };
    const REASON = "tsconfig tsconfig.json extends @tsconfig/strictest/tsconfig.json, which cannot be found";
    const unread = (path: string, text: string, configs: Readonly<Record<string, string>> = PACKAGED) => scanned(path, text, ROOTS, configs).unread;

    it("is named with its cause when no file could be found for it", () => {
      expect(unread("src/app/main.ts", 'import { c } from "@app/config";\nvi.mock("react");')).toEqual([
        { reason: REASON, path: "src/app/main.ts", specifier: "@app/config" },
        { reason: REASON, path: "src/app/main.ts", specifier: "react" },
      ]);
      expect(unread("src/view.vue", 'import a from "#gen/a";')).toHaveLength(1);
    });

    it("is not one that needs no config, or that its suffix resolved", () => {
      expect(unread("src/app/main.ts", 'import a from "./gone";\nimport b from "/abs/b";\nimport c from "node:fs";\nimport { d } from "@/util/date";')).toEqual([]);
    });

    it("is not a module of the runtime, with or without its scheme", () => {
      expect(unread("src/app/main.ts", 'import "fs";\nimport "path";\nimport "fs/promises";\nimport "node:sqlite";\nimport "bun:test";')).toEqual([]);
      expect(unread("src/app/main.ts", 'import "fs-extra";\nimport "path/mine";').map(({ specifier }) => specifier)).toEqual(["fs-extra", "path/mine"]);
    });

    it("is not one a readable config or none governs", () => {
      const text = 'import { c } from "@app/config";';
      expect(unread("src/app/main.ts", text, {})).toEqual([]);
      expect(unread("src/app/main.ts", text, { "tsconfig.json": "{}" })).toEqual([]);
    });

    it("is only an import of a file such a config governs: a document may quote one", () => {
      for (const path of ["docs/notes.md", "src/gen.py", "src/notes.ts.txt"]) expect(unread(path, 'import { c } from "@app/config";')).toEqual([]);
    });
  });

  describe("unreadImportNotices", () => {
    const at = (path: string, specifier: string, reason = "tsconfig tsconfig.json does not parse") => ({ reason, path, specifier });

    it("says nothing of nothing", () => {
      expect(unreadImportNotices([])).toEqual([]);
    });

    it("names the cause, the imports and what they leave open, each import once", () => {
      expect(unreadImportNotices([at("src/a.ts", "@app/x"), at("src/a.ts", "@app/x")])).toEqual([
        "Imports not resolved: tsconfig tsconfig.json does not parse, so Loom cannot tell which file `@app/x` in src/a.ts names. If one is an " +
          "alias of a file this plan changes or deletes, Loom did not count it as a reference: check that yourself.",
      ]);
    });

    it("gives each cause its own line", () => {
      const [first, other] = unreadImportNotices([at("src/a.ts", "a"), at("web/b.ts", "f", "tsconfig web/tsconfig.json extends itself")]);
      expect(first).toContain("which file `a` in src/a.ts names.");
      expect(other).toContain("Imports not resolved: tsconfig web/tsconfig.json extends itself, so Loom cannot tell which file `f` in web/b.ts names.");
    });

    it("names an import once, with the first file that has it and the count of the others", () => {
      const [line] = unreadImportNotices([at("src/a.ts", "@app/x"), at("src/b.ts", "@app/x"), at("src/b.ts", "y"), at("src/c.ts", "y"), at("src/d.ts", "y")]);
      expect(line).toContain("which file `@app/x` in src/a.ts (and 1 more file), `y` in src/b.ts (and 2 more files) name.");
    });

    it("names first what no package can be called, then what has a path, then a bare name", () => {
      const inOrder = ["~/a", "#b", "@/c", "$lib/d", "Components/e", "@app/f", "lib/g", "@scope/h/i", "react", "zod"];
      const [line] = unreadImportNotices(["react", "@app/f", "~/a", "lib/g", "#b", "zod", "@/c", "@scope/h/i", "$lib/d", "Components/e"].map((name) => at("src/a.ts", name)));
      expect([...(line ?? "").matchAll(/`([^`]+)`/g)].map((found) => found[1])).toEqual(inOrder);
    });

    it("names twenty and counts the rest", () => {
      const names = Array.from({ length: 20 }, (_, index) => `package-${index}`);
      expect(unreadImportNotices(names.map((name) => at("src/a.ts", name)))[0]).toContain("`package-19` in src/a.ts name.");
      const [line] = unreadImportNotices([...names, "package-20", "~/late"].map((name) => at("src/a.ts", name)));
      expect(line).toContain("which file `~/late` in src/a.ts, `package-0` in src/a.ts");
      expect(line).toContain("`package-18` in src/a.ts and 2 more name.");
    });

    it("never counts a likelier alias away behind a less likely one", () => {
      const rank = (name: string): number => (/^[~#]/.test(name) ? 0 : name.includes("/") ? 1 : 2);
      const specifier = fc.tuple(fc.constantFrom("~/", "#", "lib/", ""), fc.stringMatching(/^[a-z]{1,6}$/)).map((parts) => parts.join(""));
      fc.assert(fc.property(fc.uniqueArray(specifier, { minLength: 1, maxLength: 60 }), (names) => {
        const [line] = unreadImportNotices(names.map((name) => at("src/a.ts", name)));
        const named = [...(line ?? "").matchAll(/`([^`]+)`/g)].map((found) => found[1] ?? "");
        const omitted = names.filter((name) => !named.includes(name));
        expect(named).toHaveLength(Math.min(names.length, 20));
        for (const name of omitted) expect(rank(name)).toBeGreaterThanOrEqual(Math.max(...named.map(rank)));
      }));
    });
  });

  describe("ReferenceCorpus.resolve", () => {
    const FILES = ["src/util/date.ts", "src/app/main.ts"];
    const corpus = (configs: Readonly<Record<string, string>>) => referenceCorpus([...FILES, ...Object.keys(configs)], new Map(Object.entries(configs)));
    const BROKEN = { "tsconfig.json": "{ broken" };

    it("tells a file, no file and a config that could not say apart", () => {
      const broken = corpus(BROKEN);
      expect(broken.resolve("src/app/main.ts", "../util/date")).toEqual({ kind: "file", path: "src/util/date.ts" });
      expect(broken.resolve("src/app/main.ts", "@/util/date")).toEqual({ kind: "file", path: "src/util/date.ts" });
      expect(broken.resolve("src/app/main.ts", "@app/date")).toEqual({ kind: "unread", reason: expect.stringContaining("tsconfig.json") });
      for (const certain of ["./gone", "/abs", "fs", "node:fs"]) expect(broken.resolve("src/app/main.ts", certain)).toEqual({ kind: "none" });
    });

    it("says no file, once the config that governs could be read or none does", () => {
      const mapped = corpus({ "tsconfig.json": '{ "compilerOptions": { "paths": { "@app/*": ["./src/util/*"] } } }' });
      expect(mapped.resolve("src/app/main.ts", "@app/date")).toEqual({ kind: "file", path: "src/util/date.ts" });
      expect(mapped.resolve("src/app/main.ts", "@app/gone")).toEqual({ kind: "none" });
      expect(mapped.resolve("src/app/main.ts", "react")).toEqual({ kind: "none" });
      expect(corpus({}).resolve("src/app/main.ts", "@app/date")).toEqual({ kind: "none" });
    });
  });

  it("reads only tsconfig and jsconfig files as module configs", () => {
    for (const path of ["tsconfig.json", "packages/a/tsconfig.base.json", "jsconfig.json", "tsconfig.app.json"]) expect(isModuleConfig(path)).toBe(true);
    for (const path of ["package.json", "tsconfig.ts", "src/my-tsconfig.json", "tsconfig.json/x.ts"]) expect(isModuleConfig(path)).toBe(false);
  });
});

describe("referencesFile — resolution properties (loom#365)", () => {
  const directory = fc.constantFrom("", "src/", "lib/", "src/core/", "packages/a/src/");
  const stem = fc.constantFrom("config", "index", "x", "plan");
  const extension = fc.constantFrom(".ts", ".tsx", ".js", ".mts", ".d.ts");
  const file = fc.tuple(directory, fc.constantFrom("", "config/", "x/"), stem, extension).map((parts) => parts.join(""));
  const corpus = fc.uniqueArray(file, { minLength: 1, maxLength: 12 });
  /** Extensionless specifiers: no corpus file spells one as its path, so only resolution can reach a file. */
  const specifier = fc.constantFrom(
    "./config", "./x", "../config", "../x/plan", "./config/index", "../lib/config",
    "@/config", "~/x", "@/core/plan", "src/config", "src/core/x", "lib/x/plan",
  );
  const mapping = fc.constantFrom<Readonly<Record<string, string>>>(
    {},
    { "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["src/*"], "~/*": ["lib/*"] } } }' },
    { "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }' },
  );

  it("a specifier references at most one file of any corpus", () => {
    fc.assert(fc.property(corpus, specifier, mapping, (files, written, configs) => {
      const importer = "src/main.ts";
      const others = files.filter((path) => path !== importer);
      expect(referenced(importer, `import { v } from "${written}";\n`, others, configs).length).toBeLessThanOrEqual(1);
    }));
  });

  it("./config references config.ts and never config/index.ts when both exist, in any corpus", () => {
    fc.assert(fc.property(directory, corpus, (where, files) => {
      const source = `${where}config.ts`;
      const index = `${where}config/index.ts`;
      const importer = `${where}main.ts`;
      const others = [...new Set([...files, source, index])].filter((path) => path !== importer);
      const named = referenced(importer, 'import { c } from "./config";\n', others);
      expect(named).toEqual([source]);
    }));
  });

  it("an unmapped alias references the one file its suffix names, and none once a second directory resolves it", () => {
    fc.assert(fc.property(fc.uniqueArray(fc.constantFrom("src/", "lib/", "packages/a/src/", "app/"), { minLength: 1, maxLength: 4 }), (roots) => {
      const files = roots.map((root) => `${root}feature/flag.ts`);
      const named = referenced("tools/main.ts", 'import { f } from "@/feature/flag";\n', files);
      expect(named).toEqual(roots.length === 1 ? files : []);
    }));
  });
});
