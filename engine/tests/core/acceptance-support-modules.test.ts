/**
 * Acceptance Support Modules (ADR-0109, amending ADR-0088): an acceptance
 * file may reach its runtime seams through the modules it imports from its
 * own test directory, such as a shared world builder. The seam check reads
 * those modules as part of the file.
 */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import {
  acceptanceSupportModules,
  renderRuntimeSeamGaps,
  runtimeSeamGaps,
  type FrozenPathObservation,
} from "../../src/core/acceptance-contract";
import { sha256Hex } from "../../src/core/digest";
import { observeAcceptanceContracts } from "../../src/orchestration/frozen-path-observation";
import type { CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { digest, seen } from "../fixtures/acceptance-fixtures";

const DIR = "packages/host/src/__tests__/acceptance";
const ACCEPTANCE = `${DIR}/continuation.acceptance.test.ts`;
const OTHER_ACCEPTANCE = `${DIR}/other.acceptance.test.ts`;
const WORLD = `${DIR}/support/world.ts`;
const FAKES = `${DIR}/support/fakes.ts`;

const textsOf = (files: Readonly<Record<string, string>>) => (path: string): string | null => files[path] ?? null;

describe("acceptanceSupportModules", () => {
  it("follows relative imports inside the test directory, transitively, resolving an emitted .js to its .ts source", () => {
    const textOf = textsOf({
      [ACCEPTANCE]: 'import { buildWorld } from "./support/world.js";\nimport { serve } from "../../http/serve.js";',
      [WORLD]: 'export { fake } from "./fakes.js";\nimport { serve } from "../../../http/serve.js";',
      [FAKES]: "export const fake = 1;",
      "packages/host/src/http/serve.ts": "export const serve = () => 1;",
    });
    expect(acceptanceSupportModules(ACCEPTANCE, textOf)).toEqual([WORLD, FAKES]);
  });

  it("reads every import form, and ignores a commented import and a package import", () => {
    const textOf = textsOf({
      [ACCEPTANCE]: [
        'import type { World } from "./support/world";',
        'const lazy = await import("./support/fakes.js");',
        'import "./support/setup";',
        '// import { gone } from "./support/gone.js";',
        "/* import { also } from './support/also.js'; */",
        'import { z } from "zod";',
      ].join("\n"),
      [WORLD]: "",
      [FAKES]: "",
      [`${DIR}/support/setup/index.ts`]: "",
      [`${DIR}/support/gone.ts`]: "",
      [`${DIR}/support/also.ts`]: "",
    });
    expect(acceptanceSupportModules(ACCEPTANCE, textOf)).toEqual([WORLD, FAKES, `${DIR}/support/setup/index.ts`]);
  });

  it("takes the first readable source candidate, and skips an import nothing resolves", () => {
    const textOf = textsOf({
      [ACCEPTANCE]: 'import { a } from "./support/world.js";\nimport { b } from "./support/missing.js";',
      [`${DIR}/support/world.js`]: "",
      [WORLD]: "",
    });
    expect(acceptanceSupportModules(ACCEPTANCE, textOf)).toEqual([WORLD]);
  });

  it("follows nothing for an acceptance file outside a test directory, where its neighbours are production code", () => {
    const textOf = textsOf({
      "src/payload.acceptance.test.ts": 'import { run } from "./adapters/run.js";',
      "src/adapters/run.ts": "",
    });
    expect(acceptanceSupportModules("src/payload.acceptance.test.ts", textOf)).toEqual([]);
  });

  it("terminates on an import cycle and never lists the acceptance file itself", () => {
    const textOf = textsOf({
      [ACCEPTANCE]: 'import { w } from "./support/world.js";',
      [WORLD]: 'import { f } from "./fakes.js";\nimport { t } from "../continuation.acceptance.test.js";',
      [FAKES]: 'import { w } from "./world.js";',
    });
    expect(acceptanceSupportModules(ACCEPTANCE, textOf)).toEqual([WORLD, FAKES]);
  });

  it("resolves `.` and `..` to an index module, and follows neither a specifier that climbs out nor a string shaped like an import", () => {
    const SUPPORT_INDEX = `${DIR}/support/index.ts`;
    const ROOT_INDEX = `${DIR}/index.ts`;
    const textOf = textsOf({
      [ACCEPTANCE]: [
        'import { w } from "./support/world.js";',
        'import { s } from "./support/../../../http/serve.js";',
        "const quoted = \"import './support/fakes.js'\";",
        'const templated = `export * from "./support/fakes.js"`;',
      ].join("\n"),
      [WORLD]: 'import { index } from ".";\nimport { up } from "..";',
      [SUPPORT_INDEX]: "",
      [ROOT_INDEX]: "",
      [FAKES]: "",
      "packages/host/src/http/serve.ts": "",
    });
    expect(acceptanceSupportModules(ACCEPTANCE, textOf)).toEqual([WORLD, SUPPORT_INDEX, ROOT_INDEX]);
  });

  describe("over any import graph of modules inside and outside the test directory", () => {
    const MODULES = [
      `${DIR}/support/world.ts`,
      `${DIR}/support/fakes.ts`,
      `${DIR}/support/deep/clock.ts`,
      `${DIR}/peer.ts`,
      "packages/host/src/adapters/compose.ts",
      "packages/host/src/http/serve.ts",
    ] as const;
    const specifier = (from: string, to: string): string => {
      const relative = posix.relative(posix.dirname(from), to).replace(/\.ts$/, ".js");
      return relative.startsWith("../") ? relative : `./${relative}`;
    };
    const filesOf = (imports: readonly (readonly number[])[]): Record<string, string> => {
      const importing = [ACCEPTANCE, ...MODULES];
      return Object.fromEntries(importing.map((from, index) => [
        from,
        (imports[index] ?? []).map((target) => `import "${specifier(from, MODULES[target]!)}";`).join("\n"),
      ]));
    };
    const graph = fc.array(fc.array(fc.nat({ max: MODULES.length - 1 }), { maxLength: 4 }), {
      minLength: MODULES.length + 1,
      maxLength: MODULES.length + 1,
    });

    it("property: every support module is distinct, readable and strictly inside the test directory", () => {
      fc.assert(fc.property(graph, (imports) => {
        const files = filesOf(imports);
        const found = acceptanceSupportModules(ACCEPTANCE, textsOf(files));
        expect(new Set(found).size).toBe(found.length);
        expect(found).not.toContain(ACCEPTANCE);
        for (const path of found) {
          expect(path.startsWith(`${DIR}/`)).toBe(true);
          expect(files[path]).toBeDefined();
        }
      }));
    });

    it("property: the order a module lists its imports in changes no member of the set", () => {
      fc.assert(fc.property(graph, (imports) => {
        const reversed = imports.map((targets) => [...targets].reverse());
        const sorted = (files: Record<string, string>) => [...acceptanceSupportModules(ACCEPTANCE, textsOf(files))].sort();
        expect(sorted(filesOf(reversed))).toEqual(sorted(filesOf(imports)));
      }));
    });

    it("property: the shell observes exactly the support modules the core walk finds, over the observations and over the tree", () => {
      const contracts = [
        { types: { kind: "none", reason: "behaviour only" }, acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001"] }] },
      ] as const;
      fc.assert(fc.property(graph, (imports) => {
        const files = filesOf(imports);
        const root: string = canonicalTempDir("loom-support-agreement-");
        try {
          for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), text);
          }
          const observed = observeAcceptanceContracts(root as CanonicalRepositoryRoot, contracts);
          const textOf = (path: string): string | null => {
            const observation = observed.get(path);
            return observation?.kind === "digest" ? observation.text : null;
          };
          const walked = acceptanceSupportModules(ACCEPTANCE, textOf);
          expect([...observed.keys()]).toEqual([ACCEPTANCE, ...walked]);
          expect(walked).toEqual(acceptanceSupportModules(ACCEPTANCE, textsOf(files)));
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }), { numRuns: 30 });
    });
  });
});

