import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  MUTANT_CAP_PER_INVARIANT,
  MUTANT_CAP_PER_TASK,
  MIN_MUTANT_LIMIT_MS,
  OPERATOR_RISK_TIER,
  TASK_MUTATION_OPERATORS,
  WAVE_GATE_OPERATORS,
  applyMutant,
  mutantLimitMs,
  mutationPlan,
  mutationPlanOf,
  mutationPlanRefusalText,
  parseMutantCap,
  ranUnder,
  taskMutants,
  unmutatedLimit,
} from "../../src/core/owner-verification/mutation-plan";
import { parseJava } from "../../src/core/owner-verification/java-syntax";
import { sha256Hex } from "../../src/core/digest";
import type { MutationOperator, MutationPlan } from "../../src/core/owner-verification/types";
import { capOf } from "../fixtures/owner-obligation";

const OWNER = "src/rules/owner.ts";

const lines = (from: number, to: number): ReadonlySet<number> =>
  new Set(Array.from({ length: to - from + 1 }, (_, index) => from + index));

const planAt = (ownerPath: string, ownerText: string, changedLines: ReadonlySet<number>, cap = 24): MutationPlan => {
  const plan = mutationPlan({ ownerPath, ownerText, changedLines, cap: capOf(cap) });
  if (!plan.ok) throw new Error(`owner has no plan: ${mutationPlanRefusalText(plan.error)}`);
  return plan.value;
};

const planOf = (ownerText: string, changedLines: ReadonlySet<number>, cap = 24): MutationPlan =>
  planAt(OWNER, ownerText, changedLines, cap);

/** Each mutant as [operator, line, the owner line it produces], in plan order. */
const rows = (ownerText: string, plan: MutationPlan): readonly (readonly [MutationOperator, number, string])[] =>
  plan.mutants.map((mutant) => [mutant.operator, mutant.line, applyMutant(ownerText, mutant).split("\n")[mutant.line - 1]!] as const);

describe("engine constants", () => {
  it("FR-012: the per-Invariant cap is 24 and a mutant's shortest limit 30 s", () => {
    expect(MUTANT_CAP_PER_INVARIANT).toBe(24);
    expect(parseMutantCap(24)).toEqual({ ok: true, value: MUTANT_CAP_PER_INVARIANT });
    expect(MIN_MUTANT_LIMIT_MS).toBe(30_000);
  });

  it.each([
    ["three times the unmutated run", 20_000, 240_000, 60_000],
    ["never under the shortest limit, however fast the tests", 800, 240_000, 30_000],
    ["never over the runner's own", 100_000, 240_000, 240_000],
    ["the runner's own when that is under the shortest limit", 800, 5_000, 5_000],
    ["a whole number of milliseconds", 10_000.4, 240_000, 30_002],
  ])("FR-012: a mutant's limit is measured: %s", (_label, unmutatedMs, longestRunMs, limitMs) => {
    expect(mutantLimitMs({ unmutatedMs, longestRunMs })).toBe(limitMs);
  });

  it("property: a mutant always gets at least as long as its unmutated tests took, and never longer than the runner may", () => {
    const longest = fc.integer({ min: 1, max: 600_000 });
    fc.assert(fc.property(longest, fc.double({ min: 0, max: 1, noNaN: true }), (longestRunMs, share) => {
      const unmutatedMs = longestRunMs * share;
      expect(mutantLimitMs({ unmutatedMs, longestRunMs })).toBeGreaterThanOrEqual(Math.floor(unmutatedMs));
      expect(mutantLimitMs({ unmutatedMs, longestRunMs })).toBeLessThanOrEqual(longestRunMs);
    }));
  });

  it.each([
    ["all the runner may take while the time left holds it", 240_000, 240_000, { kind: "runner", limitMs: 240_000 }],
    ["the time left when that is less", 240_000, 239_999, { kind: "deadline", limitMs: 239_999 }],
    ["the time left down to the shortest limit", 240_000, 30_000, { kind: "deadline", limitMs: 30_000 }],
    ["nothing below the shortest limit", 240_000, 29_999, { kind: "too-late", neededMs: 30_000 }],
    ["a short runner's whole limit", 5_000, 5_000, { kind: "runner", limitMs: 5_000 }],
    ["nothing below a short runner's whole limit", 5_000, 4_999, { kind: "too-late", neededMs: 5_000 }],
  ])("ADR-0172: an unmutated run gets %s", (_label, longestRunMs, leftMs, limit) => {
    expect(unmutatedLimit({ longestRunMs, leftMs })).toEqual(limit);
  });

  it("ADR-0172: only a run stopped at the deadline's limit is marked as cut by it", () => {
    const [stopped, failed] = [{ kind: "timed-out", elapsedMs: 9 }, { kind: "spawn-failed", message: "gone" }] as const;
    const [byDeadline, byRunner] = [{ kind: "deadline", limitMs: 9 }, { kind: "runner", limitMs: 9 }] as const;
    expect(ranUnder(byDeadline, stopped)).toEqual({ ...stopped, cutByDeadline: true });
    expect(ranUnder(byRunner, stopped)).toEqual(stopped);
    expect(ranUnder(byDeadline, failed)).toEqual(failed);
  });
});

