import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { dirname, join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { canonicalSpecBeside } from "../fixtures/spec-index-fixture";
import handler from "../../src/handlers/helpers/validate-task-graph";
import populateHandler from "../../src/handlers/helpers/populate-task-graph";
import { capturing, NO_OBLIGATIONS } from "../fixtures/decompose-capture";

/** Each payload recorded as the decompose agent's admitted capture first (ADR-0129). */
const populate = capturing(populateHandler);
import {
  validateModelBindings,
  checkPlanDeclarations,
  checkPlanModelBindings,
  modelBindingDepsAt,
  type ModelBindingDeps,
  type PlanBindingDeps,
} from "../../src/handlers/helpers/validate-model-bindings";
import { parseRuleFile } from "../../src/linter/loader";
import { pathsMatch } from "../../src/core/plan-path-match";
import { parseTaskVerificationPolicy } from "../../src/core/verification-policy";
import { artifactDigestOfBytes, sha256Hex } from "../../src/core/digest";
import { parsePlanExportBindings, parsePlanModels, type PlanInvariant, type PlanModels } from "../../src/core/parse-plan-models";
import type { ContractProblem, InvariantOwnership, OwnershipProblem } from "../../src/types";
import { invariantId } from "../fixtures/owner-obligation";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";

function errorsOf(r: { ok: true } | { ok: false; errors: readonly string[] }): readonly string[] {
  return r.ok ? [] : r.errors;
}

function expectError(r: { ok: true } | { ok: false; errors: readonly string[] }, substring: string): void {
  expect(r.ok).toBe(false);
  expect(errorsOf(r).some((e) => e.includes(substring))).toBe(true);
}

const NO_MODELS: PlanModels = { lifecycles: [], pipeline: null, invariants: [], contracts: [], strays: [] };

const NO_FILES: PlanBindingDeps = {
  baseDir: "/the/base",
  readFile: (path) => ({ ok: false, error: `ENOENT: ${path}` }),
  readPlan: (path) => ({ ok: false, error: `ENOENT: ${path}` }),
  pathPresence: () => ({ kind: "absent" }),
};

function depsWith(files: Record<string, string>): PlanBindingDeps {
  return {
    baseDir: "/the/base",
    readFile: (path) => path in files
      ? { ok: true, content: files[path]! }
      : { ok: false, error: `ENOENT: ${path}` },
    readPlan: (path) => path in files
      ? { ok: true, bytes: Buffer.from(files[path]!) }
      : { ok: false, error: `ENOENT: ${path}` },
    pathPresence: (path) => (path in files ? { kind: "present" } : { kind: "absent" }),
  };
}

/** No files, but a plan read that serves `bytes` for any path, recording each path it was asked for. */
const servingPlanBytes = (bytes: Uint8Array, reads: string[]): PlanBindingDeps => ({
  ...NO_FILES,
  readPlan: (path) => {
    reads.push(path);
    return { ok: true, bytes };
  },
});

const UNOWNED: InvariantOwnership = { kind: "unowned", reason: "a prohibition" };
const CHECKABLE: PlanInvariant["tier"] = { status: "ok", tier: "checkable" };

/** An advisory, unowned invariant with no rule file; each test overrides only
 *  the field it exercises. */
const invariant = (overrides: Partial<PlanInvariant> = {}): PlanInvariant => ({
  id: invariantId("INV-1"),
  title: "X",
  tier: { status: "ok", tier: "advisory" },
  ruleFile: null,
  statement: null,
  ownership: UNOWNED,
  ...overrides,
});

/** A plan whose one invariant declares the given ownership. */
const modelsWithOwnership = (ownership: InvariantOwnership): PlanModels => ({
  ...NO_MODELS,
  invariants: [invariant({ id: invariantId("INV-3"), title: "Probes fail closed", ownership })],
});

const OWNED: InvariantOwnership = {
  kind: "owned",
  owner: "src/probe.ts",
  siblings: [{ path: "src/panel.ts", note: null }, { path: "src/review.ts", note: "replay guard" }],
  matrixTest: "tests/probe.matrix.test.ts",
  mutation: { kind: "verify" },
};

function task(overrides: Record<string, unknown>): Record<string, unknown> {
  return { id: "T1", description: "x", agent: "code-implementer-agent", wave: 1, depends_on: [], ...overrides };
}

describe("pathsMatch", () => {
  it("matches exact normalized paths", () => {
    expect(pathsMatch("src/order-machine.ts", "./src/order-machine.ts")).toBe(true);
  });

  it("matches an absolute task path against a relative declaration", () => {
    expect(pathsMatch("/repo/src/order-machine.ts", "src/order-machine.ts")).toBe(true);
  });

  it("does NOT let a bare-basename task entry satisfy a pathed declaration", () => {
    expect(pathsMatch("order-machine.ts", "src/domain/order/order-machine.ts")).toBe(false);
  });

  it("does NOT match a different file with the same basename", () => {
    expect(pathsMatch("src/other/machine.ts", "src/order/machine.ts")).toBe(false);
  });

  it("a declaration with no directory segment only matches exactly", () => {
    expect(pathsMatch("order-machine.ts", "order-machine.ts")).toBe(true);
    expect(pathsMatch("deep/tree/order-machine.ts", "order-machine.ts")).toBe(false);
  });
});

describe("validateModelBindings", () => {
  it("passes trivially when the plan declares no models", () => {
    expect(validateModelBindings(NO_MODELS, [], NO_FILES).ok).toBe(true);
  });

  it("turns every parser stray into an error (typos are not opt-outs)", () => {
    const models: PlanModels = {
      ...NO_MODELS,
      strays: [
        { kind: "near-miss-heading", heading: "## Lifecycles:" },
        { kind: "bad-block-grammar", heading: "INV-A1: x", section: "Invariants", prefix: "INV" },
      ],
    };
    const result = validateModelBindings(models, [], NO_FILES);
    expect(errorsOf(result)).toHaveLength(2);
    expectError(result, "Model declaration problem");
    // rendered context survives into the error text
    expectError(result, "near-miss section heading '## Lifecycles:'");
    expectError(result, "'### INV-A1: x' inside '## Invariants'");
  });

  describe("lifecycles", () => {
    it("rejects a lifecycle with no machine file (descriptive model)", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: null }] };
      const result = validateModelBindings(models, [task({})], NO_FILES);
      expectError(result, "LC-1");
      expectError(result, "descriptive model");
    });

    it("rejects a lifecycle whose machine file is in no task's file_list", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: "src/order-machine.ts" }] };
      const result = validateModelBindings(models, [task({ file_list: ["src/other.ts"] })], NO_FILES);
      expectError(result, "not in any task's file_list");
    });

    it("rejects a bare-basename file_list entry against a pathed declaration", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: "src/domain/order-machine.ts" }] };
      const result = validateModelBindings(models, [task({ file_list: ["order-machine.ts"] })], NO_FILES);
      expectError(result, "not in any task's file_list");
    });

    it("accepts an exact file_list binding", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: "src/order-machine.ts" }] };
      const result = validateModelBindings(models, [task({ file_list: ["src/order-machine.ts", "src/order-machine.test.ts"] })], NO_FILES);
      expect(result.ok).toBe(true);
    });

    it("binds a relative plan path to an absolute task path (suffix match)", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: "src/order-machine.ts" }] };
      const result = validateModelBindings(models, [task({ file_list: ["/repo/src/order-machine.ts"] })], NO_FILES);
      expect(result.ok).toBe(true);
    });

    it("binds a ./-prefixed path", () => {
      const models: PlanModels = { ...NO_MODELS, lifecycles: [{ id: "LC-1", title: "Order", machineFile: "./src/order-machine.ts" }] };
      const result = validateModelBindings(models, [task({ file_list: ["src/order-machine.ts"] })], NO_FILES);
      expect(result.ok).toBe(true);
    });
  });

  describe("pipeline", () => {
    it("rejects a Pipeline section with no AuthoredDag path", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: null, declaredNodes: [] } };
      // The section's own defect, never the read of a file it does not name.
      expect(errorsOf(validateModelBindings(models, [], NO_FILES))).toEqual([
        expect.stringContaining("Pipeline section declares no '**AuthoredDag:**' path"),
      ]);
    });

    it("rejects a missing AuthoredDag file", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "plans/x.dag.authored.json", declaredNodes: [] } };
      expectError(validateModelBindings(models, [], NO_FILES), "cannot read AuthoredDag");
    });

    it("rejects invalid JSON and preserves the parse error detail", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: [] } };
      const result = validateModelBindings(models, [], depsWith({ "x.json": "{nope" }));
      expectError(result, "not valid JSON:");
      // the message carries the underlying SyntaxError text, not just a label
      expect(errorsOf(result).some((e) => e.length > "Pipeline: AuthoredDag file 'x.json' is not valid JSON:".length + 3)).toBe(true);
    });

    it.each(['{"name":"p"}', "null", "7", "[]"])("rejects the AuthoredDag %s: it has no nodes array", (dag) => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: [] } };
      expectError(validateModelBindings(models, [], depsWith({ "x.json": dag })), "'nodes' array");
    });

    it("accepts a structurally sound AuthoredDag (deep validation is fugue's)", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: [] } };
      const result = validateModelBindings(models, [], depsWith({ "x.json": JSON.stringify({ name: "p", nodes: [{ id: "a" }] }) }));
      expect(result.ok).toBe(true);
    });

    it("accepts when every plan-declared node appears in the sidecar", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: ["fetch-order", "enrich"] } };
      const dag = JSON.stringify({ nodes: [{ id: "fetch-order" }, { id: "enrich", kind: "llm" }] });
      expect(validateModelBindings(models, [], depsWith({ "x.json": dag })).ok).toBe(true);
    });

    it("rejects when a plan-declared node is absent from the sidecar (drift)", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: ["fetch-order", "review"] } };
      const dag = JSON.stringify({ nodes: [{ id: "fetch-order" }] }); // 'review' dropped
      const result = validateModelBindings(models, [], depsWith({ "x.json": dag }));
      expectError(result, "have drifted");
      expect(errorsOf(result).some((e) => e.includes("review"))).toBe(true);
    });

    it("flags substring-collision drift: declared 'fetch' is NOT satisfied by a sidecar node 'fetch-order'", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: ["fetch"] } };
      const dag = JSON.stringify({ nodes: [{ id: "fetch-order" }] }); // substring, not the same node
      const result = validateModelBindings(models, [], depsWith({ "x.json": dag }));
      expectError(result, "have drifted");
      expect(errorsOf(result).some((e) => e.includes("fetch"))).toBe(true);
    });

    it("does not accept a declared node name found only in node metadata", () => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: ["review"] } };
      const dag = JSON.stringify({ nodes: [{ id: "fetch", description: "then review" }] });
      expectError(validateModelBindings(models, [], depsWith({ "x.json": dag })), "have drifted");
    });

    it.each([
      [{ nodes: ["fetch"] }, "nodes[0] must be an object"],
      [{ nodes: [null] }, "nodes[0] must be an object"],
      [{ nodes: [["fetch"]] }, "nodes[0] must be an object"],
      [{ nodes: [{ id: "  " }] }, "nodes[0].id must be a non-empty string"],
      [{ nodes: [{ kind: "fetch" }] }, "nodes[0].id"],
      [{ nodes: [{ id: " fetch " }] }, "surrounding whitespace"],
      [{ nodes: [{ id: "fetch" }, { id: "fetch" }] }, "duplicates 'fetch'"],
    ])("rejects malformed or duplicate AuthoredDag node identities", (dag, message) => {
      const models: PlanModels = { ...NO_MODELS, pipeline: { dagFile: "x.json", declaredNodes: [] } };
      expectError(validateModelBindings(models, [], depsWith({ "x.json": JSON.stringify(dag) })), message);
    });
  });

  describe("invariants", () => {
    it("rejects a missing tier with the missing-specific message", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: { status: "absent" } })] };
      const result = validateModelBindings(models, [], NO_FILES);
      expectError(result, "missing '**Tier:**'");
      expectError(result, "'checkable' or 'advisory'");
    });

    it("rejects an unrecognized tier, naming the raw text it saw", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: { status: "unrecognized", raw: "enforced-ish" } })] };
      const result = validateModelBindings(models, [], NO_FILES);
      expectError(result, "unrecognized '**Tier:**' 'enforced-ish'");
      expectError(result, "'checkable' or 'advisory'");
    });

    it("rejects a checkable invariant with no rule file", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: CHECKABLE })] };
      expectError(validateModelBindings(models, [], NO_FILES), "must be a lint rule");
    });

    it("rejects an ADVISORY invariant that declares a rule file (mis-tiered intent)", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ ruleFile: "r.json" })] };
      expectError(validateModelBindings(models, [], NO_FILES), "advisory invariants are never enforced");
    });

    it("rejects a checkable invariant whose rule file does not exist", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: CHECKABLE, ruleFile: ".claude/linter/rules/inv-1.json" })] };
      expectError(validateModelBindings(models, [], NO_FILES), "cannot read rule file");
    });

    // loom#329 B10: `kind` and `name` alone once passed here, and the rule then
    // blocked every edit of the first Wave, when the linter could not load it.
    it.each([
      ["no 'kind'", JSON.stringify({ pattern: "x" })],
      ["only 'kind' and 'name'", JSON.stringify({ kind: "regex", name: "inv-1" })],
      ["a pattern that does not compile", JSON.stringify({ kind: "regex", name: "inv-1", description: "d", extensions: [".ts"], pattern: "(", fixHint: "f", enabled: true })],
      ["invalid JSON", "{{"],
    ])("rejects a rule file with %s, in the linter loader's own words", (_name, content) => {
      let loaderMessage = "";
      try {
        parseRuleFile(content, "r.json", "project");
      } catch (error) {
        loaderMessage = error instanceof Error ? error.message : String(error);
      }
      expect(loaderMessage).toContain("r.json");
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: CHECKABLE, ruleFile: "r.json" })] };
      expect(errorsOf(validateModelBindings(models, [], depsWith({ "r.json": content })))).toEqual([`INV-1: ${loaderMessage}`]);
    });

    it("accepts a checkable invariant bound to an existing rule file", () => {
      const rule = JSON.stringify({ kind: "regex", name: "inv-1", description: "d", extensions: [".ts"], pattern: "x", fixHint: "f", enabled: true });
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ tier: CHECKABLE, ruleFile: "r.json" })] };
      expect(validateModelBindings(models, [], depsWith({ "r.json": rule })).ok).toBe(true);
    });

    it("accepts an advisory invariant with no rule file (honest prose)", () => {
      const models: PlanModels = { ...NO_MODELS, invariants: [invariant({ id: invariantId("INV-2"), title: "SLA" })] };
      expect(validateModelBindings(models, [], NO_FILES).ok).toBe(true);
    });
  });

  describe("invariant ownership", () => {
    it("accepts an unowned invariant (a prohibition with a reason)", () => {
      expect(validateModelBindings(modelsWithOwnership(UNOWNED), [], NO_FILES).ok).toBe(true);
    });

    it("renders every problem of a malformed declaration, naming the invariant", () => {
      const result = validateModelBindings(
        modelsWithOwnership({ kind: "malformed", problems: [{ kind: "missing-owner" }, { kind: "malformed-sibling", line: "b.ts, c.ts" }] }),
        [],
        NO_FILES,
      );
      expect(errorsOf(result)).toHaveLength(2);
      expectError(result, "INV-3");
      expectError(result, "'**Owner module:**'");
      expectError(result, "'b.ts, c.ts'");
    });

    // These messages are the remediation text an operator reads when a plan
    // is refused; each must name its own label, never an empty or wrong one.
    it.each<[OwnershipProblem, string]>([
      [{ kind: "missing-owner" }, "no '**Owner module:**' declared"],
      [{ kind: "unowned-without-reason" }, "'**Owner module:** none' needs an '**Unowned reason:**'"],
      [{ kind: "owner-fields-on-unowned", labels: ["Sibling entry points", "Matrix test"] },
        "an unowned invariant declares '**Sibling entry points:**' and '**Matrix test:**'"],
      [{ kind: "reason-on-owned" }, "declares both an owner module and an '**Unowned reason:**'"],
      [{ kind: "missing-siblings" }, "no '**Sibling entry points:**' declared"],
      [{ kind: "malformed-sibling", line: "- none" }, "sibling entry point line '- none' is not '- path — note'"],
      [{ kind: "missing-matrix-test" }, "no '**Matrix test:**' declared"],
    ])("renders the %o problem as its own remediation", (problem, message) => {
      const result = validateModelBindings(modelsWithOwnership({ kind: "malformed", problems: [problem] }), [], NO_FILES);
      expect(errorsOf(result)).toEqual([expect.stringContaining(`INV-3 ("Probes fail closed"): ${message}`)]);
    });

    // The parser and the validator share types, not tests: this pins that a
    // plan as written parses into a value the validator judges correctly.
    describe("from plan text to verdict", () => {
      const PLAN = [
        "## Invariants",
        "",
        "### INV-3: Probes fail closed",
        "",
        "**Tier:** advisory",
        "**Owner module:** `src/probe.ts`",
        "**Sibling entry points:**",
        "",
        "- `src/panel.ts` — session marker",
        "- src/review.ts – replay guard",
        "**Matrix test:** `tests/probe.matrix.test.ts`",
        "",
      ].join("\n");

      it("accepts a decomposition that builds the owner first and updates the matrix test", () => {
        const tasks = [
          task({ id: "T1", file_list: ["src/probe.ts", "tests/probe.matrix.test.ts"] }),
          task({ id: "T2", depends_on: ["T1"], file_list: ["/repo/src/panel.ts"] }),
        ];
        expect(validateModelBindings(parsePlanModels(PLAN), tasks, depsWith({ "src/review.ts": "" })).ok).toBe(true);
      });

      it("refuses a sibling built before its owner and a family change with no matrix test", () => {
        const tasks = [
          task({ id: "T1", file_list: ["src/probe.ts"] }),
          task({ id: "T2", file_list: ["src/review.ts"] }),
        ];
        const result = validateModelBindings(parsePlanModels(PLAN), tasks, depsWith({ "src/panel.ts": "", "tests/probe.matrix.test.ts": "" }));
        expectError(result, "T1, T2 touches the family");
        expectError(result, "T2 changes sibling entry point 'src/review.ts'");
        expect(errorsOf(result)).toHaveLength(2);
      });

      it("refuses an empty owner label instead of reading the next line as the owner", () => {
        const result = validateModelBindings(parsePlanModels(PLAN.replace("**Owner module:** `src/probe.ts`", "**Owner module:**")), [], NO_FILES);
        expect(errorsOf(result)).toEqual([expect.stringContaining("no '**Owner module:**' declared")]);
      });
    });

    it("accepts an owned family whose paths exist and whose matrix test is untouched", () => {
      const deps = depsWith({ "src/probe.ts": "", "src/panel.ts": "", "src/review.ts": "", "tests/probe.matrix.test.ts": "" });
      expect(validateModelBindings(modelsWithOwnership(OWNED), [task({ file_list: ["src/unrelated.ts"] })], deps).ok).toBe(true);
    });

    it("accepts paths that do not exist yet when a task creates them", () => {
      const tasks = [
        task({ id: "T1", file_list: ["src/probe.ts", "tests/probe.matrix.test.ts"] }),
        task({ id: "T2", depends_on: ["T1"], file_list: ["src/panel.ts", "src/review.ts"] }),
      ];
      expect(validateModelBindings(modelsWithOwnership(OWNED), tasks, NO_FILES).ok).toBe(true);
    });

    it("rejects a path that neither exists nor is in any task's file_list", () => {
      const deps = depsWith({ "src/probe.ts": "", "src/panel.ts": "", "tests/probe.matrix.test.ts": "" });
      const result = validateModelBindings(modelsWithOwnership(OWNED), [], deps);
      expectError(result, "INV-3");
      expectError(result, "sibling entry point 'src/review.ts'");
      expectError(result, "neither exists nor is in any task's file_list");
    });

    it("rejects a path whose presence cannot be observed, with the cause", () => {
      const deps: ModelBindingDeps = {
        ...depsWith({ "src/panel.ts": "", "src/review.ts": "", "tests/probe.matrix.test.ts": "" }),
        pathPresence: (path) => (path === "src/probe.ts" ? { kind: "unknown", cause: "ELOOP" } : { kind: "present" }),
      };
      const result = validateModelBindings(modelsWithOwnership(OWNED), [], deps);
      expectError(result, "owner module 'src/probe.ts'");
      expectError(result, "ELOOP");
    });

    it("rejects a path given two roles in one invariant", () => {
      const deps = depsWith({ "src/probe.ts": "", "src/review.ts": "", "tests/probe.matrix.test.ts": "" });
      const twice: InvariantOwnership = { ...OWNED, siblings: [{ path: "./src/probe.ts", note: null }, { path: "src/review.ts", note: null }, { path: "src/review.ts", note: null }] } as InvariantOwnership;
      const result = validateModelBindings(modelsWithOwnership(twice), [], deps);
      expectError(result, "'src/probe.ts' is both the owner module and a sibling entry point");
      expectError(result, "'src/review.ts' is listed twice as a sibling entry point");
    });

    it("rejects a plan that touches the family without touching its matrix test", () => {
      const deps = depsWith({ "src/probe.ts": "", "src/panel.ts": "", "src/review.ts": "", "tests/probe.matrix.test.ts": "" });
      const result = validateModelBindings(modelsWithOwnership(OWNED), [task({ id: "T4", file_list: ["src/panel.ts"] })], deps);
      expectError(result, "T4 touches the family");
      expectError(result, "matrix test 'tests/probe.matrix.test.ts'");
    });

    it("rejects a sibling task that does not depend on the task building the owner", () => {
      const tasks = [
        task({ id: "T1", file_list: ["src/probe.ts", "tests/probe.matrix.test.ts"] }),
        task({ id: "T2", depends_on: [], file_list: ["src/panel.ts"] }),
        task({ id: "T3", depends_on: ["T2"], file_list: ["src/review.ts"] }),
      ];
      const result = validateModelBindings(modelsWithOwnership(OWNED), tasks, depsWith({}));
      expectError(result, "T2 changes sibling entry point 'src/panel.ts'");
      expectError(result, "must depend on T1");
      // T3 reaches neither T1 directly nor transitively
      expectError(result, "T3 changes sibling entry point 'src/review.ts'");
    });

    it("accepts a transitive dependency on the owner task, and the owner task touching a sibling itself", () => {
      const tasks = [
        task({ id: "T1", file_list: ["src/probe.ts", "src/panel.ts", "tests/probe.matrix.test.ts"] }),
        task({ id: "T2", depends_on: ["T1"], file_list: [] }),
        task({ id: "T3", depends_on: ["T2"], file_list: ["src/review.ts"] }),
      ];
      expect(validateModelBindings(modelsWithOwnership(OWNED), tasks, depsWith({})).ok).toBe(true);
    });

    it("rejects a matrix test that first lands after the Wave the gate first verifies the family in", () => {
      const tasks = [
        task({ id: "T1", file_list: ["src/probe.ts"] }),
        task({ id: "T2", wave: 2, depends_on: ["T1"], file_list: ["src/panel.ts", "tests/probe.matrix.test.ts"] }),
      ];
      const result = validateModelBindings(modelsWithOwnership(OWNED), tasks, depsWith({ "src/review.ts": "" }));
      expect(errorsOf(result)).toEqual([expect.stringContaining(
        "T1 change the family in Wave 1, but the matrix test 'tests/probe.matrix.test.ts' first lands in Wave 2 (T2)",
      )]);
    });

    it("accepts siblings landing Wave by Wave, each Wave updating the matrix test", () => {
      const tasks = [
        task({ id: "T1", file_list: ["src/probe.ts", "tests/probe.matrix.test.ts"] }),
        task({ id: "T2", wave: 2, depends_on: ["T1"], file_list: ["src/panel.ts", "tests/probe.matrix.test.ts"] }),
        task({ id: "T3", wave: 3, depends_on: ["T2"], file_list: ["src/review.ts", "tests/probe.matrix.test.ts"] }),
      ];
      expect(validateModelBindings(modelsWithOwnership(OWNED), tasks, NO_FILES).ok).toBe(true);
    });

    it("a contract Task's stub of the owner owes nothing: the matrix test may land with the first real change", () => {
      const CONTRACT_PLAN = [
        "## Contracts", "",
        "### CT-1: Probe surface", "",
        "**Types file:** `src/probe-contract.ts`",
        "**Acceptance tests:**",
        "- `tests/probe.acceptance.test.ts` — AS-001",
        "**Statement:** Probes fail closed.", "",
      ].join("\n");
      const models: PlanModels = { ...modelsWithOwnership(OWNED), contracts: parsePlanModels(CONTRACT_PLAN).contracts };
      const contractTask = task({
        id: "T1", spec_contributions: ["AS-001"],
        file_list: ["src/probe-contract.ts", "tests/probe.acceptance.test.ts", "src/probe.ts"],
      });
      const builder = task({
        id: "T2", wave: 2, depends_on: ["T1"], spec_anchors: ["AS-001"],
        file_list: ["src/probe.ts", "src/panel.ts", "src/review.ts", "tests/probe.matrix.test.ts"],
      });
      expect(validateModelBindings(models, [contractTask, builder], NO_FILES)).toEqual({ ok: true });
      // The same Wave-1 change by a Task that is not the contract Task owes, so the late matrix test is refused.
      const unbound = { ...models, contracts: [] };
      expectError(validateModelBindings(unbound, [{ ...contractTask, spec_contributions: [] }, { ...builder, spec_anchors: [] }], NO_FILES),
        "change the family in Wave 1, but the matrix test 'tests/probe.matrix.test.ts' first lands in Wave 2 (T2)");
    });
  });

  describe("contracts", () => {
    const CONTRACT_PLAN = [
      "## Contracts",
      "",
      "### CT-1: Payload ingestion",
      "",
      "**Types file:** `src/payload-contract.ts`",
      "**Acceptance tests:**",
      "- `tests/payload.acceptance.test.ts` — AS-003, AS-004",
      "**Statement:** One valid call wins; a refused call never supplies bytes.",
      "",
    ].join("\n");
    const models = parsePlanModels(CONTRACT_PLAN);
    const contractTask = task({
      id: "T1",
      file_list: ["src/payload-contract.ts", "tests/payload.acceptance.test.ts", "src/payload.ts"],
      spec_contributions: ["AS-003", "AS-004"],
    });
    const claimant = (id: string, anchor: string, overrides: Record<string, unknown> = {}) =>
      task({ id, wave: 2, depends_on: ["T1"], spec_anchors: [anchor], file_list: [`src/${id}.ts`], ...overrides });

    it("accepts one contract Task writing every frozen path, with every covered Requirement claimed after it", () => {
      const tasks = [contractTask, claimant("T2", "AS-003"), claimant("T3", "AS-004")];
      expect(validateModelBindings(models, tasks, NO_FILES)).toEqual({ ok: true });
    });

    it("renders every problem of a malformed contract, naming it", () => {
      const result = validateModelBindings({
        ...NO_MODELS,
        contracts: [{ id: "CT-2", title: "Slice", declaration: { kind: "malformed", problems: [{ kind: "missing-types" }, { kind: "missing-statement" }] } }],
      }, [], NO_FILES);
      expect(errorsOf(result)).toEqual([
        expect.stringContaining(`CT-2 ("Slice"): no '**Types file:**' declared`),
        expect.stringContaining(`CT-2 ("Slice"): no '**Statement:**'`),
      ]);
    });

    it.each<[ContractProblem, string]>([
      [{ kind: "missing-types" }, "no '**Types file:**' declared"],
      [{ kind: "none-without-reason" }, "'**Types file:** none' needs a '**No types reason:**'"],
      [{ kind: "reason-with-types-file" }, "declares both a types file and a '**No types reason:**'"],
      [{ kind: "missing-acceptance" }, "no '**Acceptance tests:**' listed"],
      [{ kind: "malformed-acceptance", line: "t.ts" }, "acceptance line 't.ts' is not '- path — FR-n, AS-n'"],
      [{ kind: "invalid-anchor", path: "t.ts", anchor: "OOS-001" }, "'t.ts' names 'OOS-001', which a test cannot decide"],
      [{ kind: "duplicate-acceptance", path: "t.ts" }, "'t.ts' is listed twice under '**Acceptance tests:**'"],
      [{ kind: "duplicate-anchor", path: "t.ts", anchor: "AS-1" }, "'t.ts' names 'AS-1' twice — list each Requirement once per file"],
      [{ kind: "supported-domain-not-acceptance", path: "d.ts" }, "'**Supported domain:** d.ts' is not one of the acceptance files"],
      [{ kind: "missing-statement" }, "no '**Statement:**'"],
    ])("renders the %o problem as its own remediation", (problem, message) => {
      const result = validateModelBindings({
        ...NO_MODELS,
        contracts: [{ id: "CT-1", title: "X", declaration: { kind: "malformed", problems: [problem] } }],
      }, [], NO_FILES);
      expect(errorsOf(result)).toEqual([expect.stringContaining(`CT-1 ("X"): ${message}`)]);
    });

    it("refuses a frozen path no Task writes, or two Tasks write", () => {
      const missing = validateModelBindings(models, [task({ id: "T1", file_list: ["src/payload-contract.ts"] }), claimant("T2", "AS-003"), claimant("T3", "AS-004")], NO_FILES);
      expectError(missing, "'tests/payload.acceptance.test.ts' is in no task's file_list");
      const shared = validateModelBindings(models, [contractTask, claimant("T2", "AS-003", { file_list: ["tests/payload.acceptance.test.ts"] }), claimant("T3", "AS-004")], NO_FILES);
      expectError(shared, "'tests/payload.acceptance.test.ts' is in the file_list of T1 and T2");
    });

    it("refuses frozen paths split across Tasks", () => {
      const result = validateModelBindings(models, [
        task({ id: "T1", file_list: ["src/payload-contract.ts"] }),
        task({ id: "T4", file_list: ["tests/payload.acceptance.test.ts"] }),
        claimant("T2", "AS-003", { depends_on: ["T1", "T4"] }),
        claimant("T3", "AS-004", { depends_on: ["T1", "T4"] }),
      ], NO_FILES);
      expectError(result, "frozen paths are written by T1 and T4");
    });

    it("refuses a contract Task that claims a covered Requirement — its tests are red by design", () => {
      const result = validateModelBindings(models, [{ ...contractTask, spec_anchors: ["AS-003"] }, claimant("T3", "AS-004")], NO_FILES);
      expectError(result, "T1 is CT-1's contract task but claims AS-003");
    });

    it("refuses a covered Requirement no Task claims, and a claimant that does not wait for the contract", () => {
      const result = validateModelBindings(models, [contractTask, claimant("T3", "AS-004", { depends_on: [] })], NO_FILES);
      expectError(result, "AS-003 is decided by CT-1's acceptance tests but no task claims it in spec_anchors");
      expectError(result, "T3 claims AS-004, which CT-1 covers, but does not depend on its contract task T1");
    });

    it("accepts a claimant that reaches the contract Task transitively", () => {
      const tasks = [contractTask, claimant("T2", "AS-003"), claimant("T3", "AS-004", { wave: 3, depends_on: ["T2"] })];
      expect(validateModelBindings(models, tasks, NO_FILES).ok).toBe(true);
    });

    it("refuses one path frozen by two contracts", () => {
      const twice = parsePlanModels(`${CONTRACT_PLAN}\n### CT-2: Again\n\n**Types file:** \`src/payload-contract.ts\`\n**Acceptance tests:**\n- \`tests/again.acceptance.test.ts\` — AS-005\n**Statement:** s\n`);
      const tasks = [
        { ...contractTask, file_list: [...(contractTask.file_list as string[]), "tests/again.acceptance.test.ts"] },
        claimant("T2", "AS-003"), claimant("T3", "AS-004"), claimant("T5", "AS-005"),
      ];
      expectError(validateModelBindings(twice, tasks, NO_FILES), "'src/payload-contract.ts' is frozen by CT-1 and CT-2");
    });

    it("admits the covered-by-acceptance-contract new-test waiver only on a claimant of a contract it depends on", () => {
      const waived = { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "covered-by-acceptance-contract" } };
      const legit = [contractTask, claimant("T2", "AS-003", { verification_policy: waived }), claimant("T3", "AS-004")];
      expect(validateModelBindings(models, legit, NO_FILES).ok).toBe(true);
      const stray = [...legit, task({ id: "T5", wave: 2, depends_on: ["T1"], verification_policy: waived, file_list: ["src/t5.ts"] })];
      expectError(validateModelBindings(models, stray, NO_FILES),
        "T5 waives new tests as covered-by-acceptance-contract but claims no Requirement a contract it depends on covers");
      // The waiver without any contract in the plan is refused too.
      expectError(validateModelBindings(NO_MODELS, [task({ verification_policy: waived })], NO_FILES), "covered-by-acceptance-contract");
    });

    it("reads no waiver from a malformed policy, which task-graph validation's policy parser refuses instead", () => {
      const malformed = { regression: { kind: "sometimes" }, new_tests: { kind: "waived", reason: "covered-by-acceptance-contract" } };
      const tasks = [contractTask, claimant("T2", "AS-003"), claimant("T3", "AS-004"),
        task({ id: "T5", wave: 2, depends_on: ["T1"], verification_policy: malformed, file_list: ["src/t5.ts"] })];
      // Binding sees no waiver here, so it does not report T5 ...
      expect(validateModelBindings(models, tasks, NO_FILES).ok).toBe(true);
      // ... and the gap is closed by the parser validate-task-graph runs on every Task.
      expect(parseTaskVerificationPolicy({ verification_policy: malformed }, "Task T5", "authored")).toMatchObject({
        ok: false,
        errors: [expect.stringContaining("Task T5.verification_policy.regression")],
      });
    });
  });

  it("accumulates errors across all model kinds", () => {
    const models: PlanModels = {
      lifecycles: [{ id: "LC-1", title: "A", machineFile: null }],
      pipeline: { dagFile: null, declaredNodes: [] },
      invariants: [invariant({ title: "B", tier: CHECKABLE })],
      contracts: [{ id: "CT-1", title: "C", declaration: { kind: "malformed", problems: [{ kind: "missing-statement" }] } }],
      strays: [{ kind: "near-miss-heading", heading: "## Lifecycles:" }],
    };
    expect(errorsOf(validateModelBindings(models, [], NO_FILES))).toHaveLength(5);
  });
});

