/**
 * The raised time limits of a run's Wave checks (ADR-0200, loom#257): the parse
 * of a request and of the stored chain, the transition that adds a raise, and
 * the suite that is authorized under it.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  limitedCheck,
  parseCompletionTimeLimitRaise,
  parseTimeLimitRequest,
  type CompletionTimeLimitRaise,
  type TimeLimitRequest,
} from "../../src/core/completion-time-limits";
import { raiseTimeLimit } from "../../src/core/raise-time-limit";
import { authorizeGraphCompletionSuite } from "../../src/core/owner-verification/suite-authority";
import type { ManifestedTaskGraph } from "../../src/core/manifested-task-graph";
import type { TaskGraph } from "../../src/types";
import { digest } from "../fixtures/acceptance-fixtures";
import { acceptedWaveCompletionSuite } from "../fixtures/accepted-wave-completion-suite";
import { frozenDocument } from "../fixtures/manifest-documents";
import { present, refusal, value } from "../fixtures/parse-result";
import { activeWaveGateFixture, graphFixture, manifestedGraphFixture } from "../fixtures/task-lifecycle";

const LONGEST = 86_400_000;
const check = (id: string, timeoutMs: number) =>
  ({ id, scope: "wave", executable: "npm", args: ["test"], cwd: ".", timeoutMs, report: { kind: "not-required" } });
const MANIFEST = frozenDocument({ checks: [check("project:slow", 1_000), check("project:plain", 5_000)] });
const CHECKS = MANIFEST.projectChecks;

const request = (checkId: string, to: number, reason = "a passing suite takes longer"): TimeLimitRequest =>
  value(parseTimeLimitRequest({ checkId, to, reason }));

const execute = (overrides: Partial<TaskGraph> = {}): ManifestedTaskGraph => manifestedGraphFixture({
  ...graphFixture([]), verification_manifest: MANIFEST,
  active_wave_gate: activeWaveGateFixture({ runId: "run.gate", wave: 1, authorityDigest: digest("a") }), ...overrides,
});

/** The graph after `requested`, which must each raise a limit. */
function raised(graph: TaskGraph, ...requested: readonly TimeLimitRequest[]): TaskGraph {
  return requested.reduce((current, next) => {
    const outcome = value(raiseTimeLimit(current, next));
    if (outcome.kind !== "raised") throw new Error(`expected a raise to ${next.to}`);
    return outcome.graph;
  }, graph);
}

const limits = (graph: TaskGraph): Readonly<Record<string, number>> =>
  Object.fromEntries(CHECKS.map(({ checkId }) => [checkId, value(limitedCheck(CHECKS, graph.completion_time_limits ?? [], checkId)).timeoutMs]));

/** The stored raises read back, each against those before it. */
const reread = (stored: unknown): readonly CompletionTimeLimitRaise[] => {
  const raw: unknown = JSON.parse(JSON.stringify(stored));
  if (!Array.isArray(raw)) throw new Error("the raises are stored as an array");
  return raw.reduce<readonly CompletionTimeLimitRaise[]>(
    (earlier, entry) => [...earlier, value(parseCompletionTimeLimitRaise(entry, CHECKS, earlier))], []);
};

