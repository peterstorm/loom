/**
 * Runtime-seam deferral (ADR-0140): at a RED freeze, a seam gap defers to a
 * pending Task of a later Wave that writes a support module of the acceptance
 * file; the first Wave Gate that judges the contract GREEN checks every seam
 * strictly. One per-contract judgement serves the freeze, the GREEN check and
 * the Wave Gate start preflight.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  acceptanceContractsFromPlan,
  acceptanceExpectation,
  decideRuntimeSeams,
  gateRuntimeSeamCheck,
  gateRuntimeSeamJudgements,
  observeAcceptanceFacts,
  parseAcceptanceContracts,
  runtimeSeamGaps,
  runtimeSeamPreflight,
  stampAcceptanceFreezes,
  type AcceptanceContract,
  type AcceptanceExpectation,
  type FrozenPathObservation,
  type RuntimeSeamCheck,
  type SeamOwnerTaskView,
} from "../../src/core/acceptance-contract";
import { classifyTestcase,
  reportedFailure, type ReportTestcase } from "../../src/core/structured-test-report";
import type { PlanContract } from "../../src/types";
import { digest, seen } from "../fixtures/acceptance-fixtures";

const TYPES = "apps/assistant/src/ingress-contract.ts";
const ACCEPTANCE = "apps/assistant/test/ingress.acceptance.test.ts";
const WORLD = "apps/assistant/test/support/assistant-world.ts";
const SEAMS = [
  { symbol: "handleMessagesRequest", source: "messages route" },
  { symbol: "createBotConnector", source: null },
] as const;

const PLAN_CONTRACT: PlanContract = {
  id: "CT-8",
  title: "Teams ingress",
  declaration: {
    kind: "declared",
    types: { kind: "file", path: TYPES },
    acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001", "AS-002"] }],
    supportedDomain: null,
    entryPoint: null,
    runtimeSeams: [...SEAMS],
    statement: "A Teams message is answered once.",
  },
};

/** T4 writes CT-8 in Wave 2; T46 writes the world in Wave 7; T50 completes both anchors in Wave 8. */
const TASKS: readonly SeamOwnerTaskView[] = [
  { id: "T4", wave: 2, file_list: [TYPES, ACCEPTANCE], status: "implemented" },
  { id: "T46", wave: 7, file_list: [WORLD], status: "pending" },
  { id: "T50", wave: 8, file_list: ["apps/assistant/src/api/messages-route.ts"], status: "pending" },
];
const PLAN_TASKS = TASKS.map((task) => ({ ...task, spec_anchors: task.id === "T50" ? ["AS-001", "AS-002"] : [] }));

function contract(overrides: Partial<AcceptanceContract> = {}): AcceptanceContract {
  const built = acceptanceContractsFromPlan([PLAN_CONTRACT], PLAN_TASKS);
  if (!built.ok) throw new Error(built.error.join("; "));
  return { ...built.value[0]!, ...overrides };
}

const IMPORTS_WORLD = 'import { assistantWorld } from "./support/assistant-world";\nawait assistantWorld().send(message);';
const STUB = "export const assistantWorld = (): World => { throw new Error('unimplemented: assistantWorld'); };";
const NAMED = "export const assistantWorld = () => world(handleMessagesRequest, createBotConnector);";

const observations = (acceptance: string, world?: string): ReadonlyMap<string, FrozenPathObservation> => new Map([
  [TYPES, seen(digest("a"))],
  [ACCEPTANCE, seen(digest("b"), acceptance)],
  ...(world === undefined ? [] : [[WORLD, seen(digest("c"), world)] as const]),
]);

const deferrable = (wave: number, tasks: readonly SeamOwnerTaskView[] = TASKS): RuntimeSeamCheck => ({ kind: "deferrable", wave, tasks });

const DEFERRAL: NonNullable<AcceptanceContract["runtimeSeamDeferral"]> = {
  wave: 2,
  files: [{
    path: ACCEPTANCE,
    seams: ["handleMessagesRequest", "createBotConnector"],
    owners: [{ task: "T46", wave: 7, module: WORLD }],
  }],
};

