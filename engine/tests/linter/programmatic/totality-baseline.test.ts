/**
 * Every baselined rule — both totality rules, the copied block, the wire cast,
 * the unread failure, the dangling doc reference and the long function — keeps
 * a grandfathered list, and a
 * grandfathered list is only honest while it still describes the tree. `scripts/lint-project.ts`
 * reports stale entries, but a script nobody runs is how the lists decayed to
 * begin with — so the assertion lives here, against the live repository.
 *
 * The lists are PROJECT data: loom's own live in loom's linter `config.json`
 * (`.claude/linter/rules/config.json`, with its byte-identical Pi twin), read
 * through the same loader and owner registry every project's are. This file is
 * the proof that loom is held to the rule the way a target project is — no
 * list keyed to loom's tree ships inside the linter.
 *
 * It is also the only test that proves the rules and their baselines agree
 * about WHAT they measure: each owner's detector runs the same analysis its
 * handler runs, with the same options, so a key the rule stops producing — the
 * site was deleted, renamed, or since PROVEN total — fails here rather than
 * silently excusing nothing.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  baselineKey,
  baselineKeyPath,
  staleBaselineEntries,
  unbaselinedSites,
  unusedBaselineEntries,
} from "../../../src/linter/programmatic/baseline";
import { baselineOwners } from "../../../src/linter/programmatic/index";
import { projectRootOf } from "../../../src/linter/programmatic/config";
import { authoritativeLintContext, loadRules } from "../../../src/linter/loader";
import { executeRules } from "../../../src/linter/executor";
import { scopeOf } from "../../../src/linter/project-scope";
import { lintedProjectFiles } from "../../../src/linter/project-walk";
import { LOOM_CONFIG, LOOM_RULES_DIR, REPO_ROOT } from "../loom-project-config";
import {
  DEFAULT_DISCRIMINANT_BRANCHING_OPTIONS,
  detectedChainKeys,
  handler as chainRule,
} from "../../../src/linter/programmatic/exhaustive-discriminant-branching";

/** Each owner detects against Loom's own clone corpus, fingerprinted from the files' bytes as `lint-project` does. */
const LOOM_OWNERS = baselineOwners(authoritativeLintContext(LOOM_CONFIG, REPO_ROOT));

/**
 * The tree `lint-project` reads (`lintedProjectFiles`, the one definition the
 * script calls too), repo-relative: every lintable file — `.mts` and `.cts`
 * included — plus the governed paths the walk never enters (Loom's plans).
 */
const TREE = lintedProjectFiles(REPO_ROOT, LOOM_CONFIG).map((absolute) => relative(REPO_ROOT, absolute).split(sep).join("/"));

/**
 * The tree minus the config's `exclude` entries, so this guard sees exactly
 * the files the rules see. Test files stay in: each detector skips them
 * itself, as the rule does.
 */
const LINTED = TREE.filter((path) => scopeOf(path, LOOM_CONFIG.exclude ?? []).kind === "lint");

const readRepoSource = (path: string): string | null => {
  try {
    return readFileSync(join(REPO_ROOT, path), "utf-8");
  } catch {
    return null;
  }
};