describe("checkPlanModelBindings (fail-closed entry point)", () => {
  const PLAN_WITH_LC = "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n";

  it("errors on a non-string plan file", () => {
    expectError(checkPlanModelBindings(42, [], NO_FILES), "plan_file must be a non-empty string");
    expectError(checkPlanModelBindings(undefined, [], NO_FILES), "plan_file must be a non-empty string");
    expectError(checkPlanModelBindings("  ", [], NO_FILES), "plan_file must be a non-empty string");
  });

  it("errors with the concrete read cause when the plan file is unavailable", () => {
    const result = checkPlanModelBindings("/nonexistent/plan.md", [], NO_FILES);
    expectError(result, "cannot read plan_file");
    expectError(result, "ENOENT: /nonexistent/plan.md");
  });

  it("passes when the plan is readable and declares no models (genuine opt-out)", () => {
    const deps = depsWith({ "plan.md": "# Plan\n\n## Summary\n\nNo models.\n" });
    expect(checkPlanModelBindings("plan.md", [], deps).ok).toBe(true);
  });

  it("validates bindings when the plan declares models", () => {
    const deps = depsWith({ "plan.md": PLAN_WITH_LC });
    expectError(checkPlanModelBindings("plan.md", [task({ file_list: [] })], deps), "LC-1");
    expect(checkPlanModelBindings("plan.md", [task({ file_list: ["src/order-machine.ts"] })], deps).ok).toBe(true);
  });

  it("errors when the plan declares near-miss model markers", () => {
    const deps = depsWith({ "plan.md": "# Plan\n\n## Lifecycles:\n\n### LC-1: Order\n\n**Machine file:** m.ts\n" });
    expectError(checkPlanModelBindings("plan.md", [], deps), "Model declaration problem");
  });

  it("reads the plan once, through readPlan, and digests its raw bytes beside the models parsed from them", () => {
    // Not UTF-8: decoding replaces the 0xff byte, so a digest of the decoded text differs from the bytes'.
    const bytes = Uint8Array.from([...Buffer.from(PLAN_WITH_LC), 0xff, 0x0a]);
    const text = Buffer.from(bytes).toString("utf-8");
    expect(sha256Hex(text)).not.toBe(artifactDigestOfBytes(bytes));
    const reads: string[] = [];

    // NO_FILES refuses every readFile, so the plan can only have come through readPlan.
    const check = checkPlanModelBindings("plan.md", [task({ file_list: ["src/order-machine.ts"] })], servingPlanBytes(bytes, reads));

    expect(reads).toEqual(["plan.md"]);
    expect(check).toMatchObject({
      kind: "validated",
      plan: { path: "plan.md", sha256: artifactDigestOfBytes(bytes), models: parsePlanModels(text) },
    });
  });

  it("carries the export bindings parsed from the bytes it checked, when they fail too", () => {
    const text = [
      "# Plan", "",
      "## File Structure", "",
      "**Export bindings:**",
      "- `src/payload-impl.ts` — CT-9: handlePayload: PayloadFn", "",
    ].join("\n");
    expect(parsePlanExportBindings(text).bindings).toHaveLength(1);
    const reads: string[] = [];

    const check = checkPlanModelBindings("plan.md", [], servingPlanBytes(Buffer.from(text), reads));

    expect(reads).toEqual(["plan.md"]);
    expect(check).toMatchObject({ kind: "invalid-bindings", plan: { exportBindings: parsePlanExportBindings(text) } });
  });
});

