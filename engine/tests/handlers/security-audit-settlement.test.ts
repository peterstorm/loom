/**
 * How a security-audit run's coverage settles: `defer`, `submit` (owned
 * settlement, convergent retry after a failed ledger write), `merge-critic`
 * (proposals, reassignments, resolved leads), what the critic's last answer or
 * its waiver lets a run claim, and a reassigned unit re-hunted end to end. Driven
 * through the CLI seam (`security-audit-harness.ts`).
 */

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SecurityFinding } from "../../src/core/security-findings";
import { HUNTER_ENVELOPE, aConfirmedFinding, aCriticDocument, aUnitResult, nSeeds } from "../security/fixtures";
import {
  SQLI,
  aRun,
  assignUnit,
  claimPayload,
  criticBrief,
  isolateSubagentDir,
  mergeAnswer,
  mergeStop,
  must,
  readClaims,
  readCritic,
  readLedger,
  writeArtifact,
  readPublished,
  removeRuns,
  seedFor,
  startInvocation,
  startRun,
  unitIdFor,
} from "./security-audit-harness";
import { SECURITY_AUDIT_RUN_FILES } from "../../src/core/audit-run-authority";
import type { Run } from "./security-audit-run-seam";
import { verifyWith } from "./security-verification-harness";

beforeEach(() => { isolateSubagentDir(); });
afterEach(removeRuns);

describe("the harness's critic steps stop a test whose arrangement broke", () => {
  /** A run whose `critic-brief` prints `printed` and whose every `merge-critic` is refused. */
  const refusing = (printed: string): Run => ({
    out: "/nowhere",
    stdout: () => printed,
    invoke: async ([operation]) => operation === "critic-brief" ? { ok: true, error: null } : { ok: false, error: "the run moved" },
  });

  it("throws the refusal of the merge", async () => {
    await expect(mergeStop(refusing("critic brief critic-0123456789ab\n"))).rejects.toThrow("merge-critic: the run moved");
  });

  it("throws what was printed when it holds no brief id", async () => {
    await expect(criticBrief(refusing("nothing to brief\n"))).rejects.toThrow("critic-brief printed no id: nothing to brief");
  });
});