describe("mutationPlan", () => {
  const OWNER_TEXT = [
    "export function decide(age: number, member: boolean): boolean {", // 1
    "  if (age >= 18 && member) {", // 2
    "    return true;", // 3
    "  }", // 4
    '  log("rejected");', // 5
    "  return false;", // 6
    "}", // 7
    "",
  ].join("\n");

  it("AS-009: mutants come in (start, operator order) order, each one operator on one site of a changed line", () => {
    const plan = planOf(OWNER_TEXT, lines(1, 7));
    expect(rows(OWNER_TEXT, plan)).toEqual([
      ["condition-negation", 2, "  if (!(age >= 18 && member)) {"],
      ["comparison-flip", 2, "  if (age < 18 && member) {"],
      ["logical-swap", 2, "  if (age >= 18 || member) {"],
      ["boolean-literal-flip", 3, "    return false;"],
      ["return-value-replacement", 3, "    return undefined;"],
      ["statement-removal", 5, "  ;"],
      ["boolean-literal-flip", 6, "  return true;"],
      ["return-value-replacement", 6, "  return undefined;"],
    ]);
    expect(plan.candidates).toBe(8);
  });

  it("AS-009: each mutant carries its 1-based line and column, its span, the original text and its replacement", () => {
    const plan = planOf(OWNER_TEXT, new Set([2]));
    const [negation, flip, swap] = plan.mutants;
    expect(negation).toMatchObject({ line: 2, column: 7, original: "age >= 18 && member", replacement: "!(age >= 18 && member)" });
    expect(flip).toMatchObject({ line: 2, column: 11, original: ">=", replacement: "<" });
    expect(swap).toMatchObject({ line: 2, column: 17, original: "&&", replacement: "||" });
    for (const mutant of plan.mutants) expect(OWNER_TEXT.slice(mutant.start, mutant.end)).toBe(mutant.original);
  });

  it("FR-011: a mutant's id is the sha256 of the owner path, span and operator", () => {
    const [mutant] = planOf(OWNER_TEXT, new Set([5])).mutants;
    expect(mutant!.id).toBe(sha256Hex(JSON.stringify([OWNER, mutant!.start, mutant!.end, mutant!.operator])));
  });

  it("FR-009: a construct counts on the line its replaced span starts on", () => {
    const text = "const v =\n  x\n  && y;\n";
    expect(rows(text, planOf(text, new Set([1])))).toEqual([]);
    expect(rows(text, planOf(text, new Set([3])))).toEqual([["logical-swap", 3, "  || y;"]]);
    const multiLine = "if (\n  ready\n) { go(); }\n";
    expect(rows(multiLine, planOf(multiLine, new Set([2])))).toEqual([["condition-negation", 2, "  !(ready)"]]);
    expect(rows(multiLine, planOf(multiLine, new Set([1])))).toEqual([]);
  });

  it("FR-010: prologue directives are kept in a file and in a function body; a later string statement is removable", () => {
    const text = '"use strict";\nfunction g() {\n  "use strict";\n  "late";\n  "also late";\n}\n';
    const plan = planOf(text, lines(1, 6));
    expect(plan.mutants).toEqual([]);
    const afterCode = 'function h() {\n  run();\n  "late";\n}\n';
    expect(rows(afterCode, planOf(afterCode, lines(1, 4)))).toEqual([
      ["statement-removal", 2, "  ;"],
      ["statement-removal", 3, "  ;"],
    ]);
  });

  it("FR-010: nested constructs each yield their own site, sorted by start then operator", () => {
    const text = "const v = a < b ? c === d : !e;\n";
    expect(rows(text, planOf(text, new Set([1])))).toEqual([
      ["condition-negation", 1, "const v = !(a < b) ? c === d : !e;"],
      ["comparison-flip", 1, "const v = a >= b ? c === d : !e;"],
      ["comparison-flip", 1, "const v = a < b ? c !== d : !e;"],
    ]);
  });

  it("FR-010: an arrow's expression body is not a return and is not mutated by return-value replacement", () => {
    const text = "const f = () => x;\nconst g = () => { return x; };\n";
    expect(rows(text, planOf(text, lines(1, 2)))).toEqual([["return-value-replacement", 2, "const g = () => { return undefined; };"]]);
  });

  it("FR-010: TypeScript syntax parses: generics and type assertions do not confuse the comparison operator", () => {
    const text = "const v = id<number>(x) < (y as number);\n";
    expect(rows(text, planOf(text, new Set([1])))).toEqual([["comparison-flip", 1, "const v = id<number>(x) >= (y as number);"]]);
  });

  it("FR-010: a .tsx or .jsx owner parses with JSX, through the script-kind rule the import-graph seam owns", () => {
    const text = "export const View = (open) => <Door open={open && ready} />;\n";
    for (const ownerPath of ["src/rules/view.tsx", "src/rules/view.jsx"]) {
      expect(rows(text, planAt(ownerPath, text, new Set([1])))).toEqual([
        ["logical-swap", 1, "export const View = (open) => <Door open={open || ready} />;"],
      ]);
    }
  });

  it("FR-010: an owner with syntax errors has no plan: it is owner-unparseable with every diagnostic, never a silent plan", () => {
    const refused = mutationPlan({ ownerPath: OWNER, ownerText: "export function decide( {\n  return x >= 18;\n", changedLines: lines(1, 2), cap: capOf(24) });
    expect(refused.ok).toBe(false);
    if (refused.ok || refused.error.kind !== "owner-unparseable") throw new Error(`expected owner-unparseable, got ${JSON.stringify(refused)}`);
    expect(refused.error.diagnostics.length).toBeGreaterThan(0);
    expect(refused.error.diagnostics[0]).toMatch(/^\d+:\d+ \S/);
  });

  it("FR-010: JSX in a .ts owner is a syntax error, so the owner is owner-unparseable rather than mutated from a garbled tree", () => {
    const refused = mutationPlan({ ownerPath: OWNER, ownerText: "export const v = <Door open={a && b} />;\n", changedLines: lines(1, 1), cap: capOf(24) });
    expect(refused).toMatchObject({ ok: false, error: { kind: "owner-unparseable" } });
  });

  it("AS-014: an owner with no mutable construct on its changed lines yields zero mutants and zero candidates", () => {
    const text = "export type Age = number;\nexport const NAME = \"owner\";\n";
    expect(planOf(text, lines(1, 2))).toEqual({ mutants: [], candidates: 0, cap: 24 });
    expect(planOf(OWNER_TEXT, new Set([1, 4, 7]))).toEqual({ mutants: [], candidates: 0, cap: 24 });
  });

  it("AS-014: an owner unchanged in the Wave (empty changed-line set) yields zero mutants", () => {
    expect(planOf(OWNER_TEXT, new Set())).toEqual({ mutants: [], candidates: 0, cap: 24 });
  });

  it("FR-009: changed lines beyond the owner's last line select nothing", () => {
    expect(planOf(OWNER_TEXT, new Set([99, 100]))).toEqual({ mutants: [], candidates: 0, cap: 24 });
  });

  it("AS-015: over the cap, the selection is the evenly spaced indices floor(i * n / cap)", () => {
    const text = Array.from({ length: 10 }, (_, index) => `f(${index});`).join("\n") + "\n";
    const plan = planOf(text, lines(1, 10), 4);
    expect(plan.candidates).toBe(10);
    expect(plan.mutants.map((mutant) => mutant.line)).toEqual([0, 2, 5, 7].map((index) => index + 1));
    expect(plan.candidates - plan.mutants.length).toBe(6);
  });

  it("AS-015: at or under the cap, every candidate is selected", () => {
    const text = Array.from({ length: 4 }, (_, index) => `f(${index});`).join("\n") + "\n";
    expect(planOf(text, lines(1, 4), 4).mutants).toHaveLength(4);
    expect(planOf(text, lines(1, 4), 5).mutants).toHaveLength(4);
  });
});