describe("what a raise may ask for", () => {
  it("is a check id, a limit the manifest could declare and a one-line reason", () => {
    expect(request("project:slow", LONGEST, "r".repeat(500))).toEqual({ checkId: "project:slow", to: LONGEST, reason: "r".repeat(500) });
    expect(Object.isFrozen(request("project:slow", 1))).toBe(true);
  });

  it("carries a reason only the parser mints", () => {
    const { checkId, to } = request("project:slow", 2_000);
    // Compile-time only (typechecked by `tsc -p engine`): any other text is no reason.
    // @ts-expect-error -- a plain string is not a TimeLimitReason
    const unparsed: TimeLimitRequest = { checkId, to, reason: "why" };
    expect(value(parseTimeLimitRequest(unparsed))).toEqual(unparsed);
  });

  const NOT_A_LIMIT ="the new time limit must be an integer from 1 through 86400000";
  const NOT_A_REASON = "the reason must be one trimmed line of at most 500 characters";
  it.each<[string, object, string]>([
    ["a limit above the manifest's own maximum", { to: LONGEST + 1 }, NOT_A_LIMIT],
    ["no number", { to: null }, NOT_A_LIMIT],
    ["a blank reason", { reason: "" }, NOT_A_REASON],
    ["a padded reason", { reason: " why " }, NOT_A_REASON],
    ["a reason of two lines", { reason: "one\ntwo" }, NOT_A_REASON],
    ["a reason with a carriage return", { reason: "one\rtwo" }, NOT_A_REASON],
    ["a reason that is too long", { reason: "r".repeat(501) }, NOT_A_REASON],
  ])("refuses %s", (_label, overrides, message) => {
    expect(refusal(parseTimeLimitRequest({ checkId: "project:slow", to: 2_000, reason: "why", ...overrides }))).toBe(message);
  });

  it("refuses what is no check id, naming the check", () => {
    expect(refusal(parseTimeLimitRequest({ checkId: "slow check", to: 2_000, reason: "why" }))).toMatch(/^the check /u);
  });
});

describe("one stored raise", () => {
  const stored = { checkId: "project:slow", from: 1_000, to: 2_000, reason: "why" };

  it("loads as stored, frozen", () => {
    const raise = value(parseCompletionTimeLimitRaise(stored, CHECKS, []));
    expect(raise).toEqual(stored);
    expect(Object.isFrozen(raise)).toBe(true);
  });

  it.each<[string, unknown, string]>([
    ["no record", "raise", "must have exactly checkId, from, to, reason"],
    ["a further field", { ...stored, by: "operator" }, "must have exactly checkId, from, to, reason"],
    ["what no request could ask for", { ...stored, reason: "" }, "the reason must be one trimmed line of at most 500 characters"],
    ["a check the manifest does not have", { ...stored, checkId: "project:gone" },
      "the frozen Verification Manifest has no Wave check project:gone; it has project:plain, project:slow"],
    ["another start than the limit in force", { ...stored, from: 999 }, "from must be 1000, the time limit project:slow had before it"],
    ["the same limit again", { ...stored, to: 1_000 }, "project:slow has a time limit of 1000 ms, and a limit can only be raised"],
  ])("refuses %s", (_label, raw, message) => {
    expect(refusal(parseCompletionTimeLimitRaise(raw, CHECKS, []))).toBe(message);
  });

  it("starts from the last raise of its own check, not of another one", () => {
    const first = value(parseCompletionTimeLimitRaise(stored, CHECKS, []));
    const other = value(parseCompletionTimeLimitRaise({ ...stored, checkId: "project:plain", from: 5_000, to: 9_000 }, CHECKS, [first]));
    expect(value(parseCompletionTimeLimitRaise({ ...stored, from: 2_000, to: 3_000 }, CHECKS, [first, other]))).toMatchObject({ from: 2_000, to: 3_000 });
    expect(refusal(parseCompletionTimeLimitRaise(stored, CHECKS, [first, other]))).toBe("from must be 2000, the time limit project:slow had before it");
  });
});

