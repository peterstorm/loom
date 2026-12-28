/** Which imports name a package from outside the repository (loom#295): by what the manifests above a file declare. */
import { builtinModules } from "node:module";
import { describe, expect, it } from "vitest";
import { namesOutside, outsidePackagesOf } from "../../src/core/outside-packages";
import type { ReadModule } from "../../src/core/owner-verification/types";

const reading = (manifests: Readonly<Record<string, unknown>>): ReadModule => (path) => {
  if (!(path in manifests)) return { kind: "absent" };
  const manifest = manifests[path];
  return manifest === null
    ? { kind: "unreadable", failure: { kind: "repository-file-unreadable", detail: `${path} cannot be read: EACCES` } }
    : { kind: "text", text: typeof manifest === "string" ? manifest : JSON.stringify(manifest) };
};
/** Which of `specifiers` a file of `directory` takes from outside. */
const outside = (manifests: Readonly<Record<string, unknown>>, specifiers: readonly string[], directory = "") => {
  const packages = outsidePackagesOf(directory, reading(manifests));
  return specifiers.filter((specifier) => namesOutside(specifier, packages));
};

describe("namesOutside", () => {
  it("knows the runtime's own modules, and any name with a scheme", () => {
    const own = ["fs", "fs/promises", "node:test", "bun:test", "https://esm.sh/x", "npm:x"];
    expect(outside({}, [...own, "x", "/src/x", "#x", "@/x", "@scope/x", "fs/x"])).toEqual(own);
    const published = builtinModules.filter((name) => !name.startsWith("_"));
    expect(outside({}, published)).toEqual(published);
  });

  it.each(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])("knows a package of %s, and every module of it", (field) => {
    expect(outside({ "package.json": { [field]: { react: "19", "@acme/ui": "^1" } } }, ["react", "react/jsx-runtime", "@acme/ui", "@acme/ui/button", "react-dom", "@acme/kit", "@acme"]))
      .toEqual(["react", "react/jsx-runtime", "@acme/ui", "@acme/ui/button"]);
  });

  it("knows a package by the types declared for it", () => {
    expect(outside({ "package.json": { devDependencies: { "@types/mdast": "4", "@types/acme__ui": "1" } } }, ["mdast", "@acme/ui/button", "@acme/kit"])).toEqual(["mdast", "@acme/ui/button"]);
  });

  it("asks every manifest from the file's directory up, and none beside or below it", () => {
    const manifests = { "package.json": { dependencies: { a: "1" } }, "app/package.json": { dependencies: { b: "1" } }, "app/web/package.json": { dependencies: { c: "1" } }, "lib/package.json": { dependencies: { d: "1" } } };
    expect(outside(manifests, ["a", "b", "c", "d"], "app")).toEqual(["a", "b"]);
    expect(outside(manifests, ["a", "b", "c", "d"], "app/web")).toEqual(["a", "b", "c"]);
  });

  it.each(["workspace:*", "file:../core", "link:../core", "portal:../core"])("does not take a package at %s for one from outside, whatever another manifest says", (version) => {
    expect(outside({ "app/package.json": { dependencies: { core: version, react: "19" } }, "package.json": { dependencies: { core: "^1" } } }, ["core", "core/x", "react"], "app")).toEqual(["react"]);
    expect(outside({ "app/package.json": { dependencies: { core: "^1" } }, "package.json": { devDependencies: { core: version } } }, ["core"], "app")).toEqual([]);
  });

  it("does not take the package a manifest describes for one from outside", () => {
    expect(outside({ "package.json": { name: "self", imports: { "#x": "./x.js" }, dependencies: {} } }, ["self", "self/x", "#x"])).toEqual([]);
  });
});

describe("outsidePackagesOf", () => {
  it("says which manifest it could not read, and keeps what the others declare", () => {
    const packages = outsidePackagesOf("app/web", reading({ "app/web/package.json": "{", "app/package.json": [], "package.json": { dependencies: { a: "1" } } }));
    expect(packages.unread).toEqual([expect.stringMatching(/^app\/web\/package\.json does not parse: ./), "app/package.json is not an object"]);
    expect(namesOutside("a", packages)).toBe(true);
    expect(outsidePackagesOf("", reading({ "package.json": null })).unread).toEqual(["package.json cannot be read: EACCES"]);
  });

  it("finds nothing declared where a manifest declares it in another shape", () => {
    expect(outside({ "package.json": { dependencies: ["a"], devDependencies: null, peerDependencies: { b: 1 } } }, ["a", "0", "b"])).toEqual([]);
  });
});
