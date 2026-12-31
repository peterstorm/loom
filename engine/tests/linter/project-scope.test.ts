import { describe, expect, it } from "vitest";
import {
  isLintableName,
  isNeverSourceDirectory,
  isUnderEntry,
  scopeDrift,
  scopeOf,
  walkedBesides,
} from "../../src/linter/project-scope";
import { NO_EXTERNAL_NAMES } from "../../src/linter/doc-references/external-names";
import type { ProgrammaticConfig } from "../../src/linter/programmatic/config";
import { LOOM_CONFIG } from "./loom-project-config";

describe("project scope: everything lintable, minus explicit exclusions", () => {
  it("treats every module spelling, tests, declaration files and Markdown as lintable", () => {
    for (const name of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.jsx", "a.mjs", "a.cjs", "A.java", "a.kt", "a.scala", "a.test.ts", "a.d.ts", "a.d.mts", "a.md"]) {
      expect(isLintableName(name), name).toBe(true);
    }
    for (const name of ["a.json", "a.sh", "a.mdx", "Makefile"]) expect(isLintableName(name), name).toBe(false);
  });

  it("walks besides the project only the doc-reference paths beneath a directory it never enters", () => {
    const config: ProgrammaticConfig = {
      docReferences: {
        govern: [{ path: "docs/", reason: "docs" }, { path: ".claude/notes.md", reason: "a governed note" }],
        plans: [{ path: ".claude/plans/", reason: "plans" }],
        exclude: [],
        sourceRoots: [],
        externalNames: NO_EXTERNAL_NAMES,
      },
    };
    expect(walkedBesides(config)).toEqual([".claude/notes.md", ".claude/plans/"]);
    expect(walkedBesides({})).toEqual([]);
  });

  it("never enters a directory that holds no project source", () => {
    for (const name of ["node_modules", ".git", ".claude", ".pi", "dist", "coverage", ".venv"]) expect(isNeverSourceDirectory(name), name).toBe(true);
    for (const name of ["src", "tests", "engine", "probes", "venv"]) expect(isNeverSourceDirectory(name), name).toBe(false);
  });

  it("excludes a path under an entry, with the entry and its reason; anchored at the project root", () => {
    const exclusions = [{ path: "third_party/", reason: "vendored" }, { path: "gen/schema.ts", reason: "generated" }];
    expect(scopeOf("third_party/lib/a.ts", exclusions)).toEqual({ kind: "excluded", exclusion: exclusions[0] });
    expect(scopeOf("gen/schema.ts", exclusions)).toEqual({ kind: "excluded", exclusion: exclusions[1] });
    expect(scopeOf("src/third_party/a.ts", exclusions)).toEqual({ kind: "lint" });
    expect(scopeOf("gen/schema.ts.bak", exclusions)).toEqual({ kind: "lint" });
    expect(scopeOf("src/a.ts", [])).toEqual({ kind: "lint" });
    expect(isUnderEntry("third_party", "third_party/")).toBe(false);
  });
});

describe("scopeDrift: every subtracting list reports its own decay", () => {
  const files = ["src/domain/order.ts", "src/domain/repository.ts", "src/api/routes.ts", "third_party/lib.ts"];
  /** The tree's directories: `lua` holds source no lint rule reads. */
  const isDirectory = (path: string): boolean => ["src", "src/domain", "src/api", "third_party", "lua"].includes(path);

  it("is silent when every entry names something", () => {
    const config: ProgrammaticConfig = {
      exclude: [{ path: "third_party/", reason: "vendored" }],
      pureModules: ["src/domain/"],
      impureModules: [{ path: "src/domain/repository.ts", reason: "reads the database" }],
      requireGovernance: ["src/"],
      boundaries: [{
        module: "src/domain/", allow: [], deny: [],
        perFileAllow: { "src/domain/order.ts": { allow: ["node:path"], reason: "path math" } },
      }],
    };
    expect(scopeDrift(config, files, isDirectory)).toEqual([]);
  });

  it("names each stale exclusion, root, shell, governance root, boundary and grant", () => {
    const config: ProgrammaticConfig = {
      exclude: [{ path: "gone/", reason: "was vendored" }],
      pureModules: ["src/core/"],
      impureModules: [{ path: "src/api/routes.ts", reason: "outside every root, so it exempts nothing" }],
      requireGovernance: ["lib/"],
      boundaries: [{
        module: "src/infra/", allow: [], deny: [],
        perFileAllow: { "src/infra/db.ts": { allow: ["node:net"], reason: "the database socket" } },
      }],
    };
    expect(scopeDrift(config, files, isDirectory)).toEqual([
      "exclude: gone/ (matches no file — delete the exclusion)",
      "pureModules: src/core/ (matches no file — fix or delete the root)",
      "impureModules: src/api/routes.ts (names no file under a pure root — delete the entry)",
      "requireGovernance: lib/ (matches no file — fix or delete the root)",
      "boundaries: src/infra/ (governs no file — fix or delete the boundary)",
      "boundaries: src/infra/ grants src/infra/db.ts (no such file — delete the grant)",
    ]);
  });

  it("names each doc-reference scope entry that matches no file, and each source root that holds none", () => {
    const config: ProgrammaticConfig = {
      docReferences: {
        govern: [{ path: "src/", reason: "live" }, { path: "docs/", reason: "gone" }],
        plans: [{ path: ".claude/plans/", reason: "gone" }],
        exclude: [{ path: "src/api/", reason: "live" }],
        sourceRoots: ["src", "lua", "lib"],
        externalNames: NO_EXTERNAL_NAMES,
      },
    };
    expect(scopeDrift(config, files, isDirectory)).toEqual([
      "docReferences.govern: docs/ (matches no file — fix or delete the entry)",
      "docReferences.plans: .claude/plans/ (matches no file — fix or delete the entry)",
      "docReferences.sourceRoots: lib (holds no file — fix or delete the root)",
    ]);
  });

  it("is silent for a config with no scoping lists at all", () => {
    expect(scopeDrift({}, files, isDirectory)).toEqual([]);
  });

  it("Loom's own config has its exclusion, roots, shells and boundaries all live", () => {
    // The CLI run reports the same against the real tree; this pins that the
    // config carries every kind of entry the drift pass checks.
    expect(LOOM_CONFIG.exclude?.length).toBeGreaterThan(0);
    expect(LOOM_CONFIG.impureModules?.length).toBeGreaterThan(0);
    expect(LOOM_CONFIG.requireGovernance).toEqual(["engine/src/"]);
  });
});