describe("applyMutant", () => {
  it("AS-009: replaces exactly the mutant's span", () => {
    const text = "if (x) { y(); }\n";
    const [negation] = planOf(text, new Set([1])).mutants;
    expect(applyMutant(text, negation!)).toBe("if (!(x)) { y(); }\n");
  });
});

// Laws over generated owners: lines drawn from a construct alphabet, any changed-line subset, any cap.
const STATEMENTS = [
  "if (x) { }", "while (x < y) { }", "do { } while (x);", "for (; x; ) { }", "const v = x ? 1 : 2;",
  "const v = x >= y;", "const v = x !== y;", "const v = x && y || z;", "const v = true;",
  "function g() { return x; }", "g();", "x = 1;", "const v = x + y;", "function g() { return; }",
  '"use strict";', "for (;;) { break; }", "export interface Door { readonly open: string }",
  "const v =\n  a\n  === b;",
] as const;

const ownerInput = fc.array(fc.constantFrom(...STATEMENTS), { minLength: 1, maxLength: 40 })
  .map((statements) => statements.join("\n") + "\n")
  .chain((ownerText) => {
    const count = ownerText.split("\n").length - 1;
    return fc.record({
      ownerText: fc.constant(ownerText),
      changedLines: fc.subarray(Array.from({ length: count }, (_, index) => index + 1)).map((chosen) => new Set(chosen)),
      cap: fc.integer({ min: 1, max: 30 }),
    });
  });