describe("coverage settlement", () => {
  it("defers a single planned unit with a reason", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    expect((await run.invoke(["defer", "--unit", unitIdFor(1), "--cause", "critic_budget_exhausted", "--reason", "budget_cut"])).error).toBeNull();
    const ledger = readLedger(run.out);
    expect(ledger.find((unit) => unit.coverage_id === unitIdFor(1))?.status).toBe("deferred");
    expect(ledger.find((unit) => unit.coverage_id === unitIdFor(1))?.unresolved).toContain("budget_cut");
    expect(ledger.find((unit) => unit.coverage_id === unitIdFor(0))?.status).toBe("planned");
  });

  it("defers every planned unit when no unit is named", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    expect((await run.invoke(["defer", "--cause", "critic_budget_exhausted", "--reason", "scope_narrowed"])).error).toBeNull();
    expect(run.stdout()).toContain("deferred 2 planned unit(s) (critic_budget_exhausted): scope_narrowed");
    expect(readLedger(run.out).every((unit) => unit.status === "deferred")).toBe(true);
  });

  it("records the closed cause beside the reason, and refuses a deferral that names none or another (ADR-0131)", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    for (const args of [["--reason", "out of budget"], ["--cause", "ran_out_of_time", "--reason", "out of budget"]]) {
      const refused = await run.invoke(["defer", "--unit", unitIdFor(1), ...args]);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("--cause");
    }
    expect(readLedger(run.out).every((unit) => unit.status === "planned")).toBe(true);
    expect((await run.invoke(["defer", "--cause", "validation_budget_exhausted", "--reason", "out of budget"])).error).toBeNull();
    expect(readLedger(run.out)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "deferred", deferral_cause: "validation_budget_exhausted", unresolved: ["out of budget"] }),
    ]));
  });

  it("refuses to publish a run whose deferred unit names no cause, until defer records one", async () => {
    const run = await startRun(aRun(), { units: nSeeds(1) });
    expect((await run.invoke(["defer", "--cause", "critic_budget_exhausted", "--reason", "the admin surface was unreachable"])).error).toBeNull();
    // A ledger written before causes were typed: prose only, no cause.
    const legacy = readLedger(run.out).map((unit) => {
      const { deferral_cause: _cause, ...rest } = unit as typeof unit & { deferral_cause?: string };
      return rest;
    });
    writeArtifact(run, SECURITY_AUDIT_RUN_FILES.ledger, `${JSON.stringify(legacy, null, 2)}\n`);
    // `status` still reads the run: settled, a gap with no cause, so no reason yet.
    expect((await run.invoke(["status", "--json"])).error).toBeNull();
    expect(JSON.parse(run.stdout())).toMatchObject({ runStatus: "incomplete", incompleteReason: null });
    const refused = await run.invoke(["publish"]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(`publish refused:\n  - coverage ledger holds deferred units that name no cause: ${unitIdFor(0)} — record each one's cause with \`defer --unit`);
    expect((await run.invoke(["defer", "--unit", unitIdFor(0), "--cause", "critic_budget_exhausted", "--reason", "re-caused"])).error).toBeNull();
    expect(readLedger(run.out)[0]).toMatchObject({ status: "deferred", deferral_cause: "critic_budget_exhausted" });
    await mergeStop(run);
    const published = await run.invoke(["publish"]);
    expect(published.error).toBeNull();
    expect(published.ok).toBe(true);
  });

  it("refuses to start a run seeded with a gap that names no cause, and writes nothing (ADR-0131)", async () => {
    const run = aRun();
    const { args, stdin } = startInvocation(run, { units: [{ ...seedFor(0), status: "deferred", unresolved: ["the admin surface was unreachable"] }] });
    const refused = await run.invoke(args, stdin);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("start refused: 1 deferred unit(s) name no cause");
    expect(refused.error).toContain(unitIdFor(0));
    expect(existsSync(join(run.out, SECURITY_AUDIT_RUN_FILES.ledger))).toBe(false);
  });

  it("refuses to defer a unit that is already owned", async () => {
    const run = await startRun(aRun());
    await assignUnit(run, 0);
    const deferred = await run.invoke(["defer", "--unit", unitIdFor(0), "--cause", "critic_budget_exhausted", "--reason", "budget_cut"]);
    expect(deferred.ok).toBe(false);
    expect(deferred.error).toContain(unitIdFor(0));
  });

  it("refuses a settlement from an agent that does not own the unit", async () => {
    const run = await startRun(aRun());
    await assignUnit(run, 0);
    const wrong = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({ coverageId: unitIdFor(0), agentId: "security-critic-agent" })],
    }));
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toMatch(/^wrong-owner: /);
  });

  it("refuses to publish while a unit is still planned", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    const blocked = await run.invoke(["publish"]);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("coverage ledger still has");
  });
});

// --- merge-critic ---

/** The critic's proposal for the cell `seedFor(index)` describes. */
const aProposal = (index: number): Record<string, unknown> => {
  const seed = seedFor(index);
  return {
    refs: seed.refs,
    startingPaths: seed.starting_paths,
    ordinaryAttackClassBlock: seed.ordinary_attack_class_block,
    selectedCompanionBlocks: seed.selected_companion_blocks,
    excludedBlocks: [],
  };
};

/** A one-unit run whose unit has settled, so the critic may reassign it. */
const settledRun = async (unit: Record<string, unknown> = {}, findings: readonly SecurityFinding[] = []): Promise<Run> => {
  const run = await startRun(aRun());
  expect((await run.invoke(["assign", "--unit", unitIdFor(0), "--agent", "security-hunter-agent"])).error).toBeNull();
  expect((await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE, units: [aUnitResult({ coverageId: unitIdFor(0), ...unit })], findings }))).error).toBeNull();
  return run;
};

