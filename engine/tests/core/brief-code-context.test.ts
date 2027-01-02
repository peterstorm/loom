/**
 * Unit and integration tests for implementation-brief local code context
 * enrichment and inapplicable-ceremony stripping (loom#625, G3/I4).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveBriefCodeContext,
  EMPTY_BRIEF_CODE_CONTEXT,
  isBriefContextSource,
  MAX_CALLEE_MODULES,
  MAX_EXEMPLAR_CHARS,
  MAX_EXEMPLAR_LINES,
  MAX_EXEMPLARS,
  MAX_EXTERNAL_CALLERS,
  MAX_SIGNATURES_PER_MODULE,
  renderBriefCodeContext,
} from "../../src/core/brief-code-context";
import {
  ENGINE_RUN_FINAL_VERIFICATION_RUN,
  NO_RETRY_CONTEXT,
  renderImplementationBrief,
  RULE_DOCUMENTS,
  type ImplementationBriefInput,
  type RuleDocument,
} from "../../src/core/implementation-brief";
import { authorizeImplementationSpawn } from "../../src/core/implementation-retry";
import { parseSpec } from "../../src/core/parse-spec";
import type { SpecIndexAvailability } from "../../src/core/requirement-coverage";
import { readTsExportSignatures } from "../../src/core/skeleton/ts-surface";
import { deriveTaskImplementationDispatch } from "../../src/core/task-implementation-dispatch";
import { findResidualPlaceholders } from "../../src/core/validate-template-substitution";
import { observeBriefCodeContext } from "../../src/orchestration/brief-code-context";
import { IMPLEMENTATION_BRIEF_TEMPLATE, renderTaskImplementationBrief } from "../../src/orchestration/implementation-brief";
import type { PlanInvariant, Task } from "../../src/types";
import { LOOM_PACKAGE_ROOT } from "../../src/utils/loom-package-root";
import { digest } from "../fixtures/acceptance-fixtures";
import { findingFixture } from "../fixtures/finding";
import { unobservedSkeletons } from "../fixtures/frozen-signatures";
import { semanticAttemptReceipt } from "../fixtures/implementation-settlement";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { admittedNote } from "../fixtures/operator-note";
import { invariantId, planOwnership } from "../fixtures/owner-obligation";
import { NO_TASK_ADVISORIES } from "../fixtures/task-advisories";
import { distillTaskFixture, graphFixture, taskFixture } from "../fixtures/task-lifecycle";
import { NO_I6_REPAIR } from "../../src/core/i6-restore-scope";
import { frozenManifestWith } from "../fixtures/skeleton-builders";
import { cleanupSkeletonRepos, PATHS, skeletonRepo } from "../fixtures/skeleton-repo";

const TEMPLATE = readFileSync(join(LOOM_PACKAGE_ROOT, IMPLEMENTATION_BRIEF_TEMPLATE), "utf8");
const RULES: ReadonlyMap<RuleDocument, string> = new Map(RULE_DOCUMENTS.map((name) =>
  [name, readFileSync(join(LOOM_PACKAGE_ROOT, "rules", name), "utf8")] as const));

const PARSED_SPEC = parseSpec([
  "# Feature: Brief ceremony fixture",
  "",
  "## User Scenarios",
  "",
  "### US1: [P1] Trim brief",
  "",
  "**Acceptance Scenarios:**",
  "- AS-001: Given an engine-run task, When rendered, Then ceremony is stripped",
  "",
  "## Functional Requirements",
  "",
  "- FR-001: System MUST inject local code context",
  "",
  "## Out of Scope",
  "",
  "- OOS-001: None",
  "",
  "## Appendix: Glossary",
  "",
  "| Term | Definition |",
  "|------|------------|",
  "| Brief | Prompt for an implementation Task |",
  "",
].join("\n"));
if (!PARSED_SPEC.ok) throw new Error("spec fixture must parse");
const SPEC: SpecIndexAvailability = {
  kind: "indexed",
  path: "/repo/.claude/specs/brief/spec.md",
  contentDigest: digest("a"),
  index: PARSED_SPEC.value,
};

const makeTask = (overrides: Partial<Parameters<typeof taskFixture>[0]> = {}): Task => taskFixture({
  id: "T5",
  description: "Implement pricing helper",
  agent: "code-implementer-agent",
  wave: 2,
  depends_on: [],
  file_list: ["src/core/pricing.ts", "tests/core/pricing.test.ts"],
  spec_anchors: ["FR-001"],
  spec_contributions: [],
  plan_context: "AD-1: keep pricing pure.",
  ...overrides,
});

const dispatchFor = (value: Task) => {
  const derived = deriveTaskImplementationDispatch(value, {});
  if (derived.kind !== "dispatch") throw new Error(`expected dispatch, got ${derived.kind}`);
  return derived.dispatch;
};

const renderBrief = (value: Task, overrides: Partial<ImplementationBriefInput> = {}): string => {
  const rendered = renderImplementationBrief({
    template: TEMPLATE,
    task: value,
    dispatch: dispatchFor(value),
    verificationManifest: undefined,
    planFile: "/repo/.claude/plans/plan.md",
    spec: SPEC,
    rules: RULES,
    roster: [value],
    ownership: planOwnership(),
    contracts: [],
    repositoryRoot: "/repo",
    i6Repair: NO_I6_REPAIR,
    commands: loomCommandsAt("/loom"),
    operatorNotes: [],
    advisories: NO_TASK_ADVISORIES,
    reopenedFindings: [],
    frozenSignatures: unobservedSkeletons(graphFixture([value])),
    ...overrides,
  });
  if (!rendered.ok) throw new Error(rendered.error.message);
  return rendered.value.prompt;
};

const paddedModule = (name: string, lines: number): string => [
  `export function ${name}(value: number): number {`,
  ...Array.from({ length: Math.max(1, lines - 2) }, (_, index) => `  const step${index} = value + ${index};`),
  "  return value;",
  "}",
].join("\n");

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "loom-brief-ctx-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  cleanupSkeletonRepos();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("readTsExportSignatures", () => {
  it("extracts functions, typed/arrow/plain variables, types, interfaces, classes, enums, and re-exports", () => {
    const source = [
      "const internalOnly = 1;",
      "export function computeTotal(a: number, b: number): number { return a + b; }",
      "export default function fallback(x: string): void { void x; }",
      "export declare function externalCheck(flag: boolean): string;",
      "export const RATE: number = 0.2;",
      "export const applyRate = (amount: number, rate: number): number => amount * rate;",
      "export let legacyFn = function(x: number): number { return x; };",
      "export const PLAIN_FLAG = true;",
      "export var legacyVar = 1;",
      "export const { destructured } = { destructured: 1 };",
      "export type Money = Readonly<{ cents: number; currency: string }>;",
      "export interface Ledger { readonly entries: readonly string[]; }",
      "export interface Box<T, U> { readonly left: T; readonly right: U; }",
      "export class Pricer { run(): void {} }",
      "export default class { anonymous(): void {} }",
      "export enum Currency { EUR, USD }",
      'export * from "./shared";',
      'export * as helpers from "./helpers";',
      'export { alpha, beta as second } from "./re";',
    ].join("\n");

    const signatures = readTsExportSignatures("src/pricing.ts", source);
    expect(signatures).toEqual([
      "function computeTotal(a: number, b: number): number",
      "function fallback(x: string): void",
      "declare function externalCheck(flag: boolean): string;",
      "const RATE: number",
      "const applyRate = (amount: number, rate: number): number => …",
      "let legacyFn = function(x: number): number",
      "const PLAIN_FLAG",
      "var legacyVar",
      "type Money = Readonly<{ cents: number; currency: string }>;",
      "interface Ledger",
      "interface Box<T, U>",
      "class Pricer",
      "enum Currency",
      'export * from "./shared"',
      'export * as helpers from "./helpers"',
      'export { alpha, second } from "./re"',
    ]);
  });

  it("compacts multiline signatures and truncates entries longer than 140 characters", () => {
    const longType = `export type VeryLongUnion =\n  | "${"a".repeat(60)}"\n  | "${"b".repeat(60)}"\n  | "${"c".repeat(60)}";`;
    const [sig] = readTsExportSignatures("src/long.ts", longType);
    expect(sig).toBeDefined();
    expect(sig!.length).toBeLessThanOrEqual(140);
    expect(sig!.endsWith("…")).toBe(true);
    expect(sig).not.toContain("\n");
  });

  it("returns an empty list on syntax errors instead of throwing", () => {
    expect(readTsExportSignatures("src/broken.ts", "export function broken( {")).toEqual([]);
  });
});

describe("deriveBriefCodeContext & renderBriefCodeContext", () => {
  const isTest = (path: string): boolean => path.endsWith(".test.ts");

  it("classifies TS/JS source files and excludes declaration and non-source files", () => {
    expect(isBriefContextSource("src/a.ts")).toBe(true);
    expect(isBriefContextSource("src/a.tsx")).toBe(true);
    expect(isBriefContextSource("src/a.mjs")).toBe(true);
    expect(isBriefContextSource("src/a.d.ts")).toBe(false);
    expect(isBriefContextSource("docs/a.md")).toBe(false);
  });

  it("returns empty context and renders empty string when the Task has no TS/JS implementation files", () => {
    const ctx = deriveBriefCodeContext({
      taskFiles: ["docs/readme.md", "tests/a.test.ts", "types/a.d.ts"],
      files: new Map([["src/helper.ts", "export const x = 1;"]]),
      isTestFile: isTest,
    });
    expect(ctx).toEqual(EMPTY_BRIEF_CODE_CONTEXT);
    expect(renderBriefCodeContext(ctx)).toBe("");
  });

  it("prioritizes imported callees before same-directory siblings and enforces module & signature caps", () => {
    const manyExports = Array.from({ length: MAX_SIGNATURES_PER_MODULE + 3 }, (_, i) => `export const E${i}: number = ${i};`).join("\n");
    const files = new Map<string, string>([
      ["src/core/target.ts", 'import { helper } from "../utils/imported";\nexport const run = () => helper();'],
      ["src/utils/imported.ts", `export function helper(): number { return 1; }\n${manyExports}`],
      ["src/core/no-exports.ts", "const privateOnly = 1;"],
      ...Array.from({ length: MAX_CALLEE_MODULES + 2 }, (_, i) =>
        [`src/core/sib-${String(i).padStart(2, "0")}.ts`, `export const s${i} = ${i};`] as const),
    ]);

    const ctx = deriveBriefCodeContext({
      taskFiles: ["src/core/target.ts"],
      files,
      isTestFile: isTest,
    });

    expect(ctx.callees.length).toBe(MAX_CALLEE_MODULES);
    expect(ctx.callees[0]).toMatchObject({
      path: "src/utils/imported.ts",
      relation: "imported",
      omittedSignatures: 4,
    });
    expect(ctx.callees[0]!.signatures.length).toBe(MAX_SIGNATURES_PER_MODULE);
    expect(ctx.callees[1]!.relation).toBe("sibling");
    expect(ctx.callees.some((c) => c.path === "src/core/no-exports.ts")).toBe(false);

    const rendered = renderBriefCodeContext(ctx);
    expect(rendered).toContain("### Callee & Sibling Signatures");
    expect(rendered).toContain("`src/utils/imported.ts` (imported):");
    expect(rendered).toContain("… (+4 more exports)");
  });

  it("collects out-of-scope callers with imported names, handles side-effect imports, and caps at MAX_EXTERNAL_CALLERS", () => {
    const files = new Map<string, string>([
      ["src/core/pricing.ts", "export const price = () => 1;"],
      ["src/app/side-effect.ts", 'import "../core/pricing";'],
      ...Array.from({ length: MAX_EXTERNAL_CALLERS + 2 }, (_, i) => [
        `src/app/caller-${String(i).padStart(2, "0")}.ts`,
        `import { price } from "../core/pricing";\nexport const c${i} = price;`,
      ] as const),
    ]);

    const ctx = deriveBriefCodeContext({
      taskFiles: ["src/core/pricing.ts"],
      files,
      isTestFile: isTest,
    });

    expect(ctx.callers.length).toBe(MAX_EXTERNAL_CALLERS);
    expect(ctx.omittedCallers).toBe(3);
    expect(ctx.callers[0]).toEqual({
      callerPath: "src/app/caller-00.ts",
      targetPath: "src/core/pricing.ts",
      importedNames: ["price"],
    });

    const sideEffectCtx = deriveBriefCodeContext({
      taskFiles: ["src/core/pricing.ts"],
      files: new Map([
        ["src/core/pricing.ts", "export const price = () => 1;"],
        ["src/app/side-effect.ts", 'import "../core/pricing";'],
      ]),
      isTestFile: isTest,
    });
    const renderedSideEffect = renderBriefCodeContext(sideEffectCtx);
    expect(renderedSideEffect).toContain("`src/app/side-effect.ts` imports side-effect import from `src/core/pricing.ts`");

    const renderedCapped = renderBriefCodeContext(ctx);
    expect(renderedCapped).toContain("### Out-of-Scope Callers");
    expect(renderedCapped).toContain("… (+3 more out-of-scope callers)");
  });

  it("selects non-barrel same-directory exemplars near 80 lines ahead of barrels and parent-layer siblings, truncating by lines and chars", () => {
    const longSingleLine = `export const blob = "${"x".repeat(MAX_EXEMPLAR_CHARS + 200)}";\n${Array.from({ length: 10 }, (_, i) => `export const k${i} = ${i};`).join("\n")}`;
    const files = new Map<string, string>([
      ["src/core/target.ts", "export const target = 1;"],
      ["src/core/tiny.ts", "export const a = 1;\nexport const b = 2;"],
      ["src/core/index.ts", paddedModule("barrel", 80)],
      ["src/core/ideal.tsx", paddedModule("idealComponent", 78)],
      ["src/core/oversized.js", paddedModule("bigModule", MAX_EXEMPLAR_LINES + 25)],
      ["src/other/nearby.jsx", paddedModule("nearbyModule", 80)],
    ]);

    const ctx = deriveBriefCodeContext({
      taskFiles: ["src/core/target.ts"],
      files,
      isTestFile: isTest,
    });

    expect(ctx.exemplars.length).toBe(MAX_EXEMPLARS);
    expect(ctx.exemplars.map((e) => e.path)).toEqual(["src/core/ideal.tsx", "src/core/oversized.js"]);
    expect(ctx.exemplars[0]!.truncated).toBe(true);
    expect(ctx.exemplars[1]!.truncated).toBe(true);

    const rendered = renderBriefCodeContext(ctx);
    expect(rendered).toContain("### Codebase Exemplars");
    expect(rendered).toContain("```tsx");
    expect(rendered).toContain("```javascript");
    expect(rendered).toContain("// ... (truncated)");

    const charTruncated = deriveBriefCodeContext({
      taskFiles: ["src/core/target.ts"],
      files: new Map([
        ["src/core/target.ts", "export const target = 1;"],
        ["src/other/char-heavy.jsx", longSingleLine],
      ]),
      isTestFile: isTest,
    });
    expect(charTruncated.exemplars[0]).toMatchObject({
      path: "src/other/char-heavy.jsx",
      reason: "nearby module in src/other",
      truncated: true,
    });
    expect(charTruncated.exemplars[0]!.excerpt.length).toBeLessThanOrEqual(MAX_EXEMPLAR_CHARS);
    expect(renderBriefCodeContext(charTruncated)).toContain("```jsx");
  });
});

describe("observeBriefCodeContext shell & renderTaskImplementationBrief integration", () => {
  it("observes callees, git-grep external callers, and nearby exemplars from a real git repository", () => {
    const repo = makeTempDir();
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "src", "shared"), { recursive: true });
    mkdirSync(join(repo, "src", "api"), { recursive: true });

    writeFileSync(join(repo, "src", "shared", "money.ts"), "export type Money = { readonly cents: number };\nexport function addMoney(a: Money, b: Money): Money { return { cents: a.cents + b.cents }; }\n");
    writeFileSync(join(repo, "src", "core", "pricing.ts"), 'import { addMoney, type Money } from "../shared/money";\nexport function quote(a: Money, b: Money): Money { return addMoney(a, b); }\n');
    writeFileSync(join(repo, "src", "core", "discounts.ts"), paddedModule("discount", 15));
    writeFileSync(join(repo, "src", "api", "orders-route.ts"), 'import { quote } from "../core/pricing";\nexport const handleOrder = () => quote({ cents: 1 }, { cents: 2 });\n');
    writeFileSync(join(repo, "src", "core", "huge.ts"), `export const huge = "${"z".repeat(140_000)}";\n`);

    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const observed = observeBriefCodeContext(
      repo,
      { file_list: ["src/core/pricing.ts", "tests/core/pricing.test.ts"] },
      frozenManifestWith([".test.ts"]),
    );

    expect(observed.callees.map((c) => [c.path, c.relation])).toEqual([
      ["src/shared/money.ts", "imported"],
      ["src/core/discounts.ts", "sibling"],
    ]);
    expect(observed.callers).toEqual([
      { callerPath: "src/api/orders-route.ts", targetPath: "src/core/pricing.ts", importedNames: ["quote"] },
    ]);
    expect(observed.exemplars.map((e) => e.path)).toEqual(["src/core/discounts.ts"]);
    // Huge (>128KB) files are skipped silently
    expect(observed.callees.some((c) => c.path === "src/core/huge.ts")).toBe(false);
  });

  it("fails open outside a git repository and when target directories do not exist yet", () => {
    const dir = makeTempDir();
    const observed = observeBriefCodeContext(dir, { file_list: ["src/new-feature/index.ts"] }, undefined);
    expect(observed).toEqual(EMPTY_BRIEF_CODE_CONTEXT);
  });

  it("injects Local Code Context into renderTaskImplementationBrief without breaking spawn admission", () => {
    const repo = skeletonRepo();
    repo.write("src/order/external-caller.ts", 'import { quoteOrder } from "./legacy";\nexport const callQuote = () => quoteOrder();\n');
    repo.write("src/order/style-exemplar.ts", paddedModule("exemplarStyle", 20));
    execFileSync("git", ["add", "src/order/external-caller.ts", "src/order/style-exemplar.ts"], { cwd: repo.root });
    execFileSync("git", ["commit", "-q", "-m", "add caller and exemplar"], { cwd: repo.root });

    const rendered = renderTaskImplementationBrief(repo.statePath, LOOM_PACKAGE_ROOT, { taskId: "T4", operatorNotes: [] });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.value.prompt).toContain("## Local Code Context");
    expect(rendered.value.prompt).toContain("`src/order/style-exemplar.ts`");
    expect(rendered.value.prompt).toContain(`\`src/order/external-caller.ts\` imports \`quoteOrder\` from \`${PATHS.tsLegacy}\``);
    expect(findResidualPlaceholders(rendered.value.prompt)).toEqual([]);
  });
});

describe("implementation brief ceremony stripping (loom#625)", () => {
  const ENGINE_RUN = { kind: "engine-run" as const, manifestDigest: "0".repeat(64), adoptedBy: "population" as const };

  it("omits the 40-line legacy runner table on engine-run graphs and keeps it on legacy graphs", () => {
    const enginePrompt = renderBrief(makeTask(), { testEvidence: ENGINE_RUN });
    expect(enginePrompt).toContain(ENGINE_RUN_FINAL_VERIFICATION_RUN);
    expect(enginePrompt).not.toContain("bun test --reporter=junit");
    expect(enginePrompt).not.toContain("npx vitest run --reporter=default");
    expect(enginePrompt).not.toContain("| Runner | Final verification command |");

    const legacyPrompt = renderBrief(makeTask());
    expect(legacyPrompt).toContain("bun test --reporter=junit --reporter-outfile=/tmp/loom-T5-bun.xml");
    expect(legacyPrompt).not.toContain(ENGINE_RUN_FINAL_VERIFICATION_RUN);
  });

  it("includes only the Executable Models bullets relevant to the Task and omits the section when none apply", () => {
    const plain = renderBrief(makeTask({ plan_context: "AD-1: keep pricing pure." }));
    expect(plain).not.toContain("## Executable Models — BINDING");

    const lifecycleOnly = renderBrief(makeTask({ plan_context: "Follow LC-2 state machine." }));
    expect(lifecycleOnly).toContain("## Executable Models — BINDING");
    expect(lifecycleOnly).toContain("Lifecycle (`LC-N`");
    expect(lifecycleOnly).not.toContain("AuthoredDag");
    expect(lifecycleOnly).not.toContain("Invariants (`INV-N`)");

    const fugueOnly = renderBrief(makeTask({ plan_context: "Run fugue new --from dag.ts" }));
    expect(fugueOnly).toContain("Pipeline node body");
    expect(fugueOnly).toContain("Pipeline codegen task");
    expect(fugueOnly).not.toContain("Lifecycle (`LC-N`");
    expect(fugueOnly).not.toContain("Invariants (`INV-N`)");

    const invariantOwner: PlanInvariant = {
      id: invariantId("INV-1"),
      title: "Single pricing owner",
      tier: { status: "ok", tier: "advisory" },
      ruleFile: null,
      statement: "Only pricing.ts computes totals.",
      ownership: {
        kind: "owned",
        owner: "src/core/pricing.ts",
        siblings: [],
        matrixTest: "tests/core/pricing.matrix.test.ts",
        mutation: { kind: "verify" },
      },
    };
    const ownedInv = renderBrief(makeTask({ plan_context: "Plain context." }), { ownership: planOwnership([invariantOwner]) });
    expect(ownedInv).toContain("Invariants (`INV-N`)");
    expect(ownedInv).not.toContain("Lifecycle (`LC-N`");
  });

  it("strips empty Reopened Findings, Operator Note, and Deferred Advisories sections and renders each when populated", () => {
    const emptyPrompt = renderBrief(makeTask());
    expect(emptyPrompt).not.toContain("## Findings This Dispatch Is For");
    expect(emptyPrompt).not.toContain("## Operator Note");
    expect(emptyPrompt).not.toContain("## Deferred and Fixed Advisories");
    expect(emptyPrompt).not.toContain("\n\n\n");

    const populated = renderBrief(makeTask(), {
      reopenedFindings: [findingFixture("code-reviewer-1", "critical")],
      operatorNotes: [admittedNote("check edge cases")],
      advisories: {
        deferred: [],
        fixed: [{
          identity: "T5:code-reviewer-1",
          file: "src/core/pricing.ts",
          line: 10,
          claim: "handle zero",
          reason: "fixed in T5",
        }],
        reports: [],
      },
    });
    expect(populated).toContain("## Findings This Dispatch Is For");
    expect(populated).toContain("## Operator Note");
    expect(populated).toContain("## Deferred and Fixed Advisories");
    expect(populated).toContain("handle zero");
  });

  it("renders only the active retry/distill explanation paragraphs and workflow lead", () => {
    const initial = makeTask();
    const initialPrompt = renderBrief(initial);
    expect(initialPrompt).toContain(`## Engine-Issued Implementation Retry Context\n\n${NO_RETRY_CONTEXT}\n\n`);
    expect(initialPrompt).not.toContain("When this is an exact `LOOM_IMPLEMENTATION_RETRY_CONTEXT`");
    expect(initialPrompt).not.toContain("When it carries a `LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT`");
    expect(initialPrompt).not.toContain("When it carries a `LOOM_DISTILL_PASS: 1`");
    expect(initialPrompt).not.toContain("A distill pass (a `LOOM_DISTILL_PASS: 1` appendix");

    const retried: Task = {
      ...initial,
      implementation_attempt_history: [semanticAttemptReceipt("T5", 1, [])],
      implementation_retry_protocol: 2,
      implementation_retry_history_start: 0,
      failure_reason: "retry-required: test-failed",
      retry_count: 1,
    };
    const retriedPrompt = renderBrief(retried);
    expect(retriedPrompt).toContain("When this is an exact `LOOM_IMPLEMENTATION_RETRY_CONTEXT`");
    expect(retriedPrompt).not.toContain("When it carries a `LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT`");
    expect(retriedPrompt).not.toContain("When it carries a `LOOM_DISTILL_PASS: 1`");
    expect(authorizeImplementationSpawn(retried, retriedPrompt, undefined)).toMatchObject({ ok: true, kind: "retry" });

    const distill = distillTaskFixture({ id: "T9", wave: 2, scope: ["src/core/pricing.ts"] });
    const distillPrompt = renderBrief(distill, { verificationManifest: frozenManifestWith([".test.ts"]) });
    expect(distillPrompt).toContain("When it carries a `LOOM_DISTILL_PASS: 1`");
    expect(distillPrompt).toContain("## Required Workflow\n\nA distill pass (a `LOOM_DISTILL_PASS: 1` appendix");
    expect(distillPrompt).not.toContain("When this is an exact `LOOM_IMPLEMENTATION_RETRY_CONTEXT`");
  });
});
