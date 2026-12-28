/**
 * The matrix test's tsconfig `paths` (ADR-0035), resolved in the pure core
 * over an injected read and an injected JSONC parser: the nearest config,
 * `extends` chains (relative and beneath `node_modules`), `baseUrl` against
 * the declaring config, and every refusal that leaves the aliases unknown.
 */

import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import { resolveSpecifier } from "../../src/core/owner-verification/specifier-resolution";
import {
  extendedConfig,
  importAliasesIn,
  moduleMappingOf,
  nearestTsconfig,
  pathAliasesOf,
  type ParseJsonc,
} from "../../src/core/owner-verification/tsconfig-paths";
import { MODULE_ABSENT } from "../../src/core/owner-verification/coverage";
import type { ReadModule } from "../../src/core/owner-verification/types";

/** The runner's adapter shape, over the same package. */
const jsonc: ParseJsonc = (text) => {
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0 ? success(value) : failure(errors.map((error) => printParseErrorCode(error.error)).join(", "));
};

/** An in-memory port over `files`, refusing every path in `refused`. */
const readerOf = (files: Readonly<Record<string, string>>, refused: ReadonlySet<string> = new Set()): ReadModule => (path) => {
  if (refused.has(path)) return { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: `${path} cannot be read: EACCES` } };
  const text = files[path];
  return text === undefined ? MODULE_ABSENT : { kind: "text", text };
};

const aliasesOver = (matrixTest: string, files: Readonly<Record<string, string>>) =>
  pathAliasesOf(matrixTest, readerOf(files), jsonc);

describe("pathAliasesOf", () => {
  it("makes the nearest tsconfig's paths repository-relative through baseUrl, reading JSONC and following a relative extends", () => {
    const aliases = aliasesOver("packages/app/tests/x.matrix.test.ts", {
      "packages/app/tsconfig.json": '// app\n{ "extends": "../../tsconfig.base.json", "compilerOptions": { "baseUrl": "src", } }\n',
      "tsconfig.base.json": '{ /* base */ "compilerOptions": { "paths": { "@lib/*": ["lib/*", "vendor/*"], "exact": ["one.ts"] } } }',
    });
    expect(aliases).toEqual({
      ok: true,
      value: [
        { pattern: "@lib/*", targets: ["packages/app/src/lib/*", "packages/app/src/vendor/*"] },
        { pattern: "exact", targets: ["packages/app/src/one.ts"] },
      ],
    });
  });

  it("resolves paths against the declaring tsconfig's directory when no baseUrl is set", () => {
    expect(aliasesOver("tests/rules.matrix.test.ts", { "tsconfig.json": '{ "compilerOptions": { "paths": { "@rules/*": ["./src/rules/*"] } } }' }))
      .toEqual({ ok: true, value: [{ pattern: "@rules/*", targets: ["src/rules/*"] }] });
  });

  it("follows a package extends beneath node_modules, the extending config overriding what it inherits", () => {
    const aliases = aliasesOver("tests/x.test.ts", {
      "tsconfig.json": '{ "extends": "@org/tsconfig", "compilerOptions": { "paths": { "@own/*": ["own/*"] } } }',
      "node_modules/@org/tsconfig/tsconfig.json": '{ "compilerOptions": { "baseUrl": "../../../lib", "paths": { "@base/*": ["base/*"] } } }',
    });
    expect(aliases).toEqual({ ok: true, value: [{ pattern: "@own/*", targets: ["lib/own/*"] }] });
  });

  it("drops a target that escapes the repository and keeps the rest", () => {
    expect(aliasesOver("t.test.ts", { "tsconfig.json": '{ "compilerOptions": { "paths": { "x": ["../outside.ts", "inside.ts"] } } }' }))
      .toEqual({ ok: true, value: [{ pattern: "x", targets: ["inside.ts"] }] });
  });

  it("is empty without a tsconfig, or with one that declares no paths", () => {
    expect(aliasesOver("tests/x.test.ts", {})).toEqual({ ok: true, value: [] });
    expect(aliasesOver("tests/x.test.ts", { "tsconfig.json": '{ "compilerOptions": { "strict": true } }' })).toEqual({ ok: true, value: [] });
    expect(aliasesOver("tests/x.test.ts", { "tsconfig.json": "{}" })).toEqual({ ok: true, value: [] });
  });

  it.each([
    ["does not parse", { "tsconfig.json": '{ "compilerOptions": ' }, /tsconfig tsconfig.json does not parse/],
    ["is not an object", { "tsconfig.json": "[]" }, /is not an object/],
    ["extends itself", { "tsconfig.json": '{ "extends": "./tsconfig.json" }' }, /extends itself/],
    ["extends a config that cannot be found", { "tsconfig.json": '{ "extends": "./missing.json" }' }, /extends .\/missing.json, which cannot be found/],
    ["has a malformed extends", { "tsconfig.json": '{ "extends": 7 }' }, /extends that is not a string or a string array/],
    ["has a compilerOptions that is not an object", { "tsconfig.json": '{ "compilerOptions": 1 }' }, /compilerOptions is not an object/],
    ["has a baseUrl that is not a string", { "tsconfig.json": '{ "compilerOptions": { "baseUrl": 1 } }' }, /baseUrl is not a string/],
    ["has a baseUrl that escapes the repository", { "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".." } }' }, /escapes the repository/],
    ["has paths that are not an object", { "tsconfig.json": '{ "compilerOptions": { "paths": [] } }' }, /paths is not an object/],
    ["has a paths entry that is not a string array", { "tsconfig.json": '{ "compilerOptions": { "paths": { "x": "y" } } }' }, /paths.x is not a string array/],
  ] as const)("refuses a tsconfig that %s, since its aliases would be unknown", (_case, files, message) => {
    const aliases = aliasesOver("tests/x.test.ts", files);
    expect(aliases.ok).toBe(false);
    if (aliases.ok) return;
    expect(aliases.error).toMatchObject({ kind: "unresolvable", reason: expect.stringMatching(message) });
  });
});

describe("config discovery", () => {
  it("nearestTsconfig walks up from the matrix test to the repository root", () => {
    expect(nearestTsconfig("a/b/t.test.ts", readerOf({ "a/tsconfig.json": "{}", "tsconfig.json": "{}" }))).toEqual({ ok: true, value: "a/tsconfig.json" });
    expect(nearestTsconfig("a/b/t.test.ts", readerOf({ "tsconfig.json": "{}" }))).toEqual({ ok: true, value: "tsconfig.json" });
    expect(nearestTsconfig("a/b/t.test.ts", readerOf({}))).toEqual({ ok: true, value: null });
  });

  it("extendedConfig tries the specifier, its .json and its tsconfig.json, relative or beneath the nearest node_modules", () => {
    expect(extendedConfig("a/tsconfig.json", "./base", readerOf({ "a/base.json": "{}" }))).toEqual({ ok: true, value: "a/base.json" });
    expect(extendedConfig("a/tsconfig.json", "pkg", readerOf({ "node_modules/pkg/tsconfig.json": "{}" }))).toEqual({ ok: true, value: "node_modules/pkg/tsconfig.json" });
    expect(extendedConfig("a/tsconfig.json", "pkg", readerOf({ "a/node_modules/pkg.json": "{}", "node_modules/pkg.json": "{}" }))).toEqual({ ok: true, value: "a/node_modules/pkg.json" });
    expect(extendedConfig("a/tsconfig.json", "../../x", readerOf({}))).toEqual({ ok: true, value: null });
  });

  it("a config the filesystem refuses is that read's infrastructure failure, never a config that is not there", () => {
    const refusal = { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: "a/tsconfig.json cannot be read: EACCES" } };
    expect(nearestTsconfig("a/b/t.test.ts", readerOf({ "tsconfig.json": "{}" }, new Set(["a/tsconfig.json"])))).toEqual({ ok: false, error: refusal });
    expect(pathAliasesOf("a/b/t.test.ts", readerOf({ "tsconfig.json": "{}" }, new Set(["a/tsconfig.json"])), jsonc)).toEqual({ ok: false, error: refusal });
    const parentRefused = pathAliasesOf("t.test.ts", readerOf({ "tsconfig.json": '{ "extends": "./base.json" }' }, new Set(["base.json"])), jsonc);
    expect(parentRefused).toMatchObject({ ok: false, error: { kind: "unreadable", failure: { kind: "repository-file-unreadable" } } });
  });
});

describe("moduleMappingOf (ADR-0143)", () => {
  const mappingOver = (file: string, files: Readonly<Record<string, string>>) => moduleMappingOf(file, readerOf(files), jsonc);

  it("reads the nearest tsconfig.json or jsconfig.json, TypeScript's first within a directory, with its paths and baseUrl", () => {
    expect(mappingOver("web/src/main.js", {
      "web/jsconfig.json": '{ "compilerOptions": { "baseUrl": "src", "paths": { "@/*": ["*"] } } }',
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }',
    })).toEqual(success({ aliases: [{ pattern: "@/*", targets: ["web/src/*"] }], baseUrl: "web/src" }));
    expect(mappingOver("src/main.ts", {
      "src/jsconfig.json": '{ "compilerOptions": { "baseUrl": "js" } }',
      "src/tsconfig.json": '{ "compilerOptions": { "baseUrl": "ts" } }',
    })).toEqual(success({ aliases: [], baseUrl: "src/ts" }));
  });

  it("is null when no config governs the file, and refused when the governing chain does not resolve", () => {
    expect(mappingOver("src/main.ts", {})).toEqual(success(null));
    expect(mappingOver("src/main.ts", { "tsconfig.json": '{ "extends": "./missing.json" }' })).toMatchObject({ ok: false, error: { kind: "unresolvable" } });
  });
});