describe("merge-critic", () => {
  it("accepts a bare critic document and seeds its proposals at the run's latest wave", async () => {
    const run = await settledRun();
    const merged = await mergeAnswer(run, { missingUnits: [aProposal(1)] });
    expect(merged.error).toBeNull();
    expect(run.stdout()).toContain("accepted 1 unit(s)");
    expect(run.stdout()).toContain("reassigned 0");
    expect(run.stdout()).toContain("resolved 0 prior lead(s)");
    expect(run.stdout()).toContain("critic answer: work-remains");
    const added = readLedger(run.out).find((unit) => unit.coverage_id === unitIdFor(1));
    expect(added?.status).toBe("planned");
    expect(added?.wave).toBe(1);
  });

  it("accepts a wrapped critic and archives the reassigned attempt under the critic's reason", async () => {
    const run = await settledRun();
    const reason = "The first pass never read the admin route.";
    const brief = await criticBrief(run);
    const merged = await run.invoke(["merge-critic", "--wave", "1"], JSON.stringify({
      critic: aCriticDocument({ brief, reassignIds: [unitIdFor(0)] }),
      reassignmentReasons: { [unitIdFor(0)]: reason },
    }));
    expect(merged.error).toBeNull();
    expect(run.stdout()).toContain("reassigned 1");
    const [unit] = readLedger(run.out);
    expect(unit!.status).toBe("planned");
    expect(unit!.wave).toBe(2);
    expect(unit!.attempts).toHaveLength(1);
    expect(unit!.attempts[0]!.reassignment_reason).toBe(reason);
    expect(unit!.attempts[0]!.agent_id).toBe("security-hunter-agent");
  });

  it("resolves a prior lead on the unit that carries it", async () => {
    const run = await settledRun({ status: "candidate", fingerprints: [SQLI], unresolved: ["lead:admin-export"] }, [aConfirmedFinding()]);
    const merged = await mergeAnswer(run, { resolvedPriorLeads: ["lead:admin-export"] }, { priorLeadOwners: { "lead:admin-export": unitIdFor(0) } });
    expect(merged.error).toBeNull();
    expect(run.stdout()).toContain("resolved 1 prior lead(s)");
    expect(readLedger(run.out)[0]!.unresolved).toEqual([]);
  });

  it("holds a run open on a unit seeded not_applicable until the critic confirms it, and reports it as never hunted (ADR-0203)", async () => {
    const run = await startRun(aRun(), { units: [{ ...seedFor(0), status: "not_applicable", unresolved: ["no browser surface"] }] });
    const refused = await run.invoke(["publish"]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(`not_applicable units no critic confirmed: ${unitIdFor(0)}`);
    expect((await mergeAnswer(run, { confirmedExclusions: [unitIdFor(0)] })).error).toBeNull();
    expect(run.stdout()).toContain("confirmed 1 exclusion(s)");
    expect((await run.invoke(["publish"])).error).toBeNull();
    expect(readFileSync(join(run.out, "REPORT.md"), "utf8"))
      .toContain(`Units without a hunt result:\n\n- \`${unitIdFor(0)}\` (not_applicable, confirmed by the critic of wave 1): no browser surface`);
  });

  it("refuses a malformed critic document, naming the field", async () => {
    const run = await settledRun();
    const refused = await run.invoke(["merge-critic"], JSON.stringify({ critic: aCriticDocument({ missingUnit: [] }) }));
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("critic.missingUnit: unknown field");
  });

  it.each([
    ["reasons that are not an object", { reassignmentReasons: ["why"] }, "reassignmentReasons: expected an object of string values"],
    ["a reason that is not a string", { reassignmentReasons: { [unitIdFor(0)]: 7 } }, `reassignmentReasons.${unitIdFor(0)}: expected a string`],
    ["owners that are not an object", { priorLeadOwners: "unit" }, "priorLeadOwners: expected an object of string values"],
    ["a wrapper key the merge does not read", { reasons: {} }, "reasons: unknown field"],
  ])("refuses %s instead of dropping it", async (_case, extra, expected) => {
    const run = await settledRun();
    const before = readFileSync(join(run.out, "ledger.json"), "utf8");
    const refused = await run.invoke(["merge-critic"], JSON.stringify({ critic: aCriticDocument({ reassignIds: [unitIdFor(0)] }), ...extra }));
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(expected);
    expect(readFileSync(join(run.out, "ledger.json"), "utf8")).toBe(before);
  });

  it("refuses a reassignment without its reason, writing nothing", async () => {
    const run = await settledRun();
    const before = readFileSync(join(run.out, "ledger.json"), "utf8");
    const refused = await mergeAnswer(run, { reassignIds: [unitIdFor(0)] });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(`missing-reassignment-reason: coverageId=${unitIdFor(0)}`);
    expect(readFileSync(join(run.out, "ledger.json"), "utf8")).toBe(before);
    expect(existsSync(join(run.out, "critic.json"))).toBe(false);
  });

  it.each([
    ["no `stop`", { stop: undefined }],
    ["a stop beside a reassignment", { stop: true, reassignIds: [unitIdFor(0)] }],
    ["remaining work it does not name", { stop: false }],
  ])("refuses an answer with %s, and records none (ADR-0218)", async (_case, overrides) => {
    const run = await settledRun();
    const refused = await run.invoke(["merge-critic"], JSON.stringify(aCriticDocument(overrides)));
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("critic.stop: ");
    expect(existsSync(join(run.out, "critic.json"))).toBe(false);
  });
});

// --- The critic's standing: what its last answer is worth now (ADR-0218) ---

/** What `status --json` says of the run, and the refusal `publish` answers with. */
const standing = async (run: Run): Promise<Readonly<{ status: Record<string, unknown>; publish: string | null }>> => {
  expect((await run.invoke(["status", "--json"])).error).toBeNull();
  const status = JSON.parse(run.stdout()) as Record<string, unknown>;
  return { status, publish: (await run.invoke(["publish"])).error };
};

const WAIVER = ["waive-critic", "--cause", "critic_budget_exhausted", "--reason", "No budget is left for a critic."] as const;

describe("a settled run without a critic's current answer", () => {
  it("is in progress and not published while no answer was merged, and is told both ways out", async () => {
    const run = await settledRun();
    const { status, publish } = await standing(run);
    expect(status).toMatchObject({ runStatus: "in_progress", coverage: { settled: true, complete: false }, critic: { kind: "never-merged" } });
    expect(publish).toContain("no coverage critic's answer was merged");
    expect(publish).toContain("`merge-critic`");
    expect(publish).toContain("`waive-critic --cause <token> --reason <text>`");
    expect(readFileSync(join(run.out, "run.json"), "utf8")).toContain('"published": false');
  });

  it("is complete once the critic says no work remains", async () => {
    const run = await settledRun();
    await mergeStop(run);
    expect(run.stdout()).toContain("critic answer: no-work-remains");
    expect(readCritic(run.out)).toEqual({ schemaVersion: 1, answer: "no-work-remains", judged: [{ coverageId: unitIdFor(0), wave: 1 }] });
    expect(await standing(run)).toMatchObject({ status: { runStatus: "complete", critic: { kind: "no-work-remains" } }, publish: null });
    expect(readFileSync(join(run.out, "REPORT.md"), "utf8")).toContain("Final coverage critic: reported no remaining work.");
  });

  it("is outdated by a hunt the answer did not judge", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    await mergeStop(run);
    expect((await run.invoke(["defer", "--unit", unitIdFor(1), "--cause", "critic_budget_exhausted", "--reason", "cut"])).error).toBeNull();
    await assignUnit(run, 0);
    await must(run, ["submit"], JSON.stringify({ ...HUNTER_ENVELOPE, units: [aUnitResult({ coverageId: unitIdFor(0) })] }));
    const { status, publish } = await standing(run);
    expect(status).toMatchObject({ runStatus: "in_progress", critic: { kind: "outdated", unjudged: [unitIdFor(0)] } });
    expect(publish).toContain(`the coverage critic's last answer predates the hunt of ${unitIdFor(0)}`);
  });

  it("refuses an answer about hunts that are not the run's now, and records nothing of it", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    const hunt = async (index: number): Promise<void> => {
      await assignUnit(run, index);
      await must(run, ["submit"], JSON.stringify({ ...HUNTER_ENVELOPE, units: [aUnitResult({ coverageId: unitIdFor(index) })] }));
    };
    await hunt(0);
    // The critic is briefed, a second hunt settles, and only then its answer arrives.
    const brief = await criticBrief(run);
    await hunt(1);
    const ledger = readFileSync(join(run.out, "ledger.json"), "utf8");
    const late = await run.invoke(["merge-critic"], JSON.stringify(aCriticDocument({ brief })));
    expect(late.error).toContain(`the answer states the brief ${brief}, which is not the brief of the hunts this run holds now`);
    expect(late.error).toContain("`critic-brief`");
    // The refusal does not hand out the id that would make the late answer pass.
    expect(late.error).not.toContain(await criticBrief(run));
    expect(readFileSync(join(run.out, "ledger.json"), "utf8")).toBe(ledger);
    expect(existsSync(join(run.out, "critic.json"))).toBe(false);
    expect((await standing(run)).status).toMatchObject({ runStatus: "in_progress", critic: { kind: "never-merged" } });
    // A critic briefed on both hunts is heard.
    await mergeStop(run);
    expect((await standing(run)).status).toMatchObject({ runStatus: "complete" });
  });

  it("briefs no critic when it is given a flag it does not know", async () => {
    const run = await settledRun();
    const refused = await run.invoke(["critic-brief", "--wvae"]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("unknown argument(s): --wvae");
    expect(run.stdout()).toBe("");
  });

  it("briefs no critic over a ledger it cannot read", async () => {
    const run = await settledRun();
    writeArtifact(run, SECURITY_AUDIT_RUN_FILES.ledger, "{not json");
    const refused = await run.invoke(["critic-brief"]);
    expect(refused.error).toContain(`${join(run.out, "ledger.json")} is not valid JSON`);
    expect(run.stdout()).toBe("");
  });

  it("keeps an answer good across what is no hunt: an assignment and a deferral after the brief", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    const brief = await criticBrief(run);
    await must(run, ["defer", "--unit", unitIdFor(1), "--cause", "critic_budget_exhausted", "--reason", "cut"]);
    await assignUnit(run, 0);
    await must(run, ["critic-brief"]);
    expect(run.stdout()).toContain(`critic brief ${brief}\n`);
    expect(run.stdout()).toContain(`Still in flight: ${unitIdFor(0)}`);
    expect((await run.invoke(["merge-critic"], JSON.stringify(aCriticDocument({ brief })))).error).toBeNull();
  });

  it("publishes as incomplete, not complete, once the work the critic named is deferred", async () => {
    const run = await settledRun();
    await mergeAnswer(run, { missingUnits: [aProposal(1)] });
    expect((await standing(run)).publish).toContain(`the coverage critic's last answer says work remains: ${unitIdFor(1)}`);
    await must(run, ["defer", "--unit", unitIdFor(1), "--cause", "critic_budget_exhausted", "--reason", "cut"]);
    expect(await standing(run)).toMatchObject({ status: { runStatus: "incomplete", incompleteReason: "critic_budget_exhausted" }, publish: null });
    expect(readFileSync(join(run.out, "REPORT.md"), "utf8"))
      .toContain(`Final coverage critic: reported remaining work, all of it deferred: ${unitIdFor(1)}.`);
  });
});

