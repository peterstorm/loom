import { describe, it, expect } from "vitest";
import {
  extractImports,
  importGrammarOf,
  importsOfFile,
  resolveImportPath,
  checkBoundaryViolation,
  underPrefix,
  handler as boundaryHandler,
  toRepositoryRelative,
  ungovernedRoot,
  DEFAULT_BOUNDARIES,
  type BoundaryOptions,
  type BoundaryRule,
} from "../../../src/linter/programmatic/no-cross-boundary-imports";
import { LOOM_BOUNDARIES } from "../loom-project-config";

/** The rule under Loom's own boundaries (config.json) unless a test passes its own. */
const handler = (
  content: string,
  filePath: string,
  boundaries: readonly BoundaryRule[] = LOOM_BOUNDARIES,
  options?: BoundaryOptions,
) => boundaryHandler(content, filePath, boundaries, options);

describe("no-cross-boundary-imports: the generic default and governance", () => {
  it("ships no boundaries: a project with no config is governed by nothing", () => {
    expect(DEFAULT_BOUNDARIES).toEqual([]);
    expect(boundaryHandler(`import { x } from "../infra/db";\n`, "src/domain/order.ts")).toEqual([]);
  });

  const domain: readonly BoundaryRule[] = [{ module: "src/domain/", allow: ["src/domain/"], deny: [] }];
  const governed: BoundaryOptions = { requireGovernance: ["src/"], projectRoot: null };

  it("under requireGovernance, a file no boundary names is itself a violation", () => {
    const violations = boundaryHandler("export const x = 1;\n", "src/api/routes.ts", domain, governed);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.fixHint).toContain("Ungoverned module");
    expect(violations[0]?.fixHint).toContain('"src/api/routes.ts" lies under "src/"');
  });

  it("governs nothing outside its roots, and nothing a boundary already names", () => {
    expect(boundaryHandler("export const x = 1;\n", "scripts/tool.ts", domain, governed)).toEqual([]);
    expect(boundaryHandler("export const x = 1;\n", "src/domain/order.ts", domain, governed)).toEqual([]);
    expect(ungovernedRoot("src/domain/order.ts", domain, ["src/"])).toBeNull();
    expect(ungovernedRoot("src/api/routes.ts", domain, ["src/"])).toBe("src/");
  });

  it("relativizes an absolute path against the project root, so a root-relative governance prefix matches", () => {
    const options: BoundaryOptions = { requireGovernance: ["src/"], projectRoot: "/work/shop" };
    expect(boundaryHandler("export const x = 1;\n", "/work/shop/src/api/routes.ts", domain, options)).toHaveLength(1);
    expect(boundaryHandler(`import { db } from "../infra/db";\n`, "/work/shop/src/domain/order.ts", domain, options)).toHaveLength(1);
    expect(boundaryHandler("export const x = 1;\n", "/work/shop/tools/x.ts", domain, options)).toEqual([]);
  });

  describe("the project-relative frame: the project root first, the boundary prefixes as fallback", () => {
    const ungovernedName = (filePath: string, projectRoot: string | null): string | undefined =>
      boundaryHandler("export const x = 1;\n", filePath, domain, { requireGovernance: ["src/"], projectRoot })[0]?.fixHint;

    it("strips the root from an absolute path inside it (a trailing slash on the root is the same root)", () => {
      expect(ungovernedName("/work/shop/src/api/routes.ts", "/work/shop/")).toContain('"src/api/routes.ts" lies under "src/"');
    });

    it("recovers an absolute path outside the root, or with no root, from the boundary prefixes", () => {
      expect(ungovernedName("/elsewhere/src/domain/order.ts", "/work/shop")).toBeUndefined();
      expect(boundaryHandler(`import { db } from "../infra/db";\n`, "/elsewhere/src/domain/order.ts", domain,
        { requireGovernance: ["src/"], projectRoot: "/work/shop" })).toHaveLength(1);
      expect(boundaryHandler(`import { db } from "../infra/db";\n`, "/elsewhere/src/domain/order.ts", domain)).toHaveLength(1);
    });

    it("reads a Windows path in a Windows root with forward slashes", () => {
      expect(ungovernedName("C:\\work\\shop\\src\\api\\routes.ts", "C:\\work\\shop")).toContain('"src/api/routes.ts" lies under "src/"');
    });

    it("takes a relative path as project-relative, forward-slashed", () => {
      expect(ungovernedName("src\\api\\routes.ts", null)).toContain('"src/api/routes.ts" lies under "src/"');
    });
  });

  it("Loom governs every engine/src directory, and every top-level engine/src file", () => {
    for (const file of [
      "engine/src/handlers/helpers/orchestration.ts",
      "engine/src/machine/ledger.ts",
      "engine/src/utils/git.ts",
      "engine/src/cli.ts",
      "engine/src/config.ts",
      "engine/src/state-manager.ts",
      "engine/src/types.ts",
    ]) expect(ungovernedRoot(file, LOOM_BOUNDARIES, ["engine/src/"]), file).toBeNull();
  });

  it("Loom's boundaries point inward: no inner layer may import a handler or the CLI", () => {
    for (const file of ["engine/src/core/x.ts", "engine/src/machine/x.ts", "engine/src/utils/x.ts", "engine/src/orchestration/x.ts", "engine/src/parsers/x.ts", "engine/src/linter/x.ts"]) {
      expect(checkBoundaryViolation(file, "engine/src/handlers/helpers/orchestration", LOOM_BOUNDARIES), file).not.toBeNull();
      expect(checkBoundaryViolation(file, "engine/src/cli", LOOM_BOUNDARIES), file).not.toBeNull();
    }
    expect(checkBoundaryViolation("engine/src/handlers/x.ts", "engine/src/cli", LOOM_BOUNDARIES)).toContain("must not import");
    expect(checkBoundaryViolation("engine/src/utils/x.ts", "engine/src/orchestration/git-remediation", LOOM_BOUNDARIES)).not.toBeNull();
    expect(checkBoundaryViolation("engine/src/handlers/x.ts", "engine/src/orchestration/git-remediation", LOOM_BOUNDARIES)).toBeNull();
  });

  it("every Loom capability grant carries its reason", () => {
    for (const boundary of LOOM_BOUNDARIES) {
      for (const [file, grant] of [...Object.entries(boundary.perFileAllow ?? {}), ...Object.entries(boundary.perFileExactAllow ?? {})]) {
        expect(grant.reason.trim().length, `${boundary.module} → ${file}`).toBeGreaterThan(0);
      }
    }
  });
});