describe("decideRuntimeSeams", () => {
  it("is satisfied when the file and its support modules name every seam", () => {
    expect(decideRuntimeSeams(contract(), observations(IMPORTS_WORLD, NAMED), deferrable(2))).toEqual({ kind: "satisfied" });
  });

  it("defers every gap of a file whose support module a pending Task of a later Wave writes", () => {
    expect(decideRuntimeSeams(contract(), observations(IMPORTS_WORLD, STUB), deferrable(2))).toEqual({ kind: "deferred", deferral: DEFERRAL });
  });

  it("refuses a gap with no owner: the file imports no support module", () => {
    const decision = decideRuntimeSeams(contract(), observations("await send(message);"), deferrable(2));
    expect(decision).toMatchObject({ kind: "refused", gaps: [{ seam: SEAMS[0] }, { seam: SEAMS[1] }] });
  });

  it("refuses when the support module's writer is in the same or an earlier Wave, or has settled", () => {
    for (const owner of [
      { id: "T46", wave: 2, file_list: [WORLD], status: "pending" },
      { id: "T46", wave: 1, file_list: [WORLD], status: "completed" },
      { id: "T46", wave: 7, file_list: [WORLD], status: "completed" },
    ]) {
      expect(decideRuntimeSeams(contract(), observations(IMPORTS_WORLD, STUB), deferrable(2, [TASKS[0]!, owner])).kind).toBe("refused");
    }
  });

  it("refuses a missing support module: an import of a module that does not exist yet is not a support module", () => {
    expect(decideRuntimeSeams(contract(), observations(IMPORTS_WORLD), deferrable(2)).kind).toBe("refused");
  });

  it("refuses every gap under a strict check, owner or not", () => {
    expect(decideRuntimeSeams(contract(), observations(IMPORTS_WORLD, STUB), { kind: "strict", occasion: "first-green" }))
      .toMatchObject({ kind: "refused", gaps: [{ path: ACCEPTANCE, supportModules: [WORLD] }, { path: ACCEPTANCE }] });
  });

  it("names only the gaps that could not defer when one file has an owner and another does not", () => {
    const second = "apps/assistant/test/egress.acceptance.test.ts";
    const twoFiles = contract({ acceptance: [{ path: ACCEPTANCE, anchors: ["AS-001"] }, { path: second, anchors: ["AS-002"] }] });
    const observed = new Map([...observations(IMPORTS_WORLD, STUB), [second, seen(digest("d"), "handleMessagesRequest(x);")]]);
    const decision = decideRuntimeSeams(twoFiles, observed, deferrable(2));
    expect(decision.kind === "refused" && decision.gaps.map(({ path, seam }) => `${path}:${seam.symbol}`)).toEqual([`${second}:createBotConnector`]);
  });

  // The owner rule ranges over every Wave and status an owner can have.
  it("property: a gap defers exactly when some writer of a support module is unsettled and in a later Wave", () => {
    const statusArb = fc.constantFrom("pending", "implemented", "completed", "failed");
    const ownerArb = fc.record({ wave: fc.integer({ min: 1, max: 12 }), status: statusArb, lists: fc.boolean() });
    fc.assert(fc.property(fc.integer({ min: 1, max: 12 }), fc.array(ownerArb, { maxLength: 4 }), (wave, owners) => {
      const tasks = owners.map(({ wave: ownerWave, status, lists }, index) =>
        ({ id: `T${index + 100}`, wave: ownerWave, status, file_list: lists ? [WORLD] : ["src/other.ts"] }));
      const decision = decideRuntimeSeams(contract(), observations(IMPORTS_WORLD, STUB), deferrable(wave, tasks));
      const owned = owners.some(({ wave: ownerWave, status, lists }) => lists && ownerWave > wave && status !== "completed");
      expect(decision.kind).toBe(owned ? "deferred" : "refused");
      if (decision.kind === "deferred") {
        expect(decision.deferral.files[0]!.owners.every(({ wave: ownerWave }) => ownerWave > wave)).toBe(true);
      }
    }));
  });

  it("property: a deferrable check never admits less than the strict check refuses — every strict gap is deferred or refused", () => {
    const textArb = fc.subarray(["handleMessagesRequest(x);", "createBotConnector(y);", "// createBotConnector", "send();"]).map((parts) => parts.join("\n"));
    fc.assert(fc.property(textArb, fc.option(textArb, { nil: undefined }), fc.boolean(), (acceptance, world, owned) => {
      const observed = observations(world === undefined ? acceptance : `${IMPORTS_WORLD}\n${acceptance}`, world);
      const tasks = owned ? TASKS : TASKS.filter(({ id }) => id !== "T46");
      const strict = runtimeSeamGaps(contract(), observed).map(({ seam }) => seam.symbol);
      const decision = decideRuntimeSeams(contract(), observed, deferrable(2, tasks));
      const judged = decision.kind === "satisfied"
        ? []
        : decision.kind === "deferred"
          ? decision.deferral.files.flatMap(({ seams }) => [...seams])
          : decision.gaps.map(({ seam }) => seam.symbol);
      expect(new Set(judged)).toEqual(new Set(strict));
    }));
  });
});