describe("waive-critic", () => {
  it("publishes a fully hunted run as incomplete, and the report names the waiver and its reason", async () => {
    const run = await settledRun();
    const ledger = readFileSync(join(run.out, "ledger.json"), "utf8");
    await must(run, WAIVER);
    expect(run.stdout()).toContain("critic waived (critic_budget_exhausted): No budget is left for a critic.");
    expect(readFileSync(join(run.out, "ledger.json"), "utf8")).toBe(ledger);
    // The open run's findings say so before it is published, in the report's words.
    await must(run, ["findings"]);
    expect(run.stdout()).toContain("The coverage critic was waived, so no critic vouches for this coverage: No budget is left for a critic.");
    expect(await standing(run)).toMatchObject({
      status: { runStatus: "incomplete", incompleteReason: "critic_budget_exhausted", critic: { kind: "waived", reason: "No budget is left for a critic." } },
      publish: null,
    });
    const report = readFileSync(join(run.out, "REPORT.md"), "utf8");
    expect(report).toContain("**Run status: incomplete — `critic_budget_exhausted`.**");
    expect(report).toContain("The coverage critic was waived, so no critic vouches for this coverage: No budget is left for a critic.");
    expect(report).toContain("Final coverage critic: waived (`critic_budget_exhausted`) — No budget is left for a critic.");
  });

  it("does not excuse a unit that is still planned", async () => {
    const run = await startRun(aRun());
    await must(run, WAIVER);
    expect((await standing(run)).publish).toContain("coverage ledger still has planned");
  });

  it.each([
    ["deferred", async (run: Run) => { await must(run, ["defer", "--unit", unitIdFor(1), "--cause", "validation_budget_exhausted", "--reason", "cut"]); }],
    ["hunted", async (run: Run) => {
      await assignUnit(run, 1);
      await must(run, ["submit"], JSON.stringify({ ...HUNTER_ENVELOPE, units: [aUnitResult({ coverageId: unitIdFor(1) })] }));
    }],
  ])("replaces an answer whose named unit was %s, and keeps what that answer named", async (_case, settle) => {
    const run = await settledRun();
    expect((await mergeAnswer(run, { missingUnits: [aProposal(1)] })).error).toBeNull();
    await settle(run);
    const named = [unitIdFor(1)];
    await must(run, WAIVER);
    expect(run.stdout()).toContain(`it replaces an answer that named remaining work: ${unitIdFor(1)}`);
    const waived = { cause: "critic_budget_exhausted", reason: "No budget is left for a critic.", namedUnits: named };
    expect(readCritic(run.out)).toEqual({ schemaVersion: 1, answer: "waived", ...waived });
    // A second waiver replaces the first, and still says what the answer named.
    await must(run, WAIVER);
    expect(readCritic(run.out)).toMatchObject({ namedUnits: named });
    expect(await standing(run)).toMatchObject({
      status: { runStatus: "incomplete", incompleteReason: "critic_budget_exhausted", critic: { kind: "waived", ...waived } }, publish: null,
    });
    const report = readFileSync(join(run.out, "REPORT.md"), "utf8");
    expect(report).toContain(`The coverage critic was waived, replacing an answer that named remaining work (${unitIdFor(1)}), so no critic vouches for this coverage: No budget`);
    expect(report).toContain(`Final coverage critic: waived (\`critic_budget_exhausted\`), replacing an answer that named remaining work (${unitIdFor(1)}) — No budget`);
  });

  it("refuses to replace a critic record it cannot read", async () => {
    const run = await settledRun();
    writeArtifact(run, "critic.json", "{not json");
    expect((await run.invoke(WAIVER)).error).toContain(`${join(run.out, "critic.json")} is not valid JSON`);
    expect(readFileSync(join(run.out, "critic.json"), "utf8")).toBe("{not json");
  });

  it("is replaced by an answer merged later", async () => {
    const run = await settledRun();
    await must(run, WAIVER);
    await mergeStop(run);
    expect(await standing(run)).toMatchObject({ status: { runStatus: "complete" }, publish: null });
  });

  it.each([
    ["no cause", ["--reason", "cut"], "--cause is required"],
    ["a cause outside the closed list", ["--cause", "ran_out_of_time", "--reason", "cut"], "--cause must be one of"],
    ["no reason", ["--cause", "critic_budget_exhausted"], "--reason is required"],
    ["a blank reason", ["--cause", "critic_budget_exhausted", "--reason", "  "], "reason: "],
    ["a flag it does not know", [...WAIVER.slice(1), "--untli"], "unknown argument(s): --untli"],
  ])("refuses a waiver with %s, and records none", async (_case, flags, expected) => {
    const run = await settledRun();
    const refused = await run.invoke(["waive-critic", ...flags]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(expected);
    expect(existsSync(join(run.out, "critic.json"))).toBe(false);
  });
});

describe("a merge-critic whose ledger write fails", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it.skipIf(isRoot)("holds the run open, and the same merge repeated records what one merge would have", async () => {
    const answer = { missingUnits: [aProposal(1)], reassignIds: [unitIdFor(0)] };
    const maps = { reassignmentReasons: { [unitIdFor(0)]: "The first pass never read the admin route." } };
    const documents = (run: Run) => ["critic.json", "ledger.json"].map((file) => readFileSync(join(run.out, file), "utf8"));
    const undisturbed = await settledRun();
    expect((await mergeAnswer(undisturbed, answer, maps)).error).toBeNull();

    const run = await settledRun();
    // One critic's one answer, sent twice.
    const payload = JSON.stringify({ critic: aCriticDocument({ brief: await criticBrief(run), ...answer }), ...maps });
    const ledger = join(run.out, "ledger.json");
    chmodSync(ledger, 0o444);
    try {
      const { error } = await run.invoke(["merge-critic"], payload);
      expect(error).toContain(`cannot write ${ledger}`);
      expect(error).toContain(`${join(run.out, "critic.json")} already holds the critic's answer, but the ledger does not hold what it changes`);
      expect(error).toContain("run the same `merge-critic` again");
    } finally {
      chmodSync(ledger, 0o644);
    }
    expect((await standing(run)).publish).toContain("says work remains");
    await must(run, ["merge-critic"], payload);
    expect(documents(run)).toEqual(documents(undisturbed));
  });
});

