/**
 * The `start` payload and what a run derives from it. The parser stands
 * between an operator's JSON and every later decision of the run — scope and
 * lens selection are fixed here — so its properties are about REFUSAL:
 *
 *   INV-ST1  a payload that answers every known signal parses to exactly those
 *            answers, and any signal it leaves out is named, never read as
 *            absent (ADR-0203);
 *   INV-ST2  an unknown key at any level, or a mistyped field, is a named
 *            violation — never coerced, never dropped;
 *   INV-ST3  every violation is reported at once.
 */

import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { failure } from "../../src/core/orchestration-contract/identity";
import { parseSecurityAuditStart, parseStartInput, startMetadata } from "../../src/core/security-audit-start";
import { parseCoverageSeeds } from "../../src/core/security-coverage";
import { parseSecurityRunMetadata, type CommitId } from "../../src/core/security-audit-contract";
import { STACK_SIGNAL_NAMES, STACK_SIGNAL_SHAPES, type StackSignals } from "../../src/core/security-lens-select";
import { aSeed, aSignals, BOOLEAN_SIGNALS, ok } from "./fixtures";


describe("parseSecurityAuditStart", () => {
  it("defaults an absent scope to a tree", () => {
    expect(ok(parseSecurityAuditStart({ units: [], signals: aSignals() }))).toEqual({
      units: [],
      scope: { kind: "tree", baseRef: null, headRef: null },
      signals: aSignals(),
    });
  });

  /** What a payload is told of a signal nobody answered. */
  const unanswered = (name: keyof StackSignals) => ({
    path: `signals.${name}`,
    message: STACK_SIGNAL_SHAPES[name] === "boolean"
      ? "required — write true or false"
      : "required — write the names the repository has, or [] when it has none",
  });

  it("INV-ST1: parses a full set of answers to exactly those answers, and names each one left out", () => {
    fc.assert(fc.property(
      fc.subarray([...BOOLEAN_SIGNALS]),
      fc.array(fc.constantFrom("ts", "rs", "tsx"), { maxLength: 3 }),
      fc.subarray([...STACK_SIGNAL_NAMES], { minLength: 1 }),
      (enabled, languages, omitted) => {
        const signals = aSignals({ ...Object.fromEntries(enabled.map((name) => [name, true])), languages });
        expect(ok(parseSecurityAuditStart({ units: [], signals })).signals).toEqual(signals);
        const partial = Object.fromEntries(Object.entries(signals).filter(([name]) => !omitted.some((left) => left === name)));
        const refused = parseSecurityAuditStart({ units: [], signals: partial });
        expect(refused.ok ? [] : refused.error.violations).toEqual(omitted.map(unanswered));
      },
    ));
  });

  it("names every signal when the payload carries no signals at all", () => {
    const refused = parseSecurityAuditStart({ units: [] });
    expect(refused.ok ? [] : refused.error.violations).toEqual(STACK_SIGNAL_NAMES.map(unanswered));
  });

  it("INV-ST2/3: names every unknown or mistyped field at once", () => {
    const refused = parseSecurityAuditStart({
      units: "all",
      extra: 1,
      scope: { kind: "branch", baseRef: 1, extra: true },
      signals: { ...aSignals(), servesHttp: "yes", manifests: [1], servesHTTP: true },
    });
    expect(refused).toEqual({
      ok: false,
      error: {
        kind: "invalid-security-audit-start",
        violations: [
          { path: "units", message: "start input requires a `units` array" },
          { path: "scope.kind", message: "expected tree or diff" },
          { path: "scope.baseRef", message: "expected a string or null" },
          { path: "scope.extra", message: "unknown field" },
          { path: "signals.manifests[0]", message: "expected a string" },
          { path: "signals.servesHttp", message: "expected a boolean" },
          { path: "signals.servesHTTP", message: "unknown field" },
          { path: "extra", message: "unknown field" },
        ],
      },
    });
  });

  it.each([[null], [[]], ["units"], [7]] as const)("refuses a payload that is not an object (%j)", (raw: unknown) => {
    expect(parseSecurityAuditStart(raw)).toEqual({
      ok: false,
      error: { kind: "invalid-security-audit-start", violations: [{ path: "$", message: "start input must be an object" }] },
    });
  });

  it("pairs a scope's refs with its kind: a diff names both commits, a tree names neither", () => {
    const commit = "a".repeat(40);
    const violations = (scope: unknown) => {
      const parsed = parseSecurityAuditStart({ units: [], signals: aSignals(), scope });
      return parsed.ok ? [] : parsed.error.violations;
    };
    expect(ok(parseSecurityAuditStart({ units: [], signals: aSignals(), scope: { kind: "diff", baseRef: commit, headRef: commit } })).scope)
      .toEqual({ kind: "diff", baseRef: commit, headRef: commit });
    expect(violations({ kind: "diff" })).toEqual([
      { path: "scope.baseRef", message: "a diff scope names both refs" },
      { path: "scope.headRef", message: "a diff scope names both refs" },
    ]);
    expect(violations({ kind: "diff", baseRef: commit, headRef: null })).toEqual([{ path: "scope.headRef", message: "a diff scope names both refs" }]);
    expect(violations({ kind: "diff", baseRef: "main", headRef: commit })).toEqual([{ path: "scope.baseRef", message: "expected a 40- or 64-hex commit id" }]);
    expect(violations({ kind: "tree", baseRef: commit, headRef: commit })).toEqual([
      { path: "scope.baseRef", message: "a tree scope names no refs" },
      { path: "scope.headRef", message: "a tree scope names no refs" },
    ]);
    // A mistyped ref is named once, by its type, not again as missing.
    expect(violations({ kind: "diff", baseRef: 7, headRef: commit })).toEqual([{ path: "scope.baseRef", message: "expected a string or null" }]);
  });

  it("hands a diff's refs on as branded commit ids, and names every ref that is not one", () => {
    const scope = ok(parseSecurityAuditStart({ units: [], signals: aSignals(), scope: { kind: "diff", baseRef: "a".repeat(64), headRef: "b".repeat(40) } })).scope;
    if (scope.kind !== "diff") throw new Error("expected a diff scope");
    expectTypeOf(scope.baseRef).toEqualTypeOf<CommitId>();
    expectTypeOf(scope.headRef).toEqualTypeOf<CommitId>();
    // @ts-expect-error — a plain string is no commit id: only the parse brands one.
    const forged: CommitId = "main";
    void forged;
    const refused = parseSecurityAuditStart({ units: [], signals: aSignals(), scope: { kind: "diff", baseRef: "A".repeat(40), headRef: "b".repeat(41) } });
    expect(refused.ok ? [] : refused.error.violations).toEqual([
      { path: "scope.baseRef", message: "expected a 40- or 64-hex commit id" },
      { path: "scope.headRef", message: "expected a 40- or 64-hex commit id" },
    ]);
  });

  it("parses every signal the selector's table names, each by its own shape", () => {
    for (const name of STACK_SIGNAL_NAMES) {
      const mistyped = STACK_SIGNAL_SHAPES[name] === "boolean" ? "yes" : true;
      const refused = parseSecurityAuditStart({ units: [], signals: { ...aSignals(), [name]: mistyped } });
      expect(refused.ok ? [] : refused.error.violations, name).toEqual([{
        path: `signals.${name}`,
        message: STACK_SIGNAL_SHAPES[name] === "boolean" ? "expected a boolean" : "expected an array of strings",
      }]);
    }
  });

  it("refuses a null scope or null signals rather than reading them as absent", () => {
    const paths = (raw: unknown) => {
      const refused = parseSecurityAuditStart(raw);
      return refused.ok ? [] : refused.error.violations.map((entry) => entry.path);
    };
    expect(paths({ units: [], signals: aSignals(), scope: null })).toEqual(["scope"]);
    expect(paths({ units: [], signals: null })).toEqual(["signals"]);
  });
});