describe("no-cross-boundary-imports", () => {
  it("declares the audited SAX dependency for only the structured report parser", () => {
    expect(handler('import { SaxesParser } from "saxes";', "engine/src/core/structured-test-report.ts")).toEqual([]);
    expect(handler('import { SaxesParser } from "saxes";', "engine/src/core/defect-family-accounting.ts")).toHaveLength(1);
    expect(LOOM_BOUNDARIES.find(({ module }) => module === "engine/src/core/")?.perFileAllow?.["engine/src/core/structured-test-report.ts"]?.allow).toEqual(["saxes"]);
    // Exact package entry/subpath rejection is exercised by machine-purity's
    // executable closure gate; this older boundary policy matches prefixes.
  });
  it.each([
    ["engine/src/core/reviewer-contract.ts", "zod/v4"],
    ["engine/src/core/reviewer-protocol.ts", "jsonc-parser"],
  ])("grants only the exact consumed entrypoint to %s", (mod, entry) => {
    for (const file of [mod, `/checkout/${mod}`]) {
      expect(handler(`import { value } from "${entry}";`, file)).toEqual([]);
      for (const denied of [entry + "/other", entry + ".js", entry + "-extra", "zod", "zod/v4/core", "jsonc-parser/lib/umd/main.js", "node:fs", "node:crypto"]) {
        expect(handler(`import { value } from "${denied}";`, file), denied).toHaveLength(1);
      }
    }
    for (const sibling of ["engine/src/core/findings.ts", "engine/src/core/context-packets.ts", mod.replace(".ts", "-other.ts")]) {
      expect(handler(`import { value } from "${entry}";`, sibling)).toHaveLength(1);
    }
  });
  it("exact per-file grants cannot override explicit denials", () => {
    expect(checkBoundaryViolation("src/domain/a.ts", "pkg", [{
      module: "src/domain/", allow: [], deny: ["pkg"], perFileExactAllow: { "src/domain/a.ts": { allow: ["pkg"], reason: "audited entrypoint" } },
    }])).toContain("must not import");
  });
  describe("underPrefix", () => {
    it("matches directory prefixes (trailing slash) by containment", () => {
      expect(underPrefix("engine/src/core/x.ts", "engine/src/core/")).toBe(true);
      expect(underPrefix("engine/src/coreX/x.ts", "engine/src/core/")).toBe(false);
    });

    it("matches a bare file-stem only at a path boundary — not mid-segment siblings", () => {
      expect(underPrefix("engine/src/state-manager", "engine/src/state-manager")).toBe(true);
      expect(underPrefix("engine/src/state-manager.ts", "engine/src/state-manager")).toBe(true);
      expect(underPrefix("engine/src/state-manager/sub", "engine/src/state-manager")).toBe(true);
      // the sibling-collision the plain startsWith allowed:
      expect(underPrefix("engine/src/state-managerX/foo", "engine/src/state-manager")).toBe(false);
      expect(underPrefix("engine/src/state-manager-utils", "engine/src/state-manager")).toBe(false);
    });

    it("matches namespace prefixes (no embedded slash) by plain containment", () => {
      expect(underPrefix("node:fs", "node:")).toBe(true);
      expect(underPrefix("ts-pattern", "ts-pattern")).toBe(true);
    });
  });

  describe("extractImports", () => {
    const scriptImports = (content: string) => extractImports(content, "script");

    it("extracts ESM import from", () => {
      const content = `import { foo } from "../core/bar";`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("../core/bar");
      expect(imports[0].line).toBe(1);
    });

    it("extracts side-effect import", () => {
      const content = `import "node:path";`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("node:path");
    });

    it("extracts require", () => {
      const content = `const x = require("fs");`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("fs");
    });

    it("extracts dynamic import", () => {
      const content = `const mod = await import("./foo");`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("./foo");
    });

    it("skips comment lines", () => {
      const content = `// import { foo } from "bad";\nimport { bar } from "./ok";`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("./ok");
    });

    it("handles multi-line imports", () => {
      const content = `import {\n  foo,\n  bar,\n} from "../types";`;
      const imports = scriptImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("../types");
      expect(imports[0].line).toBe(4); // from is on line 4
    });

    it("returns empty for no imports", () => {
      const content = `const x = 42;\nconst y = x + 1;`;
      expect(scriptImports(content)).toHaveLength(0);
    });

    it("ignores the word 'from' inside a string literal", () => {
      // A union of domain terms is not an import. Matching the bare word
      // yielded the phantom specifier " | " and reported it as a
      // cross-boundary violation.
      const content = `type Change = "renamed-from" | "renamed-to" | "deleted";`;
      expect(scriptImports(content)).toHaveLength(0);
    });

    it("ignores 'import' and 'require' inside string literals", () => {
      const content = `const message = "cannot import \\"x\\"";\nconst other = "require(\\"y\\") is banned";`;
      expect(scriptImports(content)).toHaveLength(0);
    });

    it("still finds imports in every real form", () => {
      const content = [
        `import "./side-effect";`,
        `import { a } from "./named";`,
        `import * as ns from "./namespace";`,
        `const b = require("./required");`,
      ].join("\n");

      expect(scriptImports(content).map((entry) => entry.specifier)).toEqual([
        "./side-effect",
        "./named",
        "./namespace",
        "./required",
      ]);
    });
  });

  describe("checkBoundaryViolation", () => {
    it("allows relative imports within same module", () => {
      const result = checkBoundaryViolation(
        "engine/src/linter/loader.ts",
        "engine/src/linter/types",
        LOOM_BOUNDARIES
      );
      expect(result).toBeNull();
    });

    it("refuses linter importing from core, except the one test-file classification owner", () => {
      const result = checkBoundaryViolation(
        "engine/src/linter/loader.ts",
        "engine/src/core/validate-phase-order",
        LOOM_BOUNDARIES
      );
      expect(result).not.toBeNull();
      expect(result).toContain("may only import from");
      // INV-2: the linter shares the I6/I7 test-file classification instead of a copy.
      expect(checkBoundaryViolation(
        "engine/src/linter/programmatic/config.ts",
        "engine/src/core/test-file-classification",
        LOOM_BOUNDARIES
      )).toBeNull();
      expect(checkBoundaryViolation(
        "engine/src/linter/programmatic/config.ts",
        "engine/src/core/test-file-classification-extra",
        LOOM_BOUNDARIES
      )).not.toBeNull();
    });

    it("denies linter importing from handlers", () => {
      const result = checkBoundaryViolation(
        "engine/src/linter/executor.ts",
        "engine/src/handlers/pi-adapter",
        LOOM_BOUNDARIES
      );
      expect(result).not.toBeNull();
    });

    it("denies core importing from linter", () => {
      const result = checkBoundaryViolation(
        "engine/src/core/validate-phase-order.ts",
        "engine/src/linter/types",
        LOOM_BOUNDARIES
      );
      expect(result).not.toBeNull();
    });

    it("denies parsers importing from handlers", () => {
      const result = checkBoundaryViolation(
        "engine/src/parsers/parse-transcript.ts",
        "engine/src/handlers/dispatch",
        LOOM_BOUNDARIES
      );
      expect(result).not.toBeNull();
    });

    it("allows files outside boundary rules", () => {
      const result = checkBoundaryViolation(
        "scripts/lint-project.ts",
        "engine/src/linter/index",
        LOOM_BOUNDARIES
      );
      expect(result).toBeNull(); // scripts/ has no boundary rule and no governance root — allowed
    });

    it("allows a handler to import the linter's entry point, through the handlers boundary", () => {
      expect(checkBoundaryViolation("engine/src/handlers/pi-adapter.ts", "engine/src/linter/index", LOOM_BOUNDARIES)).toBeNull();
    });

    it("allows node: imports in linter", () => {
      const result = checkBoundaryViolation(
        "engine/src/linter/loader.ts",
        "node:fs",
        LOOM_BOUNDARIES
      );
      expect(result).toBeNull();
    });

    it("core grants node: builtins PER-MODULE, never blanket", () => {
      // A listed core module may import exactly its granted subpaths.
      const granted = checkBoundaryViolation(
        "engine/src/core/harness-resources.ts",
        "node:path",
        LOOM_BOUNDARIES
      );
      expect(granted).toBeNull();
      const grantedHash = checkBoundaryViolation(
        "engine/src/core/digest.ts",
        "node:crypto",
        LOOM_BOUNDARIES
      );
      expect(grantedHash).toBeNull();
      // A listed module reaching a NON-granted subpath is still refused:
      // node:fs is not on harness-resources's capability list.
      const ungranted = checkBoundaryViolation(
        "engine/src/core/harness-resources.ts",
        "node:fs",
        LOOM_BOUNDARIES
      );
      expect(ungranted).not.toBeNull();
      expect(ungranted).toContain("may only import from");
      // validate-phase-order's node:fs grant was WITHDRAWN when its artifact
      // reads became the injected ArtifactProbe port, and block-direct-edits's
      // went the same way when its `.active` roster read became the injected
      // ActiveRosterProbe. Re-adding an fs import in either must fail the lint
      // gate until the grant is re-reviewed.
      for (const withdrawnFrom of [
        "engine/src/core/validate-phase-order.ts",
        "engine/src/core/block-direct-edits.ts",
      ]) {
        expect(
          checkBoundaryViolation(withdrawnFrom, "node:fs", LOOM_BOUNDARIES),
          withdrawnFrom,
        ).not.toBeNull();
      }
      // An UNLISTED core module importing any node: builtin fails closed with
      // the capability message — a future I/O import must earn an entry.
      const unlisted = checkBoundaryViolation(
        "engine/src/core/findings.ts",
        "node:fs",
        LOOM_BOUNDARIES
      );
      expect(unlisted).not.toBeNull();
      expect(unlisted).toContain("per-module only");
      expect(unlisted).toContain("engine/src/core/findings.ts");
    });
  });

  describe("handler", () => {
    it("returns no violations for clean linter file", () => {
      const content = `import { type Rule } from "./types";\nimport { analyzeRegex } from "./safety";\n`;
      const violations = handler(content, "engine/src/linter/loader.ts");
      expect(violations).toHaveLength(0);
    });

    it("detects cross-boundary import", () => {
      const content = `import { validatePhaseOrder } from "../core/validate-phase-order";\n`;
      const violations = handler(content, "engine/src/linter/loader.ts");
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("no-cross-boundary-imports");
      expect(violations[0].line).toBe(1);
    });

    it("anti-vacuity: a violating import is reported and a clean file is not", () => {
      // The gate must never silently stop matching and report green. Through
      // the production defaults: a known-denied cross-boundary import yields
      // exactly one violation naming the boundary, and the same file's
      // in-boundary import yields none.
      const violating = handler(
        `import { parseTaskGraph } from "../state-manager";\n`,
        "engine/src/core/example.ts",
        LOOM_BOUNDARIES,
      );
      expect(violating).toHaveLength(1);
      expect(violating[0]?.rule).toBe("no-cross-boundary-imports");
      expect(violating[0]?.fixHint).toContain('"engine/src/state-manager" is not allowed');

      const clean = handler(
        `import { canonicalRecord } from "./orchestration-contract";\n`,
        "engine/src/core/example.ts",
        LOOM_BOUNDARIES,
      );
      expect(clean).toEqual([]);
    });

    it("returns empty for files without boundary rules", () => {
      const content = `import { anything } from "anywhere";\n`;
      const violations = handler(content, "some/other/file.ts");
      expect(violations).toHaveLength(0);
    });
  });
});