describe("a critic record that cannot be written", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it.skipIf(isRoot).each([
    ["merge-critic", (run: Run) => mergeAnswer(run, { missingUnits: [aProposal(1)] })],
    ["waive-critic", (run: Run) => run.invoke(WAIVER)],
  ])("refuses %s, and leaves the run as it was", async (_operation, answer) => {
    const run = await settledRun();
    await must(run, WAIVER);
    const documents = () => ["critic.json", "ledger.json"].map((file) => readFileSync(join(run.out, file), "utf8"));
    const before = documents();
    const critic = join(run.out, "critic.json");
    chmodSync(critic, 0o444);
    try {
      const refused = await answer(run);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain(`cannot write ${critic}`);
    } finally {
      chmodSync(critic, 0o644);
    }
    expect(documents()).toEqual(before);
  });
});

// --- Consolidation is reported, never silent ---

describe("submit reports what consolidation absorbed", () => {
  it("names a filing of a held defect under a new fingerprint, and the record kept in its place", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    await assignUnit(run, 0);
    await assignUnit(run, 1);
    // The run holds the confirmed claim SQLI (unit 0).
    expect((await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({ coverageId: unitIdFor(0), status: "candidate", fingerprints: [SQLI] })],
      findings: [aConfirmedFinding()],
    }))).error).toBeNull();
    // A second hunter files the same sink and root cause under a new fingerprint.
    const refiled = aConfirmedFinding({ fingerprint: "api/auth:sqli-login-email" });
    const submitted = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({ coverageId: unitIdFor(1), status: "candidate", fingerprints: ["api/auth:sqli-login-email"] })],
      findings: [refiled],
    }));
    expect(submitted.error).toBeNull();
    expect(run.stdout()).toContain(`absorbed api/auth:sqli-login-email: same sink and root cause as ${SQLI}, which the run keeps in its place`);
    expect(readClaims(run.out).map((finding) => finding.fingerprint)).toEqual([SQLI]);
  });
});