describe("importAliasesIn", () => {
  const importAliases = (directory: string, files: Readonly<Record<string, string>>) => importAliasesIn(directory, readerOf(files), jsonc);
  const config = (compilerOptions: unknown) => JSON.stringify({ compilerOptions });

  it("puts baseUrl after the aliases, for the specifiers none of them matches", () => {
    const found = importAliases("web/src", { "web/jsconfig.json": config({ baseUrl: "src", paths: { "@/*": ["lib/*"] } }) });
    expect(found).toEqual(success([{ pattern: "@/*", targets: ["web/src/lib/*"] }, { pattern: "*", targets: ["web/src/*"] }]));
    const files = new Set(["web/src/pay.ts", "web/src/@/pay.ts"]);
    expect(resolveSpecifier("web/src/a.ts", "pay", found.ok ? found.value : [], files)).toBe("web/src/pay.ts");
    expect(resolveSpecifier("web/src/a.ts", "@/pay", found.ok ? found.value : [], files)).toBeNull();
  });

  it("resolves from the repository root where baseUrl names it", () => {
    const found = importAliases("", { "tsconfig.json": config({ baseUrl: "." }) });
    expect(resolveSpecifier("a.ts", "src/pay", found.ok ? found.value : [], new Set(["src/pay.ts"]))).toBe("src/pay.ts");
  });

  it("is empty without a config, or with one that maps nothing, and refused when the config does not resolve", () => {
    expect(importAliases("web", {})).toEqual(success([]));
    expect(importAliases("web", { "tsconfig.json": "{}" })).toEqual(success([]));
    expect(importAliases("web", { "tsconfig.json": "{" })).toMatchObject({ ok: false, error: { kind: "unresolvable" } });
  });
});