describe("parseStartInput", () => {
  const paths = (raw: unknown) => {
    const refused = parseStartInput(raw);
    return refused.ok ? [] : refused.error.violations.map((entry) => entry.path);
  };
  const { servesHttp: _unanswered, ...answered } = aSignals();
  const misspelled = { ...aSeed(), lifeCycle: "retention" };

  it("hands back the payload and the ledger its units seed", () => {
    const payload = { units: [aSeed()], signals: aSignals() };
    expect(ok(parseStartInput(payload))).toEqual({ payload: ok(parseSecurityAuditStart(payload)), ledger: ok(parseCoverageSeeds([aSeed()])) });
  });

  it("lists the defects of the payload and of its units in one refusal", () => {
    expect(paths({ units: [misspelled], signals: answered })).toEqual(["signals.servesHttp", "units[0].lifeCycle"]);
    expect(paths({ units: [misspelled], signals: aSignals() })).toEqual(["units[0].lifeCycle"]);
    expect(paths({ units: [aSeed()], signals: answered })).toEqual(["signals.servesHttp"]);
  });

  it("names a missing units array once, and a payload that is no object as that", () => {
    expect(paths({ signals: aSignals() })).toEqual(["units"]);
    expect(paths({ units: "all", signals: aSignals() })).toEqual(["units"]);
    expect(paths(null)).toEqual(["$"]);
  });
});