// --- A reassigned unit is re-hunted under a fresh owner and still publishes ---

describe("a reassigned unit, end to end", () => {
  it("re-hunts under the minted owner and publishes with an independent ballot", async () => {
    const run = await settledRun();
    const reassignmentReasons = { [unitIdFor(0)]: "The first pass never read the admin route." };
    expect((await mergeAnswer(run, { reassignIds: [unitIdFor(0)] }, { reassignmentReasons })).error).toBeNull();

    // The catalog agent is named again; the ledger mints the fresh owner.
    expect((await run.invoke(["assign", "--unit", unitIdFor(0), "--agent", "security-hunter-agent"])).error).toBeNull();
    expect(run.stdout()).toContain(`assigned ${unitIdFor(0)} to owner security-hunter-agent--2 at wave 2`);

    const owner = "security-hunter-agent--2";
    const settled = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({
        coverageId: unitIdFor(0),
        agentId: owner,
        wave: 2,
        status: "candidate",
        fingerprints: [SQLI],
        checks: [{
          agent_id: owner,
          reviewed_paths: ["src/api/login.ts"],
          invariant: "Every request field reaches the query as a bound parameter.",
          method: "source",
          result: "The `email` field is interpolated into the query string.",
          artifact: null,
        }],
      })],
      findings: [aConfirmedFinding()],
    }));
    expect(settled.error).toBeNull();

    // The answer that sent the unit back did not judge its second hunt.
    await mergeStop(run);
    await verifyWith(run);
    // The owner `security-hunter-agent--2` resolves to its catalog agent, so the
    // run can prove the ballot came from another profile — no
    // unresolvable-hunter refusal.
    const published = await run.invoke(["publish"]);
    expect(published.error).toBeNull();
    expect(readPublished(run.out).map((finding) => finding.verdict)).toEqual(["confirmed"]);
  });
});