describe("no-cross-boundary-imports (extended)", () => {
  describe("extractImports — Java", () => {
    const javaImports = (content: string) => extractImports(content, "java");

    it("extracts Java package import", () => {
      const content = `import com.example.domain.User;`;
      const imports = javaImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("com.example.domain.User");
      expect(imports[0].line).toBe(1);
    });

    it("extracts Java static import", () => {
      const content = `import static org.junit.Assert.assertEquals;`;
      const imports = javaImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("org.junit.Assert.assertEquals");
    });

    it("extracts Java wildcard import", () => {
      const content = `import java.util.*;`;
      const imports = javaImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("java.util.*");
    });

    it("reads no import out of a string literal that says from '...'", () => {
      // A Java message like this one is not a TS `from '%s'` import. Read with
      // the script grammar it reported the specifier `%s` as a cross-boundary import.
      const content = [
        `throw new IOException("Failed to read export from '%s'".formatted(path));`,
        `log.debug("Added {} roles from '{}' to '{}'", n, client, role);`,
        `import com.example.domain.User;`,
      ].join("\n");
      expect(javaImports(content).map((entry) => entry.specifier)).toEqual(["com.example.domain.User"]);
    });

    it("chooses the grammar from the file extension the rule reads", () => {
      expect(importGrammarOf("src/main/java/com/example/Foo.java")).toBe("java");
      expect(importGrammarOf("src/foo.ts")).toBe("script");
      expect(importGrammarOf("src/foo.mjs")).toBe("script");
    });

    it("reads a file's imports in its own grammar", () => {
      const java = `String m = "read export from '%s'";\nimport com.example.domain.User;`;
      expect(importsOfFile("src/main/java/com/example/X.java", java).map((entry) => entry.specifier))
        .toEqual(["com.example.domain.User"]);
      expect(importsOfFile("src/x.ts", `import { a } from "./named";`).map((entry) => entry.specifier))
        .toEqual(["./named"]);
    });

    it("reports nothing for a Java message string inside a governed module", () => {
      const boundaries = [{ module: "src/main/java/com/example/diff/", allow: ["java.", "com.example.diff"], deny: [] }];
      const content = `package com.example.diff;\nclass X { String m = "read baseline from '%s'"; }\n`;
      expect(handler(content, "src/main/java/com/example/diff/X.java", boundaries)).toHaveLength(0);
    });

    it("skips Java imports inside block comments", () => {
      const content = `/*\nimport com.example.bad.Thing;\n*/\nimport com.example.good.Thing;`;
      const imports = javaImports(content);
      expect(imports).toHaveLength(1);
      expect(imports[0].specifier).toBe("com.example.good.Thing");
    });
  });

  describe("resolveImportPath", () => {
    it("returns bare specifiers as-is", () => {
      expect(resolveImportPath("src/foo.ts", "node:fs")).toBe("node:fs");
      expect(resolveImportPath("src/foo.ts", "ts-pattern")).toBe("ts-pattern");
    });

    it("resolves relative same-dir import", () => {
      const result = resolveImportPath("engine/src/linter/loader.ts", "./types");
      expect(result).toBe("engine/src/linter/types");
    });

    it("resolves relative parent-dir import", () => {
      const result = resolveImportPath("engine/src/linter/loader.ts", "../types");
      expect(result).toBe("engine/src/types");
    });

    it("resolves deep relative import", () => {
      const result = resolveImportPath("engine/src/linter/programmatic/index.ts", "../types");
      expect(result).toBe("engine/src/linter/types");
    });

    it("does not depend on process.cwd()", () => {
      // Same input always gives same output regardless of CWD
      const r1 = resolveImportPath("engine/src/linter/loader.ts", "./safety");
      const r2 = resolveImportPath("engine/src/linter/loader.ts", "./safety");
      expect(r1).toBe(r2);
      expect(r1).toBe("engine/src/linter/safety");
    });
  });

  describe("checkBoundaryViolation — allow enforcement", () => {
    it("blocks imports not in allow list", () => {
      const boundaries = [{
        module: "src/domain/",
        allow: ["./", "src/domain/", "java."],
        deny: [],
      }];
      const result = checkBoundaryViolation(
        "src/domain/model/User.ts",
        "src/infra/database",
        boundaries
      );
      expect(result).not.toBeNull();
      expect(result).toContain("may only import from");
    });

    it("allows imports matching allow list", () => {
      const boundaries = [{
        module: "src/domain/",
        allow: ["./", "src/domain/", "node:"],
        deny: [],
      }];
      const result = checkBoundaryViolation(
        "src/domain/model/User.ts",
        "node:path",
        boundaries
      );
      expect(result).toBeNull();
    });

    it("deny takes priority over allow", () => {
      const boundaries = [{
        module: "src/domain/",
        allow: ["./", "src/"],
        deny: ["src/infra/"],
      }];
      const result = checkBoundaryViolation(
        "src/domain/model/User.ts",
        "src/infra/db",
        boundaries
      );
      expect(result).not.toBeNull();
      expect(result).toContain("must not import");
    });
  });

  describe("handler — Java boundary enforcement", () => {
    it("detects Java import violating boundary", () => {
      const boundaries = [{
        module: "src/domain/",
        allow: ["./", "src/domain/", "java."],
        deny: ["com.example.infra"],
      }];
      const content = `import com.example.infra.DatabaseRepo;`;
      const violations = handler(content, "src/domain/model/User.java", boundaries);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("no-cross-boundary-imports");
    });

    it("allows Java imports matching allow list", () => {
      const boundaries = [{
        module: "src/domain/",
        allow: ["./", "src/domain/", "java."],
        deny: [],
      }];
      const content = `import java.util.List;\nimport java.time.Instant;`;
      const violations = handler(content, "src/domain/model/User.java", boundaries);
      expect(violations).toHaveLength(0);
    });
  });

  describe("absolute paths", () => {
    // lintFile resolves every path to absolute before calling a rule. Boundary
    // prefixes are repo-relative, so an unnormalized absolute path matched no
    // rule and the check returned "allow" for every file — failing OPEN.
    const content = `import { dispatch } from "../handlers/dispatch";`;

    it("enforces boundaries on the absolute path lintFile actually passes", () => {
      const violations = handler(
        content,
        "/home/dev/checkout/engine/src/core/thing.ts",
        LOOM_BOUNDARIES,
      );

      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("no-cross-boundary-imports");
    });

    it("agrees with the relative form for the same file", () => {
      const absolute = handler(content, "/home/dev/checkout/engine/src/core/thing.ts", LOOM_BOUNDARIES);
      const relative = handler(content, "engine/src/core/thing.ts", LOOM_BOUNDARIES);

      expect(absolute).toHaveLength(relative.length);
    });

    it("still allows a permitted import when the path is absolute", () => {
      const violations = handler(
        `import { parseSessionId } from "./block-direct-edits";`,
        "/home/dev/checkout/engine/src/core/thing.ts",
        LOOM_BOUNDARIES,
      );

      expect(violations).toHaveLength(0);
    });

    describe("toRepositoryRelative", () => {
      it("reduces an absolute path to its repo-relative form", () => {
        expect(toRepositoryRelative("/home/dev/checkout/engine/src/core/thing.ts", LOOM_BOUNDARIES))
          .toBe("engine/src/core/thing.ts");
      });

      it("leaves an already-relative path untouched", () => {
        expect(toRepositoryRelative("engine/src/core/thing.ts")).toBe("engine/src/core/thing.ts");
      });

      it("resolves against the innermost checkout when one is nested in another", () => {
        expect(toRepositoryRelative("/srv/engine/src/core/checkout/engine/src/core/thing.ts", LOOM_BOUNDARIES))
          .toBe("engine/src/core/thing.ts");
      });

      it("returns a path under no boundary unchanged", () => {
        expect(toRepositoryRelative("/home/dev/checkout/scripts/tool.ts", LOOM_BOUNDARIES))
          .toBe("/home/dev/checkout/scripts/tool.ts");
      });
    });
  });
});