describe("gateRuntimeSeamCheck — which check a gate owes", () => {
  const frozen: AcceptanceContract["freeze"] = {
    state: "frozen", wave: 2, paths: [{ path: TYPES, sha256: digest("a") }, { path: ACCEPTANCE, sha256: digest("b") }],
    roster: [{ file: ACCEPTANCE, name: "AS-001: answered once", anchors: ["AS-001"] }],
  };
  const revised: AcceptanceContract["freeze"] = { state: "revised", paths: frozen.paths };
  const expected = (subject: AcceptanceContract, wave: number) => {
    const owed = acceptanceExpectation([subject], PLAN_TASKS, wave).contracts[0];
    if (owed === undefined) throw new Error(`Wave ${wave} owes nothing`);
    return owed;
  };
  const check = (subject: AcceptanceContract, wave: number) => gateRuntimeSeamCheck(subject, expected(subject, wave), wave, TASKS);

  it("a RED freeze is deferrable at its own Wave", () => {
    expect(check(contract(), 2)).toEqual(deferrable(2));
  });

  it("a frozen contract owing a deferral is checked strictly once a covered Requirement is due, and not before", () => {
    const owing = contract({ freeze: frozen, runtimeSeamDeferral: DEFERRAL });
    expect(check(owing, 7)).toBeNull();
    expect(check(owing, 8)).toEqual({ kind: "strict", occasion: "first-green" });
  });

  it("a frozen contract owing nothing is never re-read, as before (ADR-0109)", () => {
    expect(check(contract({ freeze: frozen }), 8)).toBeNull();
  });

  it("a revised contract re-defers before its first GREEN judgement, and is strict at it or when it owes nothing", () => {
    const owing = contract({ freeze: revised, runtimeSeamDeferral: DEFERRAL, revisions: [] });
    expect(check(owing, 5)).toEqual(deferrable(5));
    expect(check(owing, 8)).toEqual({ kind: "strict", occasion: "first-green" });
    expect(check(contract({ freeze: revised }), 5)).toEqual({ kind: "strict", occasion: "settle" });
  });
});

const REPORT = digest("e");
const testcase = (name: string, outcome: "passed" | "failed"): ReportTestcase => classifyTestcase({
  file: ACCEPTANCE, classname: ACCEPTANCE, name, skipped: false,
  failure: outcome === "failed" ? reportedFailure({ type: "Error", message: "unimplemented: assistantWorld", text: "" }) : null,
});
const facts = (expectation: AcceptanceExpectation, outcome: "passed" | "failed") => [observeAcceptanceFacts(expectation, "verify", REPORT, {
  ok: true,
  value: [testcase("ingress > AS-001: answered once", outcome), testcase("ingress > AS-002: refused when untrusted", outcome)],
})];