// --- A submit retried after a failed ledger write converges ---

describe("a submit whose ledger write fails", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  it.skipIf(isRoot)("keeps the findings, leaves the units in flight, and a retry converges", async () => {
    const run = await startRun(aRun());
    await assignUnit(run, 0);
    const payload = claimPayload(0);

    // The ledger stays readable but refuses the write: the second of the two
    // writes fails after the first landed.
    const ledger = join(run.out, "ledger.json");
    chmodSync(ledger, 0o444);
    try {
      const failed = await run.invoke(["submit"], payload);
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain(`cannot write ${ledger}`);
    } finally {
      chmodSync(ledger, 0o644);
    }
    // Findings were written FIRST, so nothing filed was lost; the unit is still
    // in flight, so the retry can still settle it.
    expect(readClaims(run.out).map((finding) => finding.fingerprint)).toEqual([SQLI]);
    expect(readLedger(run.out)[0]!.status).toBe("in_progress");

    const retried = await run.invoke(["submit"], payload);
    expect(retried.error).toBeNull();
    expect(run.stdout()).toContain("run now holds 1 finding record(s)");
    expect(run.stdout()).not.toContain("not merged");
    expect(readClaims(run.out)).toHaveLength(1);
    expect(readLedger(run.out)[0]!.status).toBe("candidate");
  });

  it("refuses a re-filed fingerprint whose record differs, before writing anything", async () => {
    const run = await startRun(aRun(), { units: nSeeds(2) });
    await assignUnit(run, 0);
    await assignUnit(run, 1);
    expect((await run.invoke(["submit"], claimPayload(0))).error).toBeNull();
    const before = ["ledger.json", "findings.json"].map((file) => readFileSync(join(run.out, file), "utf8"));

    // The conflicting submit ALSO carries a unit that would settle cleanly: the
    // refusal must come before the ledger write, not after it.
    const refiled = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({ coverageId: unitIdFor(1), reviewedPaths: ["src/api/login.ts"] })],
      findings: [aConfirmedFinding({ title: "A different title for the same defect" })],
    }));
    expect(refiled.ok).toBe(false);
    expect(refiled.error).toContain("filed findings refused");
    expect(refiled.error).toContain(`the run already holds a different record for ${SQLI}`);
    expect(refiled.error).toContain("re-file byte-identical");
    expect(["ledger.json", "findings.json"].map((file) => readFileSync(join(run.out, file), "utf8"))).toEqual(before);
    expect(readLedger(run.out).find((unit) => unit.coverage_id === unitIdFor(1))?.status).toBe("in_progress");
  });

  it("keeps one copy of a verbatim re-file, whatever its key order", async () => {
    const run = await startRun(aRun());
    await assignUnit(run, 0);
    expect((await run.invoke(["submit"], claimPayload(0))).error).toBeNull();
    const reordered = Object.fromEntries(Object.entries(aConfirmedFinding()).reverse());
    const again = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE, units: [], findings: [reordered] }));
    expect(again.error).toBeNull();
    expect(readClaims(run.out)).toHaveLength(1);
  });

  it("refuses units and findings that do not match, naming both sides, before writing anything (ADR-0203)", async () => {
    const run = await startRun(aRun());
    await assignUnit(run, 0);
    const before = ["ledger.json", "findings.json"].map((file) => readFileSync(join(run.out, file), "utf8"));
    const refused = await run.invoke(["submit"], JSON.stringify({ ...HUNTER_ENVELOPE,
      units: [aUnitResult({ coverageId: unitIdFor(0), status: "candidate", fingerprints: ["api/login:typo"] })],
      findings: [aConfirmedFinding()],
    }));
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("submit refused: its units and its findings do not match, so nothing was recorded —\n");
    expect(refused.error).toContain('units[0].fingerprints[0]: "api/login:typo" is no record this run holds');
    expect(refused.error).toContain(`findings["${SQLI}"]: no unit cites this record`);
    expect(["ledger.json", "findings.json"].map((file) => readFileSync(join(run.out, file), "utf8"))).toEqual(before);
  });
});