describe("mutationPlan laws", () => {
  it("FR-011: SC-003: the plan is byte-identical across 10 runs", () => {
    fc.assert(fc.property(ownerInput, ({ ownerText, changedLines, cap }) => {
      const first = JSON.stringify(planOf(ownerText, changedLines, cap));
      for (let run = 0; run < 10; run += 1) expect(JSON.stringify(planOf(ownerText, new Set(changedLines), cap))).toBe(first);
    }), { seed: 6_001, numRuns: 40 });
  });

  it("FR-009: AS-009: every mutant changes exactly one site, on a changed line, and differs from the owner only within [start, end)", () => {
    fc.assert(fc.property(ownerInput, ({ ownerText, changedLines, cap }) => {
      for (const mutant of planOf(ownerText, changedLines, cap).mutants) {
        expect(changedLines.has(mutant.line)).toBe(true);
        expect(ownerText.slice(0, mutant.start).split("\n").length).toBe(mutant.line);
        const mutated = applyMutant(ownerText, mutant);
        expect(mutated.slice(0, mutant.start)).toBe(ownerText.slice(0, mutant.start));
        expect(mutated.slice(mutant.start + mutant.replacement.length)).toBe(ownerText.slice(mutant.end));
        expect(mutated.slice(mutant.start, mutant.start + mutant.replacement.length)).toBe(mutant.replacement);
        expect(mutant.replacement).not.toBe(mutant.original);
      }
    }), { seed: 6_002, numRuns: 80 });
  });

  it("AS-015: FR-012: the selection never exceeds the cap, and selected + unmutated = candidates", () => {
    fc.assert(fc.property(ownerInput, ({ ownerText, changedLines, cap }) => {
      const plan = planOf(ownerText, changedLines, cap);
      const all = planOf(ownerText, changedLines, 1_000);
      expect(plan.mutants.length).toBeLessThanOrEqual(cap);
      expect(plan.candidates).toBe(all.candidates);
      expect(all.mutants).toHaveLength(all.candidates);
      expect(plan.mutants.length).toBe(Math.min(cap, plan.candidates));
      // The selection's plan is one the constructor admits as it stands: the bound it holds by construction is the bound checked.
      expect(mutationPlanOf({ mutants: plan.mutants, candidates: plan.candidates, cap: plan.cap })).toEqual({ ok: true, value: plan });
      // The selection is a subsequence of the full candidate list.
      const ids = all.mutants.map((mutant) => mutant.id);
      let cursor = 0;
      for (const mutant of plan.mutants) {
        cursor = ids.indexOf(mutant.id, cursor);
        expect(cursor).toBeGreaterThanOrEqual(0);
        cursor += 1;
      }
    }), { seed: 6_003, numRuns: 80 });
  });

  it("AS-014: an empty changed-line set yields zero mutants for every owner", () => {
    fc.assert(fc.property(ownerInput, ({ ownerText, cap }) => {
      expect(planOf(ownerText, new Set(), cap)).toEqual({ mutants: [], candidates: 0, cap });
    }), { seed: 6_004, numRuns: 40 });
  });

  it("FR-011: mutant ids are unique within a plan", () => {
    fc.assert(fc.property(ownerInput, ({ ownerText, changedLines }) => {
      const ids = planOf(ownerText, changedLines, 1_000).mutants.map((mutant) => mutant.id);
      expect(new Set(ids).size).toBe(ids.length);
    }), { seed: 6_005, numRuns: 40 });
  });
});

// The Task mutation check (ADR-0071): the Wave Gate's six operators and `guard-removal`, over a Task's files together.

const GUARDED = [
  "export function debit(balance: number, amount: number): number {", // 1
  '  if (amount <= 0) throw new Error("amount must be positive");', // 2
  "  if (amount > balance) {", // 3
  "    return balance;", // 4
  "  }", // 5
  "  if (balance > 1000) { audit(balance); }", // 6
  "  return balance - amount;", // 7
  "}", // 8
  "",
].join("\n");

const taskMutantsOf = (files: readonly (readonly [string, string])[], cap = 1_000) => {
  const selected = taskMutants(files.map(([path, text]) => ({ path, text, changedLines: lines(1, text.split("\n").length) })), capOf(cap));
  if (!selected.ok) throw new Error(`${selected.error.path} does not parse`);
  return selected.value;
};

describe("the operator sets", () => {
  it("ADR-0036: the Wave Gate applies exactly its six operators, in their fixed order", () => {
    expect(WAVE_GATE_OPERATORS).toEqual([
      "condition-negation", "comparison-flip", "logical-swap", "boolean-literal-flip", "return-value-replacement", "statement-removal",
    ]);
  });

  it("ADR-0071, loom#619: the Task mutation check applies its five extra operators before the Wave Gate's six", () => {
    expect(TASK_MUTATION_OPERATORS).toEqual([
      "guard-removal",
      "boundary-shift",
      "nullish-fallback",
      "error-path-suppression",
      "await-drop",
      ...WAVE_GATE_OPERATORS,
    ]);
    expect(MUTANT_CAP_PER_TASK).toBe(8);
  });

  it("ADR-0036: a Wave Gate plan never holds a Task-only mutant, and its ids are what they were before those operators existed", () => {
    const plan = planOf(GUARDED, lines(1, 8));
    for (const op of ["guard-removal", "boundary-shift", "nullish-fallback", "error-path-suppression", "await-drop"] as const) {
      expect(plan.mutants.map(({ operator }) => operator)).not.toContain(op);
    }
    expect(plan.candidates).toBe(9);
    // The ids of the owner's guard-line mutants, computed before `guard-removal` existed.
    expect(plan.mutants.slice(0, 2).map(({ id, operator }) => [operator, id])).toEqual([
      ["condition-negation", sha256Hex(JSON.stringify([OWNER, 71, 82, "condition-negation"]))],
      ["comparison-flip", sha256Hex(JSON.stringify([OWNER, 78, 80, "comparison-flip"]))],
    ]);
  });

  it("ADR-0036: over generated owners, the Wave Gate plan is the Task selection of the same file with every Task-only operator dropped", () => {
    const waveSet = new Set<string>(WAVE_GATE_OPERATORS);
    fc.assert(fc.property(ownerInput, ({ ownerText, changedLines }) => {
      const gate = planOf(ownerText, changedLines, 1_000);
      const selected = taskMutants([{ path: OWNER, text: ownerText, changedLines }], capOf(1_000));
      if (!selected.ok) throw new Error("generated owner does not parse");
      const waveOnly = selected.value.mutants.filter(({ operator }) => waveSet.has(operator));
      expect(waveOnly.map(({ id }) => id)).toEqual(gate.mutants.map(({ id }) => id));
      expect(waveOnly.map(({ path: _path, ...mutant }) => mutant)).toEqual(gate.mutants);
    }), { seed: 6_101, numRuns: 60 });
  });
});