describe("stampAcceptanceFreezes — the deferral through a contract's life", () => {
  const redExpectation = acceptanceExpectation([contract()], PLAN_TASKS, 2);

  it("freezes RED with the deferral recorded when the world is a later Wave's stub", () => {
    const stamped = stampAcceptanceFreezes([contract()], redExpectation, facts(redExpectation, "failed"), observations(IMPORTS_WORLD, STUB), TASKS);
    expect(stamped.ok && stamped.value[0]).toMatchObject({ freeze: { state: "frozen", wave: 2 }, runtimeSeamDeferral: DEFERRAL });
  });

  it("refuses the RED freeze with ADR-0109's sentence when no later Task owns a support module", () => {
    const stamped = stampAcceptanceFreezes([contract()], redExpectation, facts(redExpectation, "failed"), observations(IMPORTS_WORLD, STUB), [TASKS[0]!]);
    expect(stamped).toEqual({
      ok: false,
      error: `CT-8: acceptance tests must run through the production path; '${ACCEPTANCE}' and its support modules ('${WORLD}') ` +
        "do not reference runtime seam handleMessagesRequest (messages route); " +
        `'${ACCEPTANCE}' and its support modules ('${WORLD}') do not reference runtime seam createBotConnector`,
    });
  });

  it("freezes a contract that names every seam exactly as before: no deferral field", () => {
    const stamped = stampAcceptanceFreezes([contract()], redExpectation, facts(redExpectation, "failed"), observations(IMPORTS_WORLD, NAMED), TASKS);
    expect(stamped.ok && stamped.value[0]).not.toHaveProperty("runtimeSeamDeferral");
  });

  describe("at later gates", () => {
    const frozenOwing = (): AcceptanceContract => {
      const stamped = stampAcceptanceFreezes([contract()], redExpectation, facts(redExpectation, "failed"), observations(IMPORTS_WORLD, STUB), TASKS);
      if (!stamped.ok) throw new Error(stamped.error);
      return stamped.value[0]!;
    };
    const gate = (subject: AcceptanceContract, wave: number, world: string) => {
      const expectation = acceptanceExpectation([subject], PLAN_TASKS, wave);
      const settled = TASKS.map((task) => task.wave <= wave ? { ...task, status: "completed" } : task);
      return stampAcceptanceFreezes([subject], expectation, facts(expectation, "passed"), observations(IMPORTS_WORLD, world), settled);
    };

    it("keeps the deferral, untouched, at a gate before any covered Requirement is due", () => {
      const owing = frozenOwing();
      expect(gate(owing, 7, STUB)).toEqual({ ok: true, value: [owing] });
    });

    it("refuses the first GREEN judgement while a seam is still missing, naming it", () => {
      expect(gate(frozenOwing(), 8, "export const assistantWorld = () => world(handleMessagesRequest);")).toEqual({
        ok: false,
        error: "CT-8: its deferred runtime-seam check is due at this first GREEN judgement (ADR-0140); acceptance tests must run " +
          `through the production path; '${ACCEPTANCE}' and its support modules ('${WORLD}') do not reference runtime seam createBotConnector`,
      });
    });

    it("passes the first GREEN judgement once the world names every seam, and drops the deferral", () => {
      const owing = frozenOwing();
      const { runtimeSeamDeferral: _dropped, ...settled } = owing;
      expect(gate(owing, 8, NAMED)).toEqual({ ok: true, value: [settled] });
    });

    it("never re-reads a contract frozen under the strict rule, even when its world later drops a seam", () => {
      const strict = contract({ freeze: frozenOwing().freeze });
      expect(gate(strict, 8, STUB)).toEqual({ ok: true, value: [strict] });
    });
  });
});