describe("checkPlanDeclarations: what the end of the architecture phase refuses (ADR-0202)", () => {
  /** One plan-only defect of every kind of model, beside well-formed ones no Task binds yet. */
  const BROKEN_PLAN = [
    "# Plan", "",
    "## Lifecycles", "", "### LC-1: Order", "", "### LC-2: Refund", "", "**Machine file:** `src/refund-machine.ts`", "",
    "## Pipeline", "", "**AuthoredDag:** `gone.dag.authored.json`", "",
    "## Invariants", "",
    "### INV-1: No tier", "", "**Owner module:** none", "**Unowned reason:** a prohibition", "",
    "### INV-2: No owner", "", "**Tier:** advisory", "",
    "### INV-3: One path, two roles", "", "**Tier:** advisory", "**Owner module:** `src/a.ts`", "**Sibling entry points:**", "- `src/a.ts`",
    "**Matrix test:** `tests/a.test.ts`", "",
    "## Contracts", "",
    "### CT-1: Payload", "", "**Types file:** none", "**No types reason:** a slice", "**Acceptance tests:**",
    "- `tests/p.acceptance.test.ts` — AS-001", "**Statement:** s", "",
    "### CT-2: Same file again", "", "**Types file:** none", "**No types reason:** a slice", "**Acceptance tests:**",
    "- `tests/p.acceptance.test.ts` — AS-002", "**Statement:** s", "",
    "### CT-3: No statement", "", "**Types file:** none", "**No types reason:** a slice", "**Acceptance tests:**",
    "- `tests/q.acceptance.test.ts` — AS-003", "",
    "### CT-4: Well formed", "", "**Types file:** `src/types.ts`", "**Acceptance tests:**",
    "- `tests/r.acceptance.test.ts` — AS-004", "**Statement:** s", "",
    "## File Structure", "", "**Export bindings:**", "- `src/impl.ts` — CT-9: handle: HandleFn",
    "- `src/types.ts` — CT-4: handle: HandleFn", "- `../outside.ts` — CT-4: handle: HandleFn", "- `src/untyped.ts` — CT-1: handle: HandleFn", "",
    "## Lifecycles:", "",
  ].join("\n");
  const deps = depsWith({ "plan.md": BROKEN_PLAN });
  const defects = checkPlanDeclarations("plan.md", deps);

  it.each([
    ["a stray heading", "near-miss section heading '## Lifecycles:'"],
    ["a lifecycle without a machine", "LC-1 (\"Order\"): no '**Machine file:**' declared"],
    ["an absent AuthoredDag", "cannot read AuthoredDag file 'gone.dag.authored.json'"],
    ["an invariant without a tier", "INV-1 (\"No tier\"): missing '**Tier:**'"],
    ["an invariant without an owner", "INV-2 (\"No owner\"): no '**Owner module:**' declared"],
    ["a path with two roles", "INV-3 (\"One path, two roles\")"],
    ["a path two contracts freeze", "is frozen by CT-1 and CT-2"],
    ["a malformed contract", "CT-3 (\"No statement\")"],
    ["an export binding of an undeclared contract", "Export bindings: 'src/impl.ts' is bound to CT-9, which the plan does not declare"],
    ["an export binding of a frozen path", "Export bindings: 'src/types.ts' is a frozen path of CT-4"],
    ["an export binding outside the repository", "Export bindings: '../outside.ts' is not a repository-relative path"],
    ["an export binding of a contract without types", "Export bindings: 'src/untyped.ts' is bound to CT-1, which declares '**Types file:** none'"],
  ])("names %s", (_name, message) => {
    expect(defects.filter((defect) => defect.includes(message))).toHaveLength(1);
  });

  it("names nothing a Task roster could still settle", () => {
    expect(defects.join("\n")).not.toMatch(/file_list|LC-2|no task|depends_on/iu);
  });

  it.each([
    ["no Tasks", []],
    ["a Task that writes everything", [task({ file_list: ["src/refund-machine.ts", "src/a.ts", "tests/a.test.ts", "tests/p.acceptance.test.ts", "src/impl.ts"] })]],
  ])("is the first part of what population refuses with %s, each defect once: the two cannot disagree", (_name, tasks) => {
    const later = errorsOf(checkPlanModelBindings("plan.md", tasks, deps));
    expect(later.slice(0, defects.length)).toEqual(defects);
    expect(new Set(later).size).toBe(later.length);
  });

  it("accepts a plan whose only gaps are Tasks", () => {
    const plan = "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n";
    const readable = depsWith({ "plan.md": plan });
    expect(checkPlanDeclarations("plan.md", readable)).toEqual([]);
    expectError(checkPlanModelBindings("plan.md", [], readable), "not in any task's file_list");
  });

  it("refuses a plan it cannot read", () => {
    expect(checkPlanDeclarations("gone.md", NO_FILES)).toEqual([
      "cannot read plan_file 'gone.md': ENOENT: gone.md — executable-model bindings cannot be verified " +
        "(fix the path; a relative one is read under /the/base)",
    ]);
  });
});