describe("loom's own totality baselines", () => {
  it("live in loom's linter config, one list per baselined rule, applied to the whole tree", () => {
    expect(LOOM_OWNERS.map((owner) => [owner.rule, owner.configKey])).toEqual([
      ["switch-totality", "switchTotalityBaseline"],
      ["exhaustive-discriminant-branching", "discriminantBranchingBaseline"],
      ["no-duplicate-block", "duplicateBlockBaseline"],
      ["no-wire-cast", "wireCastBaseline"],
      ["no-unread-failure", "unreadFailureBaseline"],
      ["no-dangling-doc-reference", "docReferenceBaseline"],
      ["max-function-lines", "maxFunctionLinesBaseline"],
    ]);
    // The drift message is rule-aware: a chain entry never reads as a switch.
    expect(LOOM_OWNERS.map((owner) => owner.site)).toEqual([
      "unproven switch",
      "unproven if-chain",
      "copied block",
      "unparsed wire value",
      "unread failure",
      "dangling doc reference",
      "function past the length limit",
    ]);
    // Loom governs its own docs, and its plans are walked though .claude/ is not.
    expect(TREE.some((path) => path.startsWith(".claude/plans/"))).toBe(true);
    // Loom grandfathers no wire value typed without being parsed: the rule's
    // "nothing above the baseline" case below is the whole tree, held to zero.
    expect(LOOM_CONFIG.wireCastBaseline).toBeUndefined();
    // Loom does not narrow switch-totality: it holds itself to the default
    // every target project gets.
    expect(LOOM_CONFIG.switchTotalityModules).toBeUndefined();
    expect(LOOM_CONFIG.switchTotalityBaseline?.length).toBeGreaterThan(0);
    expect(projectRootOf(LOOM_RULES_DIR)).toBe(REPO_ROOT);
  });

  it.each(LOOM_OWNERS.map((owner) => [owner.rule, owner] as const))(
    "%s: every grandfathered entry still names a live unproven site",
    (_rule, owner) => {
      expect(staleBaselineEntries(owner, readRepoSource)).toEqual([]);
    },
  );

  it.each(LOOM_OWNERS.map((owner) => [owner.rule, owner] as const))(
    "%s: the baseline excuses every site in the live tree, so a new unproven site fails here",
    (_rule, owner) => {
      const detected = LINTED
        .filter((path) => owner.extensions.some((extension) => path.endsWith(extension)))
        .flatMap((path) => owner.detect(readFileSync(join(REPO_ROOT, path), "utf-8"), path));
      // Every detected site has an entry: nothing above the baseline.
      expect(unbaselinedSites({ detected, baseline: owner.baseline })).toEqual([]);
    },
  );

  it.each(LOOM_OWNERS.map((owner) => [owner.rule, owner] as const))(
    "%s: the list is sorted and free of blank entries, so a diff shows which file moved",
    (_rule, owner) => {
      expect([...owner.baseline]).toEqual([...owner.baseline].sort());
      // A project-relative path, then whatever expression the site branched
      // on — a scrutinee can be `entry["type"]`, not only `x.kind`.
      for (const key of owner.baseline) expect(key).toMatch(/^[^/:][^:]*::\S.*$/);
    },
  );

  it("is excused through the PRODUCTION loader, from an absolute path — the path the edit hook takes", () => {
    // `lintFile` hands rules absolute paths and finds the project root from the
    // rules directory. A baselined site must stay excused on that path, and a
    // fresh copy of the same switch in an unbaselined file must not.
    const [baselined] = LOOM_CONFIG.switchTotalityBaseline!;
    const path = baselineKeyPath(baselined!);
    const rules = loadRules(join(REPO_ROOT, "lint-rules"), LOOM_RULES_DIR, "immediate")
      .filter((rule) => rule.name === "switch-totality");
    const absolute = join(REPO_ROOT, path);
    const source = readFileSync(absolute, "utf-8");
    expect(executeRules(rules, absolute, source, () => undefined, REPO_ROOT)).toEqual([]);
    expect(executeRules(rules, join(REPO_ROOT, "engine/src/core/unbaselined-copy.ts"), source, () => undefined, REPO_ROOT).length)
      .toBeGreaterThan(0);
  });

  it("reports an entry whose file is gone, and one whose site was proven, as stale", () => {
    const [switchOwner] = LOOM_OWNERS;
    const path = "engine/src/core/converted.ts";
    const owner = { ...switchOwner!, baseline: [baselineKey(path, "x.kind"), baselineKey("engine/src/core/deleted.ts", "y.kind")] };
    const proven = [
      `switch (x.kind) {`,
      `  case "a": return 1;`,
      `  case "b": return 2;`,
      `  default: {`,
      `    const unreachable: never = x;`,
      `    return unreachable;`,
      `  }`,
      `}`,
    ].join("\n");
    expect(staleBaselineEntries(owner, (file) => (file === path ? proven : null))).toEqual(owner.baseline);
  });

  it("reports a wire-cast entry whose file is gone, and one whose value is now parsed, as stale", () => {
    const wireCastOwner = LOOM_OWNERS.find((candidate) => candidate.rule === "no-wire-cast");
    if (wireCastOwner === undefined) throw new Error("no-wire-cast keeps a baseline");
    const path = "engine/src/core/converted.ts";
    const live = baselineKey("engine/src/core/unparsed.ts", "as Order");
    const stale = [baselineKey(path, "as Order"), baselineKey("engine/src/core/deleted.ts", "order: Order")];
    const owner = { ...wireCastOwner, baseline: [live, ...stale] };
    const sources: Readonly<Record<string, string>> = {
      [path]: "export const order = parseOrder(JSON.parse(text));",
      "engine/src/core/unparsed.ts": "export const order = JSON.parse(text) as Order;",
    };
    expect(staleBaselineEntries(owner, (file) => sources[file] ?? null)).toEqual(stale);
  });

  it("reports an unread-failure entry whose error is now read, whose reason is now given, or whose file is gone, as stale", () => {
    const unreadOwner = LOOM_OWNERS.find((candidate) => candidate.rule === "no-unread-failure");
    if (unreadOwner === undefined) throw new Error("no-unread-failure keeps a baseline");
    const live = baselineKey("engine/src/core/dropped.ts", "catch");
    const stale = [
      baselineKey("engine/src/core/read.ts", "found.ok"),
      baselineKey("engine/src/core/reasoned.ts", "catch"),
      baselineKey("engine/src/core/deleted.ts", ".catch()"),
    ];
    const owner = { ...unreadOwner, baseline: [live, ...stale] };
    const sources: Readonly<Record<string, string>> = {
      "engine/src/core/dropped.ts": "try { run(); } catch { skip(); }",
      "engine/src/core/read.ts": "const found = lookUp();\nexport const order = found.ok ? found.value : report(found.error);",
      "engine/src/core/reasoned.ts": "try { run(); } catch {\n  // unread-failure: a missing cache is a cold start\n}",
    };
    expect(staleBaselineEntries(owner, (file) => sources[file] ?? null)).toEqual(stale);
  });

  it("reports a doc-reference entry whose reference now resolves, or whose doc is gone, as stale", () => {
    const docOwner = LOOM_OWNERS.find((candidate) => candidate.rule === "no-dangling-doc-reference");
    if (docOwner === undefined) throw new Error("no-dangling-doc-reference keeps a baseline");
    const live = baselineKey("docs/history.md", "aNameNoSourceHolds");
    const stale = [baselineKey("docs/history.md", "README.md"), baselineKey("docs/deleted.md", "aNameNoSourceHolds")];
    const owner = { ...docOwner, baseline: [live, ...stale] };
    // README.md exists at the root, so the reference that once dangled no longer needs its entry.
    const sources: Readonly<Record<string, string>> = { "docs/history.md": "`aNameNoSourceHolds` and `README.md`\n" };
    expect(staleBaselineEntries(owner, (file) => sources[file] ?? null)).toEqual(stale);
  });
});

