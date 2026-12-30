import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseProjectConfig,
  projectRootOf,
  projectRulesLayout,
  EMPTY_CONFIG,
  PROGRAMMATIC_CONFIG_KEYS,
  type ProgrammaticConfig,
} from "../../../src/linter/programmatic/config";
import { createProgrammaticRules } from "../../../src/linter/programmatic";
import { NO_EXTERNAL_NAMES } from "../../../src/linter/doc-references/external-names";
import { authoritativeLintContext, loadProjectConfig, loadRules } from "../../../src/linter/loader";
import { isProgrammaticRule } from "../../../src/linter/types";
import { LOOM_RULES_DIR, REPO_ROOT } from "../loom-project-config";
import { excludePatterns } from "../exclude-patterns";

const LOOM_DEFAULT_RULES = join(REPO_ROOT, "lint-rules");

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "lint-config-"));
}

describe("programmatic config loader", () => {
  it("returns EMPTY_CONFIG when configDir is null", () => {
    expect(loadProjectConfig(null)).toEqual(EMPTY_CONFIG);
  });

  it("returns EMPTY_CONFIG when config.json doesn't exist", () => {
    const dir = makeTempDir();
    expect(loadProjectConfig(dir)).toEqual(EMPTY_CONFIG);
  });

  it("throws when config.json is inaccessible instead of silently disabling policy", () => {
    const dir = makeTempDir();
    const configPath = join(dir, "config.json");
    symlinkSync(configPath, configPath);

    expect(() => loadProjectConfig(dir)).toThrow(/Cannot read linter config.*ELOOP/i);
  });

  it("parses boundaries from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      boundaries: [
        { module: "src/domain/", allow: ["./"], deny: ["src/infra/"] }
      ]
    }));

    const config = loadProjectConfig(dir);
    expect(config.boundaries).toHaveLength(1);
    expect(config.boundaries![0].module).toBe("src/domain/");
    expect(config.boundaries![0].deny).toEqual(["src/infra/"]);
  });

  it("parses pureModules from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      pureModules: ["src/domain/", "src/domain/model/"]
    }));

    const config = loadProjectConfig(dir);
    expect(config.pureModules).toEqual(["src/domain/", "src/domain/model/"]);
  });

  it("parses maxFunctionLines from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      maxFunctionLines: 30
    }));

    const config = loadProjectConfig(dir);
    expect(config.maxFunctionLines).toBe(30);
  });

  it("parses excludeFromMaxLines from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      excludeFromMaxLines: [".test.java", ".spec.ts"]
    }));

    const config = loadProjectConfig(dir);
    expect(config.excludeFromMaxLines).toEqual(excludePatterns(".test.java", ".spec.ts"));
  });

  it("throws on malformed JSON (fail-closed)", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), "not json {{{");

    expect(() => loadProjectConfig(dir)).toThrow("Malformed linter config");
  });

  it("throws on non-object JSON (fail-closed)", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), "[]");

    expect(() => loadProjectConfig(dir)).toThrow("expected a JSON object");
  });

  it("throws on invalid boundaries structure", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      boundaries: "not-an-array"
    }));

    expect(() => loadProjectConfig(dir)).toThrow("'boundaries' must be an array");
  });

  it("throws on invalid boundary entry", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      boundaries: [{ module: "foo/" }]  // missing allow/deny
    }));

    expect(() => loadProjectConfig(dir)).toThrow("boundaries[0].allow must be an array");
  });

  it("throws on an empty boundary module (would match every file, then allowlist-fail all)", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      boundaries: [{ module: "", allow: ["./"], deny: [] }]
    }));

    expect(() => loadProjectConfig(dir)).toThrow("boundaries[0].module must be a non-empty string");
  });

  it("throws on invalid maxFunctionLines", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      maxFunctionLines: -1
    }));

    expect(() => loadProjectConfig(dir)).toThrow("must be a positive integer");
  });

  it("throws on a non-integer maxFunctionLines", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      maxFunctionLines: 12.5
    }));

    expect(() => loadProjectConfig(dir)).toThrow("must be a positive integer");
  });

  it("allows empty config object (all optional)", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), "{}");

    const config = loadProjectConfig(dir);
    expect(config).toEqual({});
  });

  it("refuses an unknown key by name — a typo must not silently fall back to the default scope", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ exlude: [], pureModule: ["src/"] }));

    expect(() => loadProjectConfig(dir)).toThrow(/unknown keys 'exlude', 'pureModule'/);
  });

  it("refuses an unknown key inside a boundary, an exemption or a grant", () => {
    const refused = (json: unknown) => parseProjectConfig(json, "config.json");
    expect(refused({ boundaries: [{ module: "src/a/", allow: [], deny: [], perFileAlow: {} }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("'perFileAlow'") });
    expect(refused({ exclude: [{ path: "vendor-js/", reason: "vendored", why: "x" }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("'why'") });
    expect(refused({ boundaries: [{ module: "src/a/", allow: [], deny: [], perFileAllow: { "src/a/x.ts": { allow: ["node:fs"], reason: "r", extra: 1 } } }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("'extra'") });
  });

  it("holds exactly the keys the document carries — an absent key is absent, never present as undefined", () => {
    const parsed = parseProjectConfig({ maxFunctionLines: 40, boundaries: [{ module: "src/a/", allow: [], deny: [] }] }, "config.json");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.keys(parsed.value)).toEqual(["boundaries", "maxFunctionLines"]);
    expect(Object.keys(parsed.value.boundaries?.[0] ?? {})).toEqual(["module", "allow", "deny"]);
    expect(Object.keys(parseProjectConfig({}, "config.json"))).toEqual(["ok", "value"]);
    expect(parseProjectConfig({}, "config.json")).toStrictEqual({ ok: true, value: {} });
  });

  it("names every known key in the refusal, and accepts each of them", () => {
    const result = parseProjectConfig({ bogus: 1 }, "config.json");
    expect(result.ok).toBe(false);
    if (!result.ok) for (const key of PROGRAMMATIC_CONFIG_KEYS) expect(result.error).toContain(key);
  });
});

describe("scoping config: exclusions, purity roots and shells, governance", () => {
  const parse = (json: unknown) => parseProjectConfig(json, "config.json");

  it("parses exclusions and impure shells as { path, reason } pairs", () => {
    const result = parse({
      exclude: [{ path: "third_party/", reason: "vendored upstream" }],
      pureModules: ["src/domain/"],
      impureModules: [{ path: "src/domain/repository.ts", reason: "reads the database" }],
      requireGovernance: ["src/"],
    });
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({
        exclude: [{ path: "third_party/", reason: "vendored upstream" }],
        pureModules: ["src/domain/"],
        impureModules: [{ path: "src/domain/repository.ts", reason: "reads the database" }],
        requireGovernance: ["src/"],
      }),
    });
  });

  it.each([
    [{ exclude: [{ path: "vendor-js/" }] }, "reason must be a non-empty string"],
    [{ exclude: [{ path: "vendor-js/", reason: "  " }] }, "reason must be a non-empty string"],
    [{ impureModules: [{ path: "src/a.ts", reason: "" }] }, "reason must be a non-empty string"],
    [{ exclude: ["vendor-js/"] }, "expected a JSON object"],
    [{ exclude: [{ path: "a/", reason: "x" }, { path: "a/", reason: "y" }] }, "lists 'a/' twice"],
  ])("refuses an exemption without its justification: %j", (json, message) => {
    expect(parse(json)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });

  it.each([
    [{ pureModules: ["packages/*/src/"] }, "is a glob"],
    [{ exclude: [{ path: "engine/**", reason: "x" }] }, "is a glob"],
    [{ pureModules: ["/abs/src/"] }, "must be project-relative"],
    [{ impureModules: [{ path: "./src/a.ts", reason: "x" }] }, "must be project-relative"],
    [{ pureModules: [""] }, "non-empty strings"],
  ])("refuses a path that would silently match the wrong set: %j", (json, message) => {
    expect(parse(json)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });

  it("parses excludeFromMaxLines into file suffixes and directories", () => {
    expect(parse({ excludeFromMaxLines: ["Test.java", "apps/", "src\\gen\\"] })).toEqual({
      ok: true,
      value: {
        excludeFromMaxLines: [
          { kind: "suffix", suffix: "Test.java" },
          { kind: "directory", segments: "/apps/" },
          { kind: "directory", segments: "/src/gen/" },
        ],
      },
    });
  });

  it.each([
    [{ excludeFromMaxLines: ["Test.java", "/"] }, "excludeFromMaxLines[1] '/' names no directory"],
    [{ excludeFromMaxLines: ["**/*.test.ts"] }, "excludeFromMaxLines[0] '**/*.test.ts' is a glob"],
    [{ excludeFromMaxLines: ["Test.java", "./src/"] }, "excludeFromMaxLines[1] './src/' holds an empty, '.' or '..' segment"],
    [{ excludeFromMaxLines: [""] }, "non-empty strings"],
    [{ excludeFromMaxLines: "Test.java" }, "must be an array"],
  ])("refuses a max-lines exclusion that would not mean what its author wrote: %j", (json, message) => {
    expect(parse(json)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });

  it("refuses an empty governance scope — it would govern nothing", () => {
    expect(parse({ requireGovernance: [] })).toMatchObject({ ok: false, error: expect.stringContaining("must not be empty") });
  });

  it("parses per-file capability grants with their reasons, and refuses a grant without one", () => {
    const grant = { allow: ["node:path"], reason: "pure path math" };
    expect(parse({ boundaries: [{ module: "src/a/", description: "the a layer", allow: [], deny: [], perFileAllow: { "src/a/x.ts": grant } }] }))
      .toEqual({ ok: true, value: expect.objectContaining({ boundaries: [expect.objectContaining({ description: "the a layer", perFileAllow: { "src/a/x.ts": grant } })] }) });
    expect(parse({ boundaries: [{ module: "src/a/", allow: [], deny: [], perFileAllow: { "src/a/x.ts": { allow: ["node:path"] } } }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("every capability grant states why") });
  });

  it("refuses a grant that could never apply: a directory, or a file outside the boundary's module", () => {
    const grant = { allow: ["node:fs"], reason: "r" };
    expect(parse({ boundaries: [{ module: "src/a/", allow: [], deny: [], perFileAllow: { "src/a/sub/": grant } }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("must name one file") });
    expect(parse({ boundaries: [{ module: "src/a/", allow: [], deny: [], perFileAllow: { "src/b/x.ts": grant } }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("outside 'src/a/'") });
  });

  it("Loom's own config parses under the strict loader", () => {
    const config = loadProjectConfig(LOOM_RULES_DIR);
    expect(config.requireGovernance).toEqual(["engine/src/"]);
    expect(config.exclude?.length).toBeGreaterThan(0);
  });

  // Both fields were declared on ProgrammaticConfig and read by
  // createProgrammaticRules, but the parser never looked at them — a project
  // that set either got the built-in default with no error and no log. These
  // pin the read, and the two rejection cases pin the fail-closed contract the
  // silent drop was violating.
  it("parses maxDiscriminantBranches from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ maxDiscriminantBranches: 2 }));

    expect(loadProjectConfig(dir).maxDiscriminantBranches).toBe(2);
  });

  it("parses discriminantTags from config.json", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ discriminantTags: ["kind", "state"] }));

    expect(loadProjectConfig(dir).discriminantTags).toEqual(["kind", "state"]);
  });

  it("throws on a non-integer maxDiscriminantBranches", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ maxDiscriminantBranches: 0 }));

    expect(() => loadProjectConfig(dir)).toThrow("'maxDiscriminantBranches' must be a positive integer");
  });

  it.each([0, -3, 1.5, "100", null])("refuses %j as either no-duplicate-block threshold: the detector receives a positive integer or nothing", (raw) => {
    for (const key of ["duplicateBlockMinTokens", "duplicateBlockMinLines"]) {
      expect(parseProjectConfig({ [key]: raw }, "config.json")).toEqual({
        ok: false,
        error: `config.json: '${key}' must be a positive integer`,
      });
    }
  });

  it("carries the no-duplicate-block thresholds through as parsed", () => {
    expect(parseProjectConfig({ duplicateBlockMinTokens: 60, duplicateBlockMinLines: 1 }, "config.json"))
      .toEqual({ ok: true, value: { duplicateBlockMinTokens: 60, duplicateBlockMinLines: 1 } });
  });

  it("throws on discriminantTags entries that are not non-empty strings", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ discriminantTags: ["kind", ""] }));

    expect(() => loadProjectConfig(dir)).toThrow("'discriminantTags' entries must be non-empty strings");
  });

  it("carries a configured discriminant limit through to the rule that reads it", () => {
    // The end-to-end path the silent drop broke: config → createProgrammaticRules
    // → handler. Two branches are under the default of 3 and over a limit of 2.
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ maxDiscriminantBranches: 2 }));
    const source = [
      `function f(r) {`,
      `  if (r.kind === "a") {`,
      `    a();`,
      `  } else if (r.kind === "b") {`,
      `    b();`,
      `  }`,
      `}`,
    ].join("\n");
    const rule = (config: ProgrammaticConfig) =>
      createProgrammaticRules(authoritativeLintContext(config, null)).find((r) => r.name === "exhaustive-discriminant-branching")!;

    expect(rule(EMPTY_CONFIG).handler(source, "engine/src/core/example.ts")).toEqual([]);
    expect(rule(loadProjectConfig(dir)).handler(source, "engine/src/core/example.ts")).toHaveLength(1);
  });

  it("full config with all fields works", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      boundaries: [
        { module: "src/main/java/com/example/domain/", allow: ["./"], deny: ["com.example.infra"] }
      ],
      pureModules: ["src/main/java/com/example/domain/"],
      maxFunctionLines: 40,
      excludeFromMaxLines: [".test.java"],
      maxDiscriminantBranches: 4,
      discriminantTags: ["kind"]
    }));

    const config = loadProjectConfig(dir);
    expect(config.boundaries).toHaveLength(1);
    expect(config.pureModules).toHaveLength(1);
    expect(config.maxFunctionLines).toBe(40);
    expect(config.excludeFromMaxLines).toEqual(excludePatterns(".test.java"));
    expect(config.maxDiscriminantBranches).toBe(4);
    expect(config.discriminantTags).toEqual(["kind"]);
  });
});