describe("the filesystem adapter of the binding check", () => {
  let root: string;
  beforeEach(() => {
    root = canonicalTempDir("loom-binding-deps-");
    writeFileSync(join(root, "plan.md"), "# Plán\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each<readonly [string, () => string, (name: string) => string]>([
    ["against its base", () => root, (name) => name],
    ["as named when it is absolute", () => "/nowhere", (name) => join(root, name)],
  ])("reads a declared path %s: its text, its bytes, its presence, and why it could not", (_name, baseDir, at) => {
    const deps = modelBindingDepsAt(baseDir());
    expect(deps.baseDir).toBe(baseDir());
    expect(deps.readFile(at("plan.md"))).toEqual({ ok: true, content: "# Plán\n" });
    const plan = deps.readPlan(at("plan.md"));
    expect(plan.ok && Buffer.from(plan.bytes).toString("utf-8")).toBe("# Plán\n");
    expect(deps.pathPresence(at("plan.md"))).toEqual({ kind: "present" });
    const refused = { ok: false, error: expect.stringMatching(/^ENOENT: .*gone\.md/u) };
    expect(deps.readFile(at("gone.md"))).toEqual(refused);
    expect(deps.readPlan(at("gone.md"))).toEqual(refused);
    expect(deps.pathPresence(at("gone.md"))).toEqual({ kind: "absent" });
  });
});

describe("validate-task-graph handler integration (plan file on disk)", () => {
  let dirs: string[] = [];

  function tempDir(): string {
    const dir = canonicalTempDir("loom-plan-");
    dirs.push(dir);
    return dir;
  }

  const originalCwd = process.cwd();
  afterEach(() => {
    process.chdir(originalCwd);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
    vi.restoreAllMocks();
  });

  function graphJson(planFile: unknown, fileList: string[]): string {
    return JSON.stringify({
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: {},
      skipped_phases: [],
      plan_title: "t",
      spec_file: "spec.md",
      plan_file: planFile,
      tasks: [{ id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1, status: "pending", depends_on: [], spec_anchors: [], new_tests_required: true, plan_context: "", file_list: fileList }],
    });
  }

  it("passes when the plan's lifecycle binds to a task file", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const result = await handler(graphJson(planFile, ["src/order-machine.ts"]), ["-"]);
    expect(result.kind).toBe("passthrough");
  });

  it("errors when the plan declares a lifecycle no task implements", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const result = await handler(graphJson(planFile, ["src/other.ts"]), ["-"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("LC-1");
  });

  it("reads a relative plan_file in the directory it is run in: the JSON given names no project", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    process.chdir(dir);
    expect((await handler(graphJson("plan.md", ["src/order-machine.ts"]), ["-"])).kind).toBe("passthrough");
    expect(await handler(graphJson("plan.md", ["src/other.ts"]), ["-"])).toMatchObject({ kind: "error", message: expect.stringContaining("LC-1") });
  });

  it("FAILS CLOSED with the filesystem cause when plan_file does not exist", async () => {
    const result = await handler(graphJson("/nonexistent/plan.md", []), ["-"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("cannot read plan_file");
      expect(result.message).toMatch(/ENOENT|no such file/i);
    }
  });

  it("rejects a non-string plan_file at schema level (no silent skip)", async () => {
    const result = await handler(graphJson(42, []), ["-"]);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("'plan_file' must be a string");
  });

  it("passes untouched when the plan declares no models", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Summary\n\nNo models here.\n");
    const result = await handler(graphJson(planFile, []), ["-"]);
    expect(result.kind).toBe("passthrough");
  });

  it("--fix surfaces binding errors on stderr instead of dropping them", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const result = await handler(graphJson(planFile, []), ["--fix", "-"]);
    expect(result.kind).toBe("passthrough");
    const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderrText).toContain("Executable-model binding issues");
    expect(stderrText).toContain("LC-1");
    stdoutSpy.mockRestore();
  });
});