describe("exhaustive-discriminant-branching baseline", () => {
  const CHAIN = [
    "function pick(event: Event): string {",
    '  if (event.kind === "a") return "a";',
    '  if (event.kind === "b") return "b";',
    '  if (event.kind === "c") return "c";',
    '  return "?";',
    "}",
  ].join("\n");
  const NO_BASELINE = DEFAULT_DISCRIMINANT_BRANCHING_OPTIONS;

  it("keys a path OUTSIDE engine/src relative to the project root, so a pi/ baseline entry is live", () => {
    // `lintFile` hands rules absolute paths. The old anchor list only knew
    // loom's directory names; the project root makes every path keyable.
    const path = "pi/implementation-brief-expansion.ts";
    const absolute = join(REPO_ROOT, path);
    const source = readFileSync(absolute, "utf-8");
    const options = { ...NO_BASELINE, projectRoot: REPO_ROOT };
    const detected = detectedChainKeys(source, absolute, options);
    expect(detected.length).toBeGreaterThan(0);
    const baseline = detected.filter((key) => key.startsWith(`${path}::`));
    expect(baseline).toEqual(LOOM_CONFIG.discriminantBranchingBaseline!.filter((entry) => entry.startsWith(`${path}::`)));
    expect(unusedBaselineEntries({ detected, baseline })).toEqual([]);
    expect(chainRule(source, absolute, { ...options, baseline })).toEqual([]);
  });

  it("never grows by accident: a chain in a file the baseline has not seen is a violation", () => {
    expect(chainRule(CHAIN, "engine/src/core/brand-new.ts", NO_BASELINE)).toHaveLength(1);
  });

  it("reports a baselined chain's entry unused once a totality proof sits beside it", () => {
    const path = "engine/src/core/brand-new.ts";
    const baseline = [baselineKey(path, "event.kind")];
    expect(unusedBaselineEntries({ detected: detectedChainKeys(CHAIN, path), baseline })).toEqual([]);
    // The chain is now proven by the `never` binding below its tail: the rule
    // no longer flags it, so nothing may keep consuming its entry.
    const proven = CHAIN.replace('  return "?";', "  const unreachable: never = event;\n  return unreachable;");
    expect(chainRule(proven, path, NO_BASELINE)).toEqual([]);
    expect(unusedBaselineEntries({ detected: detectedChainKeys(proven, path), baseline })).toEqual(baseline);
  });

  it("detects no chain in a test file, matching the handler", () => {
    expect(detectedChainKeys(CHAIN, "engine/src/core/brand-new.test.ts")).toEqual([]);
    expect(chainRule(CHAIN, "engine/src/core/brand-new.test.ts", NO_BASELINE)).toEqual([]);
  });
});