describe("raising a limit", () => {
  it("adds the raise and changes nothing else, the manifest included", () => {
    const before = execute();
    const outcome = value(raiseTimeLimit(before, request("project:slow", 2_000, "why")));
    const raise = { checkId: "project:slow", from: 1_000, to: 2_000, reason: "why" };
    expect(outcome).toEqual({ kind: "raised", graph: { ...before, completion_time_limits: [raise] }, raise });
    expect(before.completion_time_limits).toBeUndefined();
  });

  it("answers that the limit is in force already, whatever the reason, even once the suite is accepted", () => {
    const graph = raised(execute(), request("project:slow", 2_000));
    const inForce = { kind: "already-in-force", check: { checkId: "project:slow", timeoutMs: 2_000 } };
    expect(value(raiseTimeLimit(graph, request("project:slow", 2_000, "again")))).toMatchObject(inForce);
    const accepted = { ...graph, active_wave_completion_suite: acceptedWaveCompletionSuite(present("the gate", graph.active_wave_gate), MANIFEST) };
    expect(value(raiseTimeLimit(accepted, request("project:slow", 2_000)))).toMatchObject(inForce);
  });

  it("is possible before a gate has started", () => {
    const { active_wave_gate: _gate, ...unstarted } = execute();
    expect(limits(raised(unstarted, request("project:slow", 2_000)))).toEqual({ "project:slow": 2_000, "project:plain": 5_000 });
  });

  it.each<[string, () => TaskGraph, number, string]>([
    ["outside execute", () => ({ ...execute(), current_phase: "decompose" }), 2_000,
      "a time limit is raised during execute, and the TaskGraph is in decompose"],
    ["a lower limit", () => execute(), 999, "project:slow has a time limit of 1000 ms, and a limit can only be raised"],
    ["a limit below the one it was raised to", () => raised(execute(), request("project:slow", 3_000)), 2_000,
      "project:slow has a time limit of 3000 ms, and a limit can only be raised"],
    ["while the active Wave's suite is accepted", () => {
      const graph = execute();
      return { ...graph, active_wave_completion_suite: acceptedWaveCompletionSuite(present("the gate", graph.active_wave_gate), MANIFEST) };
    }, 2_000, "the active Wave's completion suite is accepted under the present limits; raise a limit once a later run of the suite is stopped at it"],
  ])("refuses %s", (_label, graph, to, message) => {
    expect(refusal(raiseTimeLimit(graph(), request("project:slow", to)))).toBe(message);
  });

  it("refuses a check the manifest does not have, and a graph without a manifest", () => {
    expect(refusal(raiseTimeLimit(execute(), request("project:gone", 2_000)))).toContain("has no Wave check project:gone");
    const { verification_manifest: _manifest, ...unmanifested } = execute();
    expect(refusal(raiseTimeLimit(unmanifested, request("project:slow", 2_000)))).toContain("verification_manifest");
  });

  it("authorizes the suite of the same manifest under the new limit, so its digest changes", () => {
    const suiteOf = (graph: TaskGraph) => value(authorizeGraphCompletionSuite(manifestedGraphFixture(graph), digest("b")));
    const limitsOf = (graph: TaskGraph) => suiteOf(graph).checks.flatMap((entry) => entry.kind === "project-command" ? [entry.timeoutMs] : []);
    const after = raised(execute(), request("project:slow", 2_000), request("project:slow", 3_000));
    expect(limitsOf(execute())).toEqual([5_000, 1_000]);
    expect(limitsOf(after)).toEqual([5_000, 3_000]);
    expect(suiteOf(after).suiteDigest).not.toBe(suiteOf(execute()).suiteDigest);
    expect(suiteOf(after).manifestDigest).toBe(suiteOf(execute()).manifestDigest);
  });

  it("stores, for any requests, a chain that loads and in which a check's limit only grows", () => {
    const asked = fc.array(fc.record({ checkId: fc.constantFrom("project:slow", "project:plain"), to: fc.integer({ min: 1, max: 20_000 }) }), { maxLength: 12 });
    fc.assert(fc.property(asked, (requests) => {
      const final = requests.reduce<TaskGraph>((graph, { checkId, to }) => {
        const before = limits(graph);
        const outcome = raiseTimeLimit(graph, request(checkId, to));
        const next = outcome.ok && outcome.value.kind === "raised" ? outcome.value.graph : graph;
        expect(outcome.ok).toBe(to >= present("the limit", before[checkId]));
        expect(limits(next)).toEqual({ ...before, [checkId]: Math.max(present("the limit", before[checkId]), to) });
        return next;
      }, execute());
      const stored = final.completion_time_limits ?? [];
      expect(reread(stored)).toEqual(stored);
    }));
  });
});