describe("startMetadata", () => {
  const facts = {
    directoryName: "audit-dir",
    repo: "/repo",
    runId: null,
    profile: "standard" as const,
    budget: null,
    sourceRef: { commit: "a".repeat(40), worktreeDirty: false },
  };
  const ledger = ok(parseCoverageSeeds([aSeed()]));

  it("derives a run the metadata schema accepts, with the default id, the seeds' paths and the payload's scope", () => {
    const payload = ok(parseSecurityAuditStart({ units: [], signals: aSignals(), scope: { kind: "diff", baseRef: "b".repeat(40), headRef: "c".repeat(64) } }));
    const { metadata } = ok(startMetadata(facts, payload, ledger));
    expect(parseSecurityRunMetadata(metadata).ok).toBe(true);
    expect(metadata.runId).toBe(`audit-dir-${"a".repeat(12)}`);
    expect(metadata.scope).toEqual({ paths: ["src/api/login.ts"], kind: "diff", baseRef: "b".repeat(40), headRef: "c".repeat(64) });
    expect(metadata.runStatus).toBe("in_progress");
    expect(metadata.published).toBe(false);
  });

  it("keeps the caller's run id and caps lenses at the profile", () => {
    const payload = ok(parseSecurityAuditStart({ units: [], signals: aSignals({ servesHttp: true, drivesModelsOrTools: true, isolatesTenants: true, hasReleasePipelines: true }) }));
    const { metadata, selection } = ok(startMetadata({ ...facts, runId: "chosen", profile: "quick" }, payload, ledger));
    expect(metadata.runId).toBe("chosen");
    expect(selection.included).toHaveLength(2);
    expect(metadata.selectedCompanions).toEqual(selection.included.map((entry) => entry.lens));
  });

  it("starts every seed in progress, also one of settled units, and refuses one whose gap names no cause (ADR-0131, ADR-0218)", () => {
    const payload = ok(parseSecurityAuditStart({ units: [], signals: aSignals() }));
    const gaps = (unresolved: readonly string[]) => ok(parseCoverageSeeds([aSeed({ status: "deferred", unresolved: [...unresolved] })]));
    const caused = gaps(["validation_budget_exhausted", "the fixture service is down"]);
    // No critic has judged a run that only starts: neither seed may start out settled.
    const outside = ok(parseCoverageSeeds([aSeed({ status: "out_of_scope", unresolved: ["vendored code"] })]));
    for (const seeded of [caused, outside]) {
      expect(ok(startMetadata(facts, payload, seeded)).metadata).toMatchObject({ runStatus: "in_progress", incompleteReason: null });
    }
    const uncaused = gaps(["the fixture service is down"]);
    expect(startMetadata(facts, payload, uncaused)).toEqual(failure({ kind: "unattributed-deferrals", coverageIds: [uncaused[0]!.coverage_id] }));
  });
});