describe("runtimeSeamGaps reads an acceptance file with its support modules", () => {
  const seamed = {
    acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001"] }],
    runtimeSeams: [{ symbol: "proxyToWorker", source: "uds-proxy" }, { symbol: "errorResponse", source: null }],
  } as const;
  const observations = (entries: Readonly<Record<string, string>>): ReadonlyMap<string, FrozenPathObservation> =>
    new Map(Object.entries(entries).map(([path, text]) => [path, seen(digest("b"), text)]));

  it("counts a seam a support module names in code, and still requires every seam", () => {
    const gaps = runtimeSeamGaps(seamed, observations({
      [ACCEPTANCE]: 'import { buildWorld } from "./support/world.js";\nbuildWorld();',
      [WORLD]: 'import { proxyToWorker } from "../../../supervisor/uds-proxy.js";\n// errorResponse\nproxyToWorker();',
    }));
    expect(gaps.map(({ seam }) => seam.symbol)).toEqual(["errorResponse"]);
    expect(gaps[0]?.supportModules).toEqual([WORLD]);
    expect(renderRuntimeSeamGaps(gaps)).toBe("acceptance tests must run through the production path; " +
      `'${ACCEPTANCE}' and its support modules ('${WORLD}') do not reference runtime seam errorResponse`);
  });

  it("does not count a production module the acceptance file imports, which is not a support module", () => {
    const gaps = runtimeSeamGaps(seamed, observations({
      [ACCEPTANCE]: 'import { compose } from "../../adapters/compose.js";\ncompose();',
      "packages/host/src/adapters/compose.ts": "proxyToWorker(); errorResponse();",
    }));
    expect(gaps.map(({ seam }) => seam.symbol)).toEqual(["proxyToWorker", "errorResponse"]);
    expect(gaps[0]?.supportModules).toEqual([]);
  });
});