describe("populate-task-graph enforces model bindings (the state-write funnel)", () => {
  let dirs: string[] = [];

  function tempDir(): string {
    const dir = canonicalTempDir("loom-populate-");
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
    delete process.env.LOOM_STATE_PATH;
  });

  // The handler resolves LOOM_STATE_PATH lazily (taskGraphPath() at call
  // time), so pointing it at a per-test state file needs no module reload —
  // this runs identically under `bun test` and `vitest run`.
  function pointStateAt(statePath: string): typeof populate {
    process.env.LOOM_STATE_PATH = statePath;
    return populate;
  }

  /** A decompose payload over a canonical specification written beside the plan. */
  function decomposeJson(planFile: string, fileList: string[]): string {
    return JSON.stringify({
      spec_trace_version: 2,
      plan_title: "t",
      spec_file: canonicalSpecBeside(planFile),
      plan_file: planFile,
      late_contracts: [],
      tasks: [{
        id: "T1", description: "impl", agent: "code-implementer-agent", wave: 1,
        // Owns every canonical Requirement and owes no red-then-green, so population
        // reaches the model-binding check under test (loom#198, Cause 3).
        depends_on: [], spec_anchors: ["FR-001", "FR-002", "AS-001", "AS-002"], spec_contributions: [],
        verification_policy: {
          regression: { kind: "required" },
          new_tests: { kind: "waived", reason: "existing-tests-sufficient" },
        },
        plan_context: "", file_list: fileList, ...NO_OBLIGATIONS,
      }],
    });
  }

  /** The graph at its canonical place: outside a repository, only that says whose manifest applies. */
  function writeState(dir: string, planFile: string | null, phaseArtifacts: Readonly<Record<string, string>> = {}): string {
    const statePath = join(dir, ".claude", "state", "active_task_graph.json");
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      current_phase: "execute",
      verification_manifest: preI6DefaultVerificationManifest(),
      phase_artifacts: phaseArtifacts,
      skipped_phases: [],
      spec_file: null,
      plan_file: planFile,
      tasks: [],
      wave_gates: {},
    }));
    return statePath;
  }

  it("blocks population when the plan declares an unbound lifecycle", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const statePath = writeState(dir, planFile);
    const populateWithCapture = pointStateAt(statePath);
    const result = await populateWithCapture(decomposeJson(planFile, ["src/other.ts"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toContain("Executable-model binding: ");
      expect(result.message).toContain("LC-1");
    }
  });

  it("prefers the plan_file recorded in state over the decompose payload (no re-pointing)", async () => {
    const dir = tempDir();
    const realPlan = join(dir, "plan.md");
    writeFileSync(realPlan, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const decoyPlan = join(dir, "decoy.md");
    writeFileSync(decoyPlan, "# Plan\n\nNo models.\n");
    const statePath = writeState(dir, realPlan);
    const populateWithCapture = pointStateAt(statePath);
    // decompose tries to point at a model-free plan; state's plan wins
    const result = await populateWithCapture(decomposeJson(decoyPlan, ["src/other.ts"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("LC-1");
  });

  it("populates when bindings hold — and actually writes the tasks", async () => {
    const dir = tempDir();
    const planFile = join(dir, "plan.md");
    writeFileSync(planFile, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const statePath = writeState(dir, planFile);
    const populateWithCapture = pointStateAt(statePath);
    const result = await populateWithCapture(decomposeJson(planFile, ["src/order-machine.ts", "src/order-machine.test.ts"]), []);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const written = JSON.parse(readFileSync(statePath, "utf-8"));
    // The authored Task, then its Wave's engine-added Distill Task (ADR-0068).
    expect(written.tasks).toHaveLength(2);
    expect(written.plan_file).toBe(planFile);
  });

  it("PERSISTS the validated plan path, not the decompose payload's (wave-gate stays armed)", async () => {
    const dir = tempDir();
    const realPlan = join(dir, "plan.md");
    writeFileSync(realPlan, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const decoyPlan = join(dir, "decoy.md");
    writeFileSync(decoyPlan, "# Plan\n\nNo models.\n");
    const statePath = writeState(dir, realPlan);
    const populateWithCapture = pointStateAt(statePath);
    // bindings PASS (task implements the machine) but payload points at the decoy
    const result = await populateWithCapture(decomposeJson(decoyPlan, ["src/order-machine.ts"]), []);
    expect(result.kind, result.kind === "error" ? result.message : "").toBe("passthrough");
    const written = JSON.parse(readFileSync(statePath, "utf-8"));
    expect(written.plan_file).toBe(realPlan); // NOT the decoy
  });

  it("falls back to the architecture phase artifact when state plan_file is null", async () => {
    const dir = tempDir();
    const realPlan = join(dir, "plan.md");
    writeFileSync(realPlan, "# Plan\n\n## Lifecycles\n\n### LC-1: Order\n\n**Machine file:** `src/order-machine.ts`\n");
    const decoyPlan = join(dir, "decoy.md");
    writeFileSync(decoyPlan, "# Plan\n\nNo models.\n");
    const statePath = writeState(dir, null, { architecture: realPlan });
    const populateWithCapture = pointStateAt(statePath);
    // payload re-points at the decoy AND omits the machine file — must be blocked
    const result = await populateWithCapture(decomposeJson(decoyPlan, ["src/other.ts"]), []);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.message).toContain("LC-1");
  });
});

describe("validateFull path-field type checks", () => {
  it("rejects non-string spec_file and plan_title", async () => {
    const { validateFull } = await import("../../src/handlers/helpers/validate-task-graph");
    const base = {
      current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
      plan_title: "t", plan_file: "p.md", spec_file: "s.md",
      tasks: [{ id: "T1", description: "x", agent: "code-implementer-agent", wave: 1, depends_on: [] }],
    };
    const specResult = validateFull({ ...base, spec_file: 42 });
    expect(specResult.ok).toBe(false);
    expect(errorsOf(specResult).some((e) => e.includes("'spec_file' must be a string"))).toBe(true);
    const titleResult = validateFull({ ...base, plan_title: {} });
    expect(titleResult.ok).toBe(false);
    expect(errorsOf(titleResult).some((e) => e.includes("'plan_title' must be a string"))).toBe(true);
  });
});