describe("taskMutants", () => {
  it("ADR-0071: an `if` with no else whose body only exits is a guard, removed whole, before the condition's own mutants", () => {
    const { mutants, candidates } = taskMutantsOf([[OWNER, GUARDED]]);
    const guards = mutants.filter(({ operator }) => operator === "guard-removal");
    expect(guards.map(({ line, original, replacement }) => [line, original, replacement])).toEqual([
      [2, 'if (amount <= 0) throw new Error("amount must be positive");', ";"],
      [3, "if (amount > balance) {\n    return balance;\n  }", ";"],
    ]);
    // Line 6's `if` does not exit, so it is no guard.
    expect(mutants.filter(({ line }) => line === 6).map(({ operator }) => operator)).not.toContain("guard-removal");
    expect(mutants.slice(0, 4).map(({ operator, line }) => [operator, line])).toEqual([
      ["guard-removal", 2], ["condition-negation", 2], ["boundary-shift", 2], ["comparison-flip", 2],
    ]);
    expect(candidates).toBe(mutants.length);
    expect(applyMutant(GUARDED, guards[0]!).split("\n")[1]).toBe("  ;");
  });

  it.each([
    ["an if with an else", "if (x) { return 1; } else { go(); }"],
    ["an if whose body does more than exit", "if (x) { go(); return 1; }"],
    ["an if with an empty body", "if (x) { }"],
  ])("ADR-0071: %s is not a guard", (_label, statement) => {
    const text = `function f() {\n  ${statement}\n}\n`;
    expect(taskMutantsOf([[OWNER, text]]).mutants.map(({ operator }) => operator)).not.toContain("guard-removal");
  });

  it.each(["throw new Error();", "return;", "continue;", "break;"])("ADR-0071: a guard may exit by `%s`", (exit) => {
    const text = `function f() {\n  for (;;) {\n    if (x) ${exit}\n  }\n}\n`;
    expect(taskMutantsOf([[OWNER, text]]).mutants.filter(({ operator }) => operator === "guard-removal")).toHaveLength(1);
  });

  it("ADR-0071: files are taken in the order given, each mutant naming its file, with ids unique across files", () => {
    const { mutants } = taskMutantsOf([["src/b.ts", "g();\n"], ["src/a.ts", "g();\n"]]);
    expect(mutants.map(({ path, operator }) => [path, operator])).toEqual([["src/b.ts", "statement-removal"], ["src/a.ts", "statement-removal"]]);
    expect(new Set(mutants.map(({ id }) => id)).size).toBe(2);
  });

  it("ADR-0071: a file that does not parse refuses the whole selection, naming the file", () => {
    const refused = taskMutants([
      { path: "src/a.ts", text: "g();\n", changedLines: lines(1, 1) },
      { path: "src/broken.ts", text: "function (\n", changedLines: lines(1, 1) },
    ], MUTANT_CAP_PER_TASK);
    expect(refused).toMatchObject({ ok: false, error: { kind: "owner-unparseable", path: "src/broken.ts" } });
  });

  const taskFiles = fc.array(fc.array(fc.constantFrom(
    ...STATEMENTS,
    "if (x) return;",
    "if (x) { throw new Error(); }",
    "const k = x + 1;",
    "const m = a ?? b;",
    "const s = xs.slice(0, n);",
    "try { work(); } catch (e) { fail(e); }",
  ), { minLength: 0, maxLength: 12 }), { minLength: 1, maxLength: 4 })
    .map((files) => files.map((statements, index): readonly [string, string] => [`src/file-${index}.ts`, `function f() {\n${statements.join("\n")}\n}\n`]));

  it("ADR-0071, loom#619: risk-weighted selection holds min(candidates, cap) mutants, fills higher-risk tiers first, spaces evenly within the saturating tier, and preserves file+position order", () => {
    fc.assert(fc.property(taskFiles, fc.integer({ min: 1, max: 12 }), (files, cap) => {
      const all = taskMutantsOf(files);
      const capped = taskMutantsOf(files, cap);
      const n = all.mutants.length;
      expect(capped.candidates).toBe(n);
      expect(capped.mutants.length).toBe(Math.min(n, cap));
      // Subsequence of full candidate list (deterministic file + position order).
      const ids = all.mutants.map((mutant) => mutant.id);
      let cursor = 0;
      for (const mutant of capped.mutants) {
        cursor = ids.indexOf(mutant.id, cursor);
        expect(cursor).toBeGreaterThanOrEqual(0);
        cursor += 1;
      }
      // Tier dominance + exact floor(i * inTier.length / remaining) spacing inside the saturating tier.
      const selectedIds = new Set(capped.mutants.map((mutant) => mutant.id));
      let remaining = Math.min(n, cap);
      for (const tier of [1, 2, 3] as const) {
        const inTier = all.mutants.filter((mutant) => OPERATOR_RISK_TIER[mutant.operator] === tier);
        const expectedTier = inTier.length <= remaining
          ? inTier
          : Array.from({ length: remaining }, (_, i) => inTier[Math.floor((i * inTier.length) / remaining)]!);
        expect(capped.mutants.filter((mutant) => OPERATOR_RISK_TIER[mutant.operator] === tier)).toEqual(expectedTier);
        remaining -= expectedTier.length;
      }
      for (const tier of [1, 2] as const) {
        const droppedHigher = all.mutants.some((mutant) => OPERATOR_RISK_TIER[mutant.operator] <= tier && !selectedIds.has(mutant.id));
        if (droppedHigher) {
          expect(capped.mutants.some((mutant) => OPERATOR_RISK_TIER[mutant.operator] > tier)).toBe(false);
        }
      }
    }), { seed: 6_102, numRuns: 80 });
  });

  it("loom#619: OPERATOR_RISK_TIER assigns every operator to its documented risk tier", () => {
    expect(OPERATOR_RISK_TIER).toEqual({
      "guard-removal": 1,
      "boundary-shift": 1,
      "error-path-suppression": 1,
      "condition-negation": 1,
      "comparison-flip": 1,
      "nullish-fallback": 2,
      "await-drop": 2,
      "logical-swap": 2,
      "return-value-replacement": 2,
      "boolean-literal-flip": 2,
      "statement-removal": 3,
    });
  });

  it("loom#619: boundary-shift mutates < <-> <=, > <-> >=, + 1 <-> - 1 (non-string), and .slice(0, n) -> .slice(0, n - 1)", () => {
    const text = [
      "export function bounds(x: number, xs: number[], n: number, obj: { len: number }, getLen: () => number, lens: number[], slice: (a: number, b: number) => number[], rest: [number]) {",
      "  const a = x < 10;",
      "  const b = x <= 10;",
      "  const c = x > 0;",
      "  const d = x >= 0;",
      "  const e = x + 1;",
      "  const f = x - 1;",
      "  const e2 = x + 2;",
      "  const f2 = x - 2;",
      '  const g = "prefix" + 1;',
      '  const gChain = "prefix" + x + 1;',
      '  const gRight = x + "suffix" + 1;',
      "  const h = `${x}` + 1;",
      "  const i = xs.slice(0, n);",
      "  const iNum = xs.slice(0, 3);",
      "  const iProp = xs.slice(0, obj.len);",
      "  const iCall = xs.slice(0, getLen());",
      "  const iElem = xs.slice(0, lens[0]);",
      "  const iParen = xs.slice(0, (n));",
      "  const j = xs.slice(0, n + 2);",
      "  const k = xs.slice(0, 0);",
      "  const l = xs.slice(1, n);",
      "  const m = xs.slice(0);",
      "  const o = xs.other(0, n);",
      "  const p = slice(0, n);",
      "  const q = xs.slice(0, ...rest);",
      "  return [a, b, c, d, e, f, e2, f2, g, gChain, gRight, h, i, iNum, iProp, iCall, iElem, iParen, j, k, l, m, o, p, q];",
      "}",
      "",
    ].join("\n");
    const shiftMutants = taskMutantsOf([[OWNER, text]]).mutants.filter(({ operator }) => operator === "boundary-shift");
    expect(shiftMutants.map(({ line, original, replacement }) => [line, original, replacement])).toEqual([
      [2, "<", "<="],
      [3, "<=", "<"],
      [4, ">", ">="],
      [5, ">=", ">"],
      [6, "+", "-"],
      [7, "-", "+"],
      [14, "n", "n - 1"],
      [15, "3", "3 - 1"],
      [16, "obj.len", "obj.len - 1"],
      [17, "getLen()", "getLen() - 1"],
      [18, "lens[0]", "lens[0] - 1"],
      [19, "(n)", "(n) - 1"],
      [20, "n + 2", "(n + 2) - 1"],
    ]);
    for (const mutant of shiftMutants) {
      const mutated = applyMutant(text, mutant);
      expect(taskMutants([{ path: OWNER, text: mutated, changedLines: lines(1, 29) }], capOf(10)).ok).toBe(true);
    }
  });

  it("loom#619: nullish-fallback drops ?? fallback unless right side is already undefined", () => {
    const text = [
      "export function fallback(a?: string, b?: string) {",
      '  const x = a ?? "default";',
      "  const y = a ?? b ?? 'last';",
      "  const z = a ?? undefined;",
      "  return [x, y, z];",
      "}",
      "",
    ].join("\n");
    const fallbacks = taskMutantsOf([[OWNER, text]]).mutants
      .filter(({ operator }) => operator === "nullish-fallback")
      .map(({ line, original, replacement }) => [line, original, replacement]);
    expect(fallbacks).toEqual([
      [2, 'a ?? "default"', "a"],
      [3, "a ?? b", "a"],
      [3, "a ?? b ?? 'last'", "a ?? b"],
    ]);
  });

  it("loom#619: error-path-suppression empties non-empty catch blocks and skips empty ones", () => {
    const text = [
      "export function recover(run: () => number): number {",
      "  try { return run(); } catch (err) { log(err); return -1; }",
      "  try { run(); } catch " + "{}",
      "}",
      "",
    ].join("\n");
    const suppressed = taskMutantsOf([[OWNER, text]]).mutants
      .filter(({ operator }) => operator === "error-path-suppression")
      .map(({ line, original, replacement }) => [line, original, replacement]);
    expect(suppressed).toEqual([
      [2, "{ log(err); return -1; }", "{}"],
    ]);
  });

  it("loom#619: await-drop removes await and parenthesizes signed, object, function, and class operands so mutated code always parses", () => {
    const text = [
      "export async function load(p: Promise<number>) {",
      "  const v = await p;",
      "  const neg = -await -p;",
      "  const pos = +await +p;",
      "  const objFn = async () => await { a: 1, b: 2 };",
      "  await function () {}();",
      "  await async function () {}();",
      "  await class {};",
      "  return [v, neg, pos, objFn];",
      "}",
      "",
    ].join("\n");
    const dropMutants = taskMutantsOf([[OWNER, text]]).mutants.filter(({ operator }) => operator === "await-drop");
    expect(dropMutants.map(({ line, original, replacement }) => [line, original, replacement])).toEqual([
      [2, "await p", "p"],
      [3, "await -p", "(-p)"],
      [4, "await +p", "(+p)"],
      [5, "await { a: 1, b: 2 }", "({ a: 1, b: 2 })"],
      [6, "await function () {}()", "(function () {}())"],
      [7, "await async function () {}()", "(async function () {}())"],
      [8, "await class {}", "(class {})"],
    ]);
    for (const mutant of dropMutants) {
      const mutated = applyMutant(text, mutant);
      expect(taskMutants([{ path: OWNER, text: mutated, changedLines: lines(1, 10) }], capOf(10)).ok).toBe(true);
    }
  });

  it("loom#619: risk-weighted selection prioritizes Tier-1 over Tier-2 (including await-drop) over Tier-3 boilerplate", () => {
    const text = [
      "export async function process(x: number, p: Promise<number>, a?: string) {",
      "  step1();",
      "  step2();",
      "  const v = await p;",
      '  const s = a ?? "x";',
      "  if (x <= 0) throw new Error();",
      "  try { work(); } catch { fail(); }",
      "  return v + s.length;",
      "}",
      "",
    ].join("\n");
    // Cap 5 picks all 5 Tier-1 sites ahead of Tier-2 (await-drop, nullish-fallback, return-value-replacement) and Tier-3 (statement-removal).
    expect(taskMutantsOf([[OWNER, text]], 5).mutants.map(({ operator }) => operator)).toEqual([
      "guard-removal",
      "condition-negation",
      "boundary-shift",
      "comparison-flip",
      "error-path-suppression",
    ]);
    // Cap 8 fills all 5 Tier-1 + all 3 Tier-2 sites (await-drop, nullish-fallback, return-value-replacement) before any Tier-3 statement-removal.
    expect(taskMutantsOf([[OWNER, text]], 8).mutants.map(({ operator }) => operator)).toEqual([
      "await-drop",
      "nullish-fallback",
      "guard-removal",
      "condition-negation",
      "boundary-shift",
      "comparison-flip",
      "error-path-suppression",
      "return-value-replacement",
    ]);
  });

  it("loom#619: risk-weighted selection takes Tier-2 before Tier-3 and spaces evenly (not prefix) within the saturating tier", () => {
    const text = [
      "export function fallback(a?: string) {",
      "  step1();",
      "  step2();",
      "  step3();",
      "  step4();",
      '  const v = a ?? "x";',
      "  return v;",
      "}",
      "",
    ].join("\n");
    expect(taskMutantsOf([[OWNER, text]], 2).mutants.map(({ operator }) => operator)).toEqual([
      "nullish-fallback",
      "return-value-replacement",
    ]);
    // Cap 4: both Tier-2 sites plus 2 evenly spaced of 4 Tier-3 statement-removals -> indices floor(0*4/2)=0 (line 2) and floor(1*4/2)=2 (line 4), NOT prefix lines 2 & 3.
    const cap4 = taskMutantsOf([[OWNER, text]], 4);
    expect(cap4.mutants.map(({ operator, line }) => [operator, line])).toEqual([
      ["statement-removal", 2],
      ["statement-removal", 4],
      ["nullish-fallback", 6],
      ["return-value-replacement", 7],
    ]);
  });

  it("ADR-0071: the selection is deterministic, and every mutant rewrites only its own span on a changed line of its own file", () => {
    fc.assert(fc.property(taskFiles, (files) => {
      const texts = new Map(files);
      const first = taskMutantsOf(files, MUTANT_CAP_PER_TASK);
      expect(JSON.stringify(taskMutantsOf(files, MUTANT_CAP_PER_TASK))).toBe(JSON.stringify(first));
      for (const mutant of first.mutants) {
        const text = texts.get(mutant.path) ?? "";
        expect(text.slice(mutant.start, mutant.end)).toBe(mutant.original);
        const mutated = applyMutant(text, mutant);
        expect(mutated).not.toBe(text);
        expect(mutated.slice(0, mutant.start) + mutated.slice(mutant.start + mutant.replacement.length)).toBe(text.slice(0, mutant.start) + text.slice(mutant.end));
      }
    }), { seed: 6_103, numRuns: 60 });
  });
});