describe("observeAcceptanceContracts", () => {
  it("observes every frozen path and, beside them, each acceptance file's readable support modules, never production code", () => {
    const root: string = canonicalTempDir("loom-support-observation-");
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    try {
      write(ACCEPTANCE, 'import { w } from "./support/world.js";\nimport { s } from "../../http/serve.js";');
      write(WORLD, 'import { f } from "./fakes.js";\nproxyToWorker();');
      write(FAKES, "export const f = 1;");
      write("packages/host/src/http/serve.ts", "proxyToWorker();");
      write(`${DIR}/support/linked-target.ts`, "");
      symlinkSync(join(root, `${DIR}/support/linked-target.ts`), join(root, `${DIR}/support/linked.ts`));
      write(OTHER_ACCEPTANCE, 'import { l } from "./support/linked.js";');
      const contracts = [
        { types: { kind: "none", reason: "behaviour only" }, acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001"] }] },
        { types: { kind: "none", reason: "behaviour only" }, acceptance: [{ path: OTHER_ACCEPTANCE, anchors: ["AS-002"] }] },
      ] as const;
      const observed = observeAcceptanceContracts(root as CanonicalRepositoryRoot, contracts);
      expect([...observed.keys()]).toEqual([ACCEPTANCE, OTHER_ACCEPTANCE, WORLD, FAKES]);
      expect(observed.get(WORLD)).toMatchObject({ kind: "digest", text: 'import { f } from "./fakes.js";\nproxyToWorker();' });

      // What a patch is about to write is seen in place of the file, and so are the modules it reaches (ADR-0215).
      const planned = 'import { f } from "./support/fakes.js"; // één\n';
      const overlaid = observeAcceptanceContracts(root as CanonicalRepositoryRoot, contracts, new Map([[ACCEPTANCE, planned]]));
      expect([...overlaid.keys()]).toEqual([ACCEPTANCE, OTHER_ACCEPTANCE, FAKES]);
      expect(overlaid.get(ACCEPTANCE)).toEqual({ kind: "digest", sha256: sha256Hex(planned), text: planned });
      expect(overlaid.get(OTHER_ACCEPTANCE)).toEqual(observed.get(OTHER_ACCEPTANCE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