describe("totality config: scope, baselines and the project root they are written against", () => {
  const UNPROVEN = [
    `function name(x: Event): string {`,
    `  switch (x.kind) {`,
    `    case "a": return "a";`,
    `    case "b": return "b";`,
    `  }`,
    `  return "?";`,
    `}`,
  ].join("\n");

  /** A target project in the Claude Code layout, with `config` as its linter config. */
  function project(config: Record<string, unknown>): Readonly<{ root: string; rulesDir: string }> {
    const root = mkdtempSync(join(tmpdir(), "lint-project-"));
    const rulesDir = join(root, ".claude/linter/rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, "config.json"), JSON.stringify(config));
    return { root, rulesDir };
  }

  it("parses both baselines and a narrowed switch scope", () => {
    const { rulesDir } = project({
      switchTotalityModules: ["src/domain/"],
      switchTotalityBaseline: ["src/domain/order.ts::x.kind"],
      discriminantBranchingBaseline: ["src/domain/order.ts::event.kind"],
    });
    expect(loadProjectConfig(rulesDir)).toEqual({
      switchTotalityModules: ["src/domain/"],
      switchTotalityBaseline: ["src/domain/order.ts::x.kind"],
      discriminantBranchingBaseline: ["src/domain/order.ts::event.kind"],
    });
  });

  it.each([
    ["no separator", "src/domain/order.ts"],
    ["no path", "::x.kind"],
    ["no key", "src/domain/order.ts::"],
  ])("refuses a baseline entry with %s — it could never match a site, and has no path to read back", (_shape, entry) => {
    for (const key of ["switchTotalityBaseline", "discriminantBranchingBaseline", "duplicateBlockBaseline", "wireCastBaseline", "unreadFailureBaseline", "docReferenceBaseline", "maxFunctionLinesBaseline"]) {
      expect(parseProjectConfig({ [key]: ["src/a.ts::ok", entry] }, "config.json")).toEqual({
        ok: false,
        error: `config.json: ${key}[1] '${entry}' must be 'path::key' — a project-relative path, '::', then what the rule flagged there`,
      });
    }
  });

  it("refuses an EMPTY switch scope — it would silently match nothing", () => {
    const { rulesDir } = project({ switchTotalityModules: [] });
    expect(() => loadProjectConfig(rulesDir)).toThrow("'switchTotalityModules' must not be empty");
  });

  it.each([
    [".claude/linter/rules"],
    [".pi/linter/rules"],
  ])("finds the project root above a %s directory", (layout) => {
    expect(projectRootOf(`/work/shop/${layout}`)).toBe("/work/shop");
  });

  it("finds no project root above an unknown layout, or with no rules directory", () => {
    expect(projectRootOf("/work/shop/lint")).toBeNull();
    expect(projectRootOf(null)).toBeNull();
  });

  it.each([
    [[], null],
    [[".pi/linter/rules"], ".pi/linter/rules"],
    [[".claude/linter/rules"], ".claude/linter/rules"],
    [[".claude/linter/rules", ".pi/linter/rules"], ".claude/linter/rules"],
  ] as const)("reads ONE rules directory, the same under every harness: present %j → %s", (present, expected) => {
    expect(projectRulesLayout((layout) => (present as readonly string[]).includes(layout))).toBe(expected);
  });

  it("excuses a target project's baselined switch through the production loader, and only that one", () => {
    // The path a target repository takes: an absolute file path, a rules
    // directory in the harness layout, and a baseline keyed relative to the
    // project root. Keys used to be relative to loom's own directory names, so
    // a target project's baseline could never match.
    const { root, rulesDir } = project({ switchTotalityBaseline: ["src/domain/order.ts::x.kind"] });
    const rule = loadRules(LOOM_DEFAULT_RULES, rulesDir, "immediate")
      .filter(isProgrammaticRule)
      .find((candidate) => candidate.name === "switch-totality")!;
    expect(rule.handler(UNPROVEN, join(root, "src/domain/order.ts"))).toEqual([]);
    expect(rule.handler(UNPROVEN, join(root, "src/domain/invoice.ts"))).toHaveLength(1);
  });

  it("parses the wire-cast baseline, and excuses a target project's baselined site through the production loader — only that one", () => {
    const baseline = ["src/orders/load.ts::as Order", "src/orders/load.ts::order: Order"];
    const { root, rulesDir } = project({ wireCastBaseline: baseline });
    expect(loadProjectConfig(rulesDir)).toEqual({ wireCastBaseline: baseline });
    const rule = loadRules(LOOM_DEFAULT_RULES, rulesDir, "immediate")
      .filter(isProgrammaticRule)
      .find((candidate) => candidate.name === "no-wire-cast")!;
    const source = "const head = JSON.parse(text) as Order;\nconst order: Order = await response.json();";
    expect(rule.handler(source, join(root, "src/orders/load.ts"))).toEqual([]);
    expect(rule.handler(source, join(root, "src/orders/save.ts"))).toHaveLength(2);
    expect(rule.handler(`${source}\nconst tail = JSON.parse(text) as Order;`, join(root, "src/orders/load.ts")).map(({ line }) => line))
      .toEqual([3]);
  });

  it("applies no-wire-cast to a target project with no config at all, in TypeScript only", () => {
    const rule = createProgrammaticRules(authoritativeLintContext(EMPTY_CONFIG, null)).find((candidate) => candidate.name === "no-wire-cast")!;
    expect(rule.handler("const order = JSON.parse(text) as Order;", "/work/shop/src/orders/load.ts")).toHaveLength(1);
    expect(rule.tier).toBe("immediate");
    expect(rule.extensions).toEqual([".ts", ".tsx", ".mts", ".cts"]);
  });

  it("parses the unread-failure baseline, and excuses a target project's baselined site through the production loader — only that one", () => {
    const baseline = ["src/orders/load.ts::.catch()", "src/orders/load.ts::catch", "src/orders/load.ts::found.ok"];
    const { root, rulesDir } = project({ unreadFailureBaseline: baseline });
    expect(loadProjectConfig(rulesDir)).toEqual({ unreadFailureBaseline: baseline });
    const rule = loadRules(LOOM_DEFAULT_RULES, rulesDir, "immediate")
      .filter(isProgrammaticRule)
      .find((candidate) => candidate.name === "no-unread-failure")!;
    const source = "const found = lookUp(id);\nexport const order = found.ok ? found.value : null;\ntry { load(); } catch { skip(); }\nawait load().catch(() => null);";
    expect(rule.handler(source, join(root, "src/orders/load.ts"))).toEqual([]);
    expect(rule.handler(source, join(root, "src/orders/save.ts")).map(({ line }) => line)).toEqual([2, 3, 4]);
    expect(rule.handler(`${source}\ntry { save(); } catch { skip(); }`, join(root, "src/orders/load.ts")).map(({ line }) => line)).toEqual([5]);
  });

  it("applies no-unread-failure to a target project with no config at all, in TypeScript only", () => {
    const rule = createProgrammaticRules(authoritativeLintContext(EMPTY_CONFIG, null)).find((candidate) => candidate.name === "no-unread-failure")!;
    expect(rule.handler("load().catch(() => null);", "/work/shop/src/orders/load.ts")).toHaveLength(1);
    expect(rule.tier).toBe("immediate");
    expect(rule.extensions).toEqual([".ts", ".tsx", ".mts", ".cts"]);
  });

  it("applies switch-totality to a target project with no config at all", () => {
    const rule = createProgrammaticRules(authoritativeLintContext(EMPTY_CONFIG, null)).find((candidate) => candidate.name === "switch-totality")!;
    expect(rule.handler(UNPROVEN, "/work/shop/src/domain/order.ts")).toHaveLength(1);
  });
});

describe("doc-reference config: the governed scope and its baseline", () => {
  const parse = (json: unknown) => parseProjectConfig(json, "config.json");
  const reasoned = (path: string) => ({ path, reason: "why" });

  it("parses the scope, every list but govern optional, a source root's trailing slash dropped", () => {
    expect(parse({
      docReferences: { govern: [reasoned("docs/")], sourceRoots: ["engine/src/", "engine"] },
      docReferenceBaseline: ["docs/a.md::gone.md"],
    })).toEqual({
      ok: true,
      value: {
        docReferences: { govern: [reasoned("docs/")], plans: [], exclude: [], sourceRoots: ["engine/src", "engine"], externalNames: NO_EXTERNAL_NAMES },
        docReferenceBaseline: ["docs/a.md::gone.md"],
      },
    });
  });

  it("parses external names: groups of exact words and dotted paths, each group with its reason", () => {
    const externalNames = [
      { names: ["ai.llm.tokens_in", "ai.llm.tokens_out"], reason: "OpenTelemetry attributes emitted at runtime" },
      { names: ["Sites.Selected"], reason: "a Microsoft Graph permission" },
    ];
    const parsed = parse({ docReferences: { govern: [reasoned("docs/")], externalNames } });
    expect(parsed).toMatchObject({ ok: true, value: { docReferences: { externalNames: { groups: externalNames } } } });
    // Indexed once, at the parse: every name to its group.
    const scope = parsed.ok ? parsed.value.docReferences : undefined;
    expect([...(scope?.externalNames.byName.keys() ?? [])]).toEqual(["ai.llm.tokens_in", "ai.llm.tokens_out", "Sites.Selected"]);
  });

  it("stores a group's reason trimmed, as it was judged non-empty", () => {
    const parsed = parse({ docReferences: { govern: [reasoned("docs/")], externalNames: [{ names: ["Mail.Send"], reason: "  a Graph permission \n" }] } });
    expect(parsed.ok && parsed.value.docReferences?.externalNames.groups).toEqual([{ names: ["Mail.Send"], reason: "a Graph permission" }]);
  });

  const named = (externalNames: unknown) => ({ docReferences: { govern: [reasoned("docs/")], externalNames } });
  it.each([
    [named({}), "docReferences.externalNames must be an array of { names, reason }"],
    [named([{ names: [], reason: "why" }]), "docReferences.externalNames[0].names must not be empty — delete the group instead"],
    [named([{ names: "faithfulness", reason: "why" }]), "docReferences.externalNames[0].names must be a non-empty array"],
    [named([{ names: ["faithfulness"] }]), "docReferences.externalNames[0].reason must be a non-empty string"],
    [named([{ names: ["faithfulness"], reason: "  " }]), "docReferences.externalNames[0].reason must be a non-empty string"],
    [named([{ names: ["faithfulness"], reason: "why", note: "x" }]), "docReferences.externalNames[0]: unknown key 'note'"],
    [named([{ names: [""], reason: "why" }]), "docReferences.externalNames[0].names[0] must be a non-empty string"],
    [named([{ names: [7], reason: "why" }]), "docReferences.externalNames[0].names[0] must be a non-empty string"],
    [named([{ names: ["ai.llm.*"], reason: "why" }]), "names[0]: 'ai.llm.*' is a pattern"],
    [named([{ names: ["Mail Send"], reason: "why" }]), "names[0]: 'Mail Send' holds whitespace"],
    [named([{ names: ["ok", "docs/guide.md"], reason: "why" }]), "names[1]: 'docs/guide.md' is not a word or dotted path"],
    [named([{ names: ["parseSpec()"], reason: "why" }]), "'parseSpec()' is not a word or dotted path"],
    [named([{ names: ["faithfulness"], reason: "a" }, { names: ["faithfulness"], reason: "b" }]), "externalNames lists 'faithfulness' twice"],
    [named(["faithfulness"]), "docReferences.externalNames[0]: expected a JSON object"],
  ])("refuses external names that would not mean what their author wrote: %j", (json, message) => {
    expect(parse(json)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });

  it.each([
    [{ docReferences: {} }, "docReferences.govern must be a non-empty array of { path, reason } — omit docReferences to govern nothing"],
    [{ docReferences: { govern: [] } }, "docReferences.govern must be a non-empty array"],
    [{ docReferences: { govern: [reasoned("docs/")], govren: [] } }, "'govren'"],
    [{ docReferences: { govern: [{ path: "docs/" }] } }, "reason must be a non-empty string"],
    [{ docReferences: { govern: [reasoned("docs/**")] } }, "is a glob"],
    [{ docReferences: { govern: [reasoned("docs/")], sourceRoots: ["/abs"] } }, "must be project-relative"],
    [{ docReferences: [] }, "docReferences"],
  ])("refuses a scope that would not govern what its author wrote: %j", (json, message) => {
    expect(parse(json)).toMatchObject({ ok: false, error: expect.stringContaining(message) });
  });

  it("governs nothing in a project with no scope: the rule reads no file", () => {
    const rule = createProgrammaticRules(authoritativeLintContext(EMPTY_CONFIG, null)).find((candidate) => candidate.name === "no-dangling-doc-reference")!;
    expect(rule.handler("`gone.md`", "/work/shop/docs/a.md")).toEqual([]);
    expect(rule.tier).toBe("immediate");
    expect(rule.extensions).toContain(".md");
  });

  it("Loom governs its own docs, plans and source comments", () => {
    const scope = loadProjectConfig(LOOM_RULES_DIR).docReferences;
    expect(scope?.govern.map(({ path }) => path)).toEqual(expect.arrayContaining(["docs/", "engine/src/", "agents/"]));
    expect(scope?.plans.map(({ path }) => path)).toEqual([".claude/plans/"]);
    expect(scope?.sourceRoots).toEqual(["engine/src", "engine", "references/security-lenses"]);
  });
});