describe("runtimeSeamPreflight — the Wave Gate start", () => {
  const expectation = acceptanceExpectation([contract()], PLAN_TASKS, 2);

  it("refuses with the completion's own sentence and the remedy, before any reviewer runs", () => {
    const preflight = runtimeSeamPreflight(2, gateRuntimeSeamJudgements([contract()], expectation, [TASKS[0]!], observations("await send(message);")));
    expect(preflight.kind).toBe("refused");
    if (preflight.kind !== "refused") return;
    expect(preflight.message).toContain("wave 2's Wave Gate would refuse its completion for runtime seams, so it cannot start: " +
      `CT-8: acceptance tests must run through the production path; '${ACCEPTANCE}' does not reference runtime seam handleMessagesRequest`);
    expect(preflight.message).toContain("a pending Task of a later Wave lists it in its file_list (ADR-0140)");
  });

  it("clears, naming the deferral the completion would record", () => {
    expect(runtimeSeamPreflight(2, gateRuntimeSeamJudgements([contract()], expectation, TASKS, observations(IMPORTS_WORLD, STUB)))).toEqual({
      kind: "clear",
      deferrals: ["CT-8: runtime seams deferred at Wave 2 to its first GREEN judgement (ADR-0140); " +
        `'${ACCEPTANCE}' and its support modules do not yet reference handleMessagesRequest, createBotConnector; ` +
        `a later Wave writes '${WORLD}' (T46, Wave 7)`],
    });
  });

  it("agrees with the stamp for every gap, owner and Wave: the start refuses exactly when the completion would", () => {
    const textArb = fc.subarray(["handleMessagesRequest(x);", "createBotConnector(y);", "send();"]).map((parts) => parts.join("\n"));
    fc.assert(fc.property(textArb, textArb, fc.integer({ min: 1, max: 9 }), (acceptance, world, ownerWave) => {
      const tasks = [TASKS[0]!, { ...TASKS[1]!, wave: ownerWave }];
      const observed = observations(`${IMPORTS_WORLD}\n${acceptance}`, world);
      const preflight = runtimeSeamPreflight(2, gateRuntimeSeamJudgements([contract()], expectation, tasks, observed));
      const stamped = stampAcceptanceFreezes([contract()], expectation, facts(expectation, "failed"), observed, tasks);
      expect(preflight.kind === "refused").toBe(!stamped.ok);
    }));
  });
});

describe("the persisted deferral", () => {
  const frozen = contract({
    freeze: { state: "frozen", wave: 2, paths: [{ path: TYPES, sha256: digest("a") }, { path: ACCEPTANCE, sha256: digest("b") }],
      roster: [{ file: ACCEPTANCE, name: "AS-001: answered once", anchors: ["AS-001"] }] },
  });
  const load = (raw: unknown) => parseAcceptanceContracts(JSON.parse(JSON.stringify(raw)));

  it("round-trips, and a State File written before deferral existed loads unchanged", () => {
    expect(load([{ ...frozen, runtimeSeamDeferral: DEFERRAL }])).toEqual({ ok: true, value: [{ ...frozen, runtimeSeamDeferral: DEFERRAL }] });
    expect(load([frozen])).toEqual({ ok: true, value: [frozen] });
  });

  const file = DEFERRAL.files[0]!;
  it.each<[string, Record<string, unknown>, string]>([
    ["beside no declared seams", { runtimeSeams: undefined }, "recorded only beside runtimeSeams"],
    ["before the freeze", { freeze: { state: "awaiting-red" } }, "recorded only once the contract has frozen"],
    ["an unknown acceptance file", { runtimeSeamDeferral: { wave: 2, files: [{ ...file, path: "x.test.ts" }] } }, "must be one of the contract's acceptance files"],
    ["an undeclared seam", { runtimeSeamDeferral: { wave: 2, files: [{ ...file, seams: ["encode"] }] } }, "must be one of the contract's declared runtime seams"],
    ["a repeated seam", { runtimeSeamDeferral: { wave: 2, files: [{ ...file, seams: ["createBotConnector", "createBotConnector"] }] } }, "names one seam twice"],
    ["an owner no later than the deferral", { runtimeSeamDeferral: { wave: 7, files: [file] } }, "must be after the deferral's Wave 7"],
    ["a repeated owner", { runtimeSeamDeferral: { wave: 2, files: [{ ...file, owners: [file.owners[0], file.owners[0]] }] } }, "names one owner twice"],
    ["a repeated file", { runtimeSeamDeferral: { wave: 2, files: [file, file] } }, "names one acceptance file twice"],
    ["no files", { runtimeSeamDeferral: { wave: 2, files: [] } }, "files must be non-empty"],
    ["no owners", { runtimeSeamDeferral: { wave: 2, files: [{ ...file, owners: [] }] } }, "owners must be non-empty"],
    ["an extra key", { runtimeSeamDeferral: { ...DEFERRAL, note: "x" } }, "runtimeSeamDeferral"],
    ["null", { runtimeSeamDeferral: null }, "runtimeSeamDeferral"],
  ])("the State File refuses a deferral %s", (_label, overrides, message) => {
    const loaded = load([{ ...frozen, runtimeSeamDeferral: DEFERRAL, ...overrides }]);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain(message);
  });
});