describe("a Java owner's plan (issue #254)", () => {
  const JAVA_OWNER = "billing/src/main/java/p/q/C.java";
  const JAVA_SOURCE = [
    "package p.q;",
    "",
    "final class C {", // 3
    "  static boolean blocks(int score, String reason) {", // 4
    "    if (score < 20 && !reason.isEmpty()) {", // 5
    "      return true;", // 6
    "    }", // 7
    "    return false;", // 8
    "  }", // 9
    "}", // 10
    "",
  ].join("\n");

  it("offers the Wave Gate's operators with Java text, on the changed lines only", () => {
    const plan = planAt(JAVA_OWNER, JAVA_SOURCE, lines(5, 6));
    expect(plan.mutants.map(({ operator, line, original, replacement }) => [operator, line, original, replacement])).toEqual([
      ["condition-negation", 5, "score < 20 && !reason.isEmpty()", "!(score < 20 && !reason.isEmpty())"],
      ["comparison-flip", 5, "<", ">="],
      ["logical-swap", 5, "&&", "||"],
      ["boolean-literal-flip", 6, "true", "false"],
      ["return-value-replacement", 6, "true", "!(true)"],
    ]);
  });

  it("reports the column a Java site starts at, which the survivor diagnostic prints", () => {
    const plan = planAt(JAVA_OWNER, JAVA_SOURCE, lines(5, 5));
    expect(plan.mutants.map(({ operator, line, column }) => [operator, line, column])).toEqual([
      ["condition-negation", 5, 9],
      ["comparison-flip", 5, 15],
      ["logical-swap", 5, 20],
    ]);
  });

  it("applies each Java mutant to Java that still parses, so none is born invalid", () => {
    const plan = planAt(JAVA_OWNER, JAVA_SOURCE, lines(1, 10));
    for (const mutant of plan.mutants) {
      const mutated = applyMutant(JAVA_SOURCE, mutant);
      expect(parseJava(mutated).ok, `${mutant.operator}: ${mutant.original} → ${mutant.replacement}`).toBe(true);
    }
  });

  it("refuses a Java owner the grammar cannot parse as owner-unparseable with the grammar's diagnostic, never a plan", () => {
    const refused = mutationPlan({ ownerPath: JAVA_OWNER, ownerText: "final class C { void f( {\n", changedLines: lines(1, 1), cap: capOf(24) });
    expect(refused).toMatchObject({ ok: false, error: { kind: "owner-unparseable" } });
    if (refused.ok || refused.error.kind !== "owner-unparseable") throw new Error(`expected owner-unparseable, got ${JSON.stringify(refused)}`);
    expect(refused.error.diagnostics[0]).toMatch(/^Java parsing failed/u);
    expect(mutationPlanRefusalText(refused.error)).toContain("does not parse");
  });

  it("refuses a Java path outside a source root as unsupported-language, never as a parse error", () => {
    const refused = mutationPlan({ ownerPath: "p/q/C.java", ownerText: JAVA_SOURCE, changedLines: lines(5, 6), cap: capOf(24) });
    expect(refused).toMatchObject({ ok: false, error: { kind: "unsupported-language" } });
    if (refused.ok || refused.error.kind !== "unsupported-language") throw new Error("a path outside every source root was planned");
    expect(refused.error.detail).toContain("src/main/java");
    expect(mutationPlanRefusalText(refused.error)).toContain("cannot be mutated");
  });

  it("refuses a language no reader reads as unsupported-language, never as owner-unparseable", () => {
    for (const ownerPath of ["src/main/kotlin/C.kt", "src/main/scala/C.scala", "src/C.rs", "src/c.d.ts"]) {
      const refused = mutationPlan({ ownerPath, ownerText: "class C {}\n", changedLines: lines(1, 1), cap: capOf(24) });
      expect(refused, ownerPath).toMatchObject({ ok: false, error: { kind: "unsupported-language" } });
    }
  });

  it("a Task's mutants cover Java files too, guard-removal included", () => {
    const guard = [
      "package p.q;",
      "",
      "final class G {",
      "  void guard(int score) {",
      "    if (score < 0) {",
      "      throw new IllegalArgumentException();",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    const mutants = taskMutantsOf([[JAVA_OWNER, guard]]);
    expect(mutants.mutants.map(({ operator }) => operator)).toEqual(
      expect.arrayContaining(["guard-removal", "boundary-shift", "condition-negation", "comparison-flip"]),
    );
    for (const mutant of mutants.mutants) {
      expect(parseJava(applyMutant(guard, mutant)).ok, mutant.operator).toBe(true);
    }
  });

  it("refuses a Task file no reader reads, naming the file and the reason", () => {
    const refused = taskMutants([{ path: "src/main/kotlin/C.kt", text: "class C\n", changedLines: lines(1, 1) }], capOf(8));
    expect(refused).toMatchObject({ ok: false, error: { kind: "unsupported-language", path: "src/main/kotlin/C.kt" } });
  });
});
