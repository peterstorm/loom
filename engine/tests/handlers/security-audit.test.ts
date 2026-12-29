/**
 * The security-audit helper, driven the way an operator and an agent drive it.
 *
 * These tests cross the seam the CLI actually exposes — `helper security-audit
 * <op> --out <dir>` with a stdin payload — rather than calling the pure cores.
 * The cores are already covered by `tests/security/*`; what is at stake here is
 * the program's own invariants: a closed action set, and a run that moves only
 * through it.
 *
 * The suite is split by concern; each sibling drives the same harness
 * (`security-audit-harness.ts`, which owns the run lifecycle):
 *
 *   security-audit.test.ts                 the operation set, a full run, routing, budget, status
 *   security-audit-wire.test.ts            stdin and flag payloads, parsed rather than coerced
 *   security-audit-run-directory.test.ts   fail-closed reads, missing runs, symlinked bases
 *   security-audit-settlement.test.ts      settlement, merge-critic, reassignment, submit retry
 *   security-audit-publication.test.ts     adjudication, the disposition handoff, a closed run
 *   security-audit-evidence.test.ts        local-check receipts, --force, the nonce
 *   security-audit-run-authority.test.ts   the run directory as the subagent write guard sees it
 *   security-audit-command-contract.test.ts the command and operator guide bound to the table
 */

import { readFileSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { piRuntimeHandshakeRequired, routeConsumesStdin } from "../../src/handler-routes";
import { SECURITY_AUDIT_OPERATIONS, SECURITY_AUDIT_OPERATION_ORDER, parseSecurityAuditOperation, securityAuditOperationWrites } from "../../src/handlers/helpers/security-audit-operations";
import { SECURITY_AUDIT_LIMITS } from "../../src/core/security-audit-contract";
import type { SecurityFinding } from "../../src/core/security-findings";
import { seedCoverageUnit, sortLedger } from "../../src/core/security-coverage";
import { criticBriefId, criticRecordOf } from "../../src/core/security-critic-standing";
import { aCriticResult, aRefs, aSeed, aSignals, aUnitInEveryState, nSeeds, ok } from "../security/fixtures";
import { SOURCE, SQLI, aRun, claimPayload, isolateSubagentDir, mergeStop, publishedRun, readClaims, readLedger, readPublished, readRunMetadata, removeRuns, seedFor, startInvocation, startRun, unitIdFor, writeArtifact } from "./security-audit-harness";
import { verifyWith } from "./security-verification-harness";

beforeEach(() => { isolateSubagentDir(); });
afterEach(removeRuns);

describe("the operation set", () => {
  it("declares every operation exactly once, in order", () => {
    const declared = Object.keys(SECURITY_AUDIT_OPERATIONS).sort();
    expect(declared).toEqual([...SECURITY_AUDIT_OPERATION_ORDER].sort());
    expect(new Set(SECURITY_AUDIT_OPERATION_ORDER).size).toBe(SECURITY_AUDIT_OPERATION_ORDER.length);
  });

  it("refuses an operation it does not declare", () => {
    expect(parseSecurityAuditOperation("publish-all")).toBeNull();
    expect(parseSecurityAuditOperation(undefined)).toBeNull();
    expect(parseSecurityAuditOperation("status")).toBe("status");
  });

  it("prints its usage from the declared order, so the help and the table cannot drift", async () => {
    const refused = await aRun().invoke(["publish-all"]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(`<${SECURITY_AUDIT_OPERATION_ORDER.join("|")}>`);
  });

  // The writers and the skew-available projections are asserted once each:
  // the explicit writer list in security-audit-run-authority.test.ts, the
  // projections in security-audit-command-contract.test.ts (which also binds
  // the command's prose to them).

  it("declares nonce read-only and flags-only: it prints a binding, it never moves the run", () => {
    expect(SECURITY_AUDIT_OPERATIONS.nonce).toEqual({ input: "flags", runtimeSkew: "available", runDirectory: "reads", subagent: "read-only" });
    expect(securityAuditOperationWrites("nonce")).toBe(false);
    expect(routeConsumesStdin("helper", "security-audit", ["nonce"])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "security-audit", ["nonce"])).toBe(false);
    // In the order a run performs it: after the unit is assigned, before it settles.
    expect(SECURITY_AUDIT_OPERATION_ORDER.indexOf("nonce")).toBe(SECURITY_AUDIT_OPERATION_ORDER.indexOf("assign") + 1);
  });
});

describe("a full run", () => {
  it("start → assign → submit → merge-critic → verify → findings → publish", async () => {
    const run = aRun();

    const started = await run.invoke(
      ["start", "--repo", run.out, "--source", SOURCE, "--profile", "standard", "--budget", "12"],
      JSON.stringify({ units: [seedFor(0)], signals: aSignals({ languages: ["typescript"], servesHttp: true }) }),
    );
    expect(started.error).toBeNull();

    const metadata = readRunMetadata(run.out);
    expect(metadata.profile).toBe("standard");
    expect(metadata.sourceRef).toEqual({ commit: SOURCE, worktreeDirty: false });
    expect(metadata.scopePaths).toEqual(["src/subsystem-0/entry.ts"]);
    expect(metadata.selectedCompanions.length).toBeGreaterThan(0);
    expect(readLedger(run.out)[0].status).toBe("planned");

    expect((await run.invoke(["assign", "--unit", unitIdFor(0), "--agent", "security-hunter-agent", "--wave", "1"])).error).toBeNull();
    const assigned = readLedger(run.out)[0];
    expect(assigned.status).toBe("in_progress");
    expect(assigned.agent_id).toBe("security-hunter-agent");

    const submitted = await run.invoke(["submit"], claimPayload(0));
    expect(submitted.error).toBeNull();
    expect(readLedger(run.out)[0].status).toBe("candidate");
    expect(readClaims(run.out)).toHaveLength(1);

    // Before any ballot, the confirmed claim is a publication blocker.
    const blocked = await run.invoke(["publish"]);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("no verification verdict");

    await mergeStop(run);
    await verifyWith(run);

    const findings = await run.invoke(["findings", "--json"]);
    expect(findings.error).toBeNull();
    const rendered = JSON.parse(run.stdout()) as { findings: SecurityFinding[]; publicationBlockers: string[] };
    expect(rendered.publicationBlockers).toEqual([]);
    expect(rendered.findings.map((finding) => finding.verdict)).toEqual(["confirmed"]);

    const published = await run.invoke(["publish"]);
    expect(published.error).toBeNull();
    expect(readPublished(run.out)).toHaveLength(1);
    expect(readRunMetadata(run.out).runStatus).toBe("complete");
    const written = readdirSync(run.out).sort();
    expect(written).toEqual([
      "FINDINGS-DETAIL.md",
      "NEEDS-VALIDATION.md",
      "REPORT.md",
      "critic.json",
      "findings.json",
      "ledger.json",
      "lenses.json",
      "run.json",
      "security-findings.json",
      "verdicts.json",
      "verification-runs",
    ]);
    expect(readFileSync(join(run.out, "REPORT.md"), "utf8")).toContain(SQLI);
  });

  it("refuses to restart a run directory unless forced", async () => {
    const run = aRun();
    const { args, stdin } = startInvocation(run);
    expect((await run.invoke(args, stdin)).error).toBeNull();
    const second = await run.invoke(args, stdin);
    expect(second.ok).toBe(false);
    expect(second.error).toContain("--force");
    expect((await run.invoke([...args, "--force"], stdin)).error).toBeNull();
  });
});

describe("budget", () => {
  it("refuses a budget below what the wave needs", async () => {
    const run = aRun();
    const tooSmall = await run.invoke(
      ["start", "--repo", run.out, "--source", SOURCE, "--budget", "1"],
      JSON.stringify({ units: nSeeds(SECURITY_AUDIT_LIMITS.units > 4 ? 4 : 2), signals: aSignals() }),
    );
    expect(tooSmall.ok).toBe(false);
    expect(tooSmall.error ?? "").toContain("budget");
  });

  it("refuses a non-positive budget", async () => {
    const run = aRun();
    const bad = await run.invoke(["start", "--repo", run.out, "--source", SOURCE, "--budget", "0"], JSON.stringify({ units: [seedFor(0)] }));
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("positive integer");
  });
});

describe("routing", () => {
  it("declares its traits per operation, so a flags-only op never reads stdin", () => {
    // A helper that reads stdin for a flags-only operation hangs until the
    // parent's pipe closes; `routeConsumesStdin` is the one place that decides.
    expect(routeConsumesStdin("helper", "security-audit", ["status", "--out", "/tmp/x"])).toBe(false);
    expect(routeConsumesStdin("helper", "security-audit", ["findings"])).toBe(false);
    expect(routeConsumesStdin("helper", "security-audit", ["submit"])).toBe(true);
    expect(routeConsumesStdin("helper", "security-audit", ["merge-critic"])).toBe(true);
    // A mutating op must not run against a skewed Pi runtime; the read-only
    // projections must, so a run stays diagnosable while recovering.
    expect(piRuntimeHandshakeRequired("helper", "security-audit", ["status"])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "security-audit", ["findings"])).toBe(false);
    expect(piRuntimeHandshakeRequired("helper", "security-audit", ["publish"])).toBe(true);
    expect(piRuntimeHandshakeRequired("helper", "security-audit", ["start"])).toBe(true);
  });

  it("is reachable through cli.ts as `helper security-audit`", async () => {
    const run = await startRun(aRun());
    const cli = join(resolve(__dirname, "../.."), "src", "cli.ts");
    // `bun`, not `node`: the engine imports extensionless TypeScript.
    const result = spawnSync("bun", [cli, "helper", "security-audit", "status", "--out", run.out], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"],
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("coverage:");
  });
});

describe("status derives the run's status from the ledger and the critic's answer", () => {
  it("reports a settled, deferred run as incomplete although run.json still says in_progress", async () => {
    const run = await startRun(aRun());
    expect((await run.invoke(["defer", "--cause", "critic_budget_exhausted", "--reason", "critic_budget_exhausted"])).error).toBeNull();
    await mergeStop(run);
    // `run.json` is only rewritten by start and publish, so its copy is stale.
    expect(readRunMetadata(run.out).runStatus).toBe("in_progress");

    expect((await run.invoke(["status", "--json"])).error).toBeNull();
    const report = JSON.parse(run.stdout()) as { runStatus: string; incompleteReason: string | null };
    expect(report.runStatus).toBe("incomplete");
    expect(report.incompleteReason).toBe("critic_budget_exhausted");
  });

  it("reports a published run as it was committed, though a rule added since would hold an open run back (ADR-0203)", async () => {
    // A run published before exclusions needed a critic: complete, one of its
    // units excluded on its seeder's word alone.
    const run = await publishedRun();
    const [hunted] = readLedger(run.out);
    const excluded = ok(seedCoverageUnit(aSeed({ refs: aRefs({ subsystem: "worker" }), status: "not_applicable", unresolved: ["no browser surface"] })));
    writeArtifact(run, "ledger.json", JSON.stringify(sortLedger([hunted, excluded])));
    const printed = async (...args: readonly string[]): Promise<string> => {
      expect((await run.invoke(args)).error).toBeNull();
      return run.stdout();
    };
    const FACT = `coverage ledger still has not_applicable units no critic confirmed: ${excluded.coverage_id}`;
    const committed = { publicationBlockers: [], publicationDisclosures: [FACT] };
    expect(JSON.parse(await printed("status", "--json")))
      .toMatchObject({ runStatus: "complete", incompleteReason: null, coverage: { settled: true, complete: true }, ...committed });
    expect(JSON.parse(await printed("findings", "--json"))).toMatchObject(committed);
    // A fact, and nothing a published run would refuse to do about it.
    expect(await printed("status")).toContain(`\npublication: published\n  - ${FACT}\n`);
    expect((await printed("findings")).trimEnd().endsWith(`\n## Not supported by the run's records today\n- ${FACT}`)).toBe(true);
    const again = await run.invoke(["publish"]);
    expect(again.error).toBe([
      `publish refused: run ${readRunMetadata(run.out).runId} is already published. A published run is not re-opened; start a new run with \`start --force\`. ` +
        "Its committed records stand, but cannot be published again:",
      `  - ${FACT}`,
    ].join("\n"));

    // The same ledger under an open run is still in progress, and is told what to do.
    writeArtifact(run, "run.json", JSON.stringify({ ...readRunMetadata(run.out), published: false }));
    const blocked = [expect.stringContaining(`${FACT} — merge a critic result`)];
    expect(JSON.parse(await printed("status", "--json")))
      .toMatchObject({ runStatus: "in_progress", coverage: { settled: false, complete: false }, publicationBlockers: blocked, publicationDisclosures: [] });
    expect(await printed("status")).toContain(`\npublication: blocked\n  - ${FACT} — merge`);
    expect(await printed("findings")).toContain(`\n## Publication blockers\n- ${FACT} — merge`);
    expect((await run.invoke(["publish"])).error).toContain(`publish refused:\n  - ${FACT} — merge`);
  }, 30_000);

  it("keeps a run published before critics were recorded as it was, and discloses that no answer was merged (ADR-0218)", async () => {
    const run = await publishedRun();
    rmSync(join(run.out, "critic.json"));
    const FACT = "no coverage critic's answer was merged";
    expect((await run.invoke(["status", "--json"])).error).toBeNull();
    expect(JSON.parse(run.stdout())).toMatchObject({
      runStatus: "complete", coverage: { complete: true }, critic: { kind: "never-merged" }, publicationBlockers: [], publicationDisclosures: [FACT],
    });
    expect((await run.invoke(["status"])).error).toBeNull();
    expect(run.stdout()).toContain("\ncritic: no answer was merged\n");
    expect(run.stdout().trimEnd().endsWith(`\npublication: published\n  - ${FACT}`)).toBe(true);
    expect((await run.invoke(["publish"])).error).toContain(`cannot be published again:\n  - ${FACT}`);
    // The same run still open is blocked, and told both ways on.
    writeArtifact(run, "run.json", JSON.stringify({ ...readRunMetadata(run.out), published: false }));
    expect((await run.invoke(["status"])).error).toBeNull();
    expect(run.stdout()).toMatch(new RegExp(`\npublication: blocked\n  - ${FACT} — .*\`merge-critic\`.*\`waive-critic `));
  });

  it("answers `status` and `publish` alike for a unit in any state: ready is published, a blocker is refused in the same words", async () => {
    const run = await startRun(aRun());
    const open = readRunMetadata(run.out);
    const ready: string[] = [];
    for (const [state, unit] of Object.entries(aUnitInEveryState())) {
      writeArtifact(run, "ledger.json", JSON.stringify([unit]));
      // The critic judged this very ledger and found no work left: only the unit's state varies.
      writeArtifact(run, "critic.json", JSON.stringify(ok(criticRecordOf(open.runId, [unit], aCriticResult({ brief: criticBriefId(open.runId, [unit]) })))));
      writeArtifact(run, "run.json", JSON.stringify(open));
      expect((await run.invoke(["status", "--json"])).error, state).toBeNull();
      const { publicationBlockers, runStatus, incompleteReason } = JSON.parse(run.stdout());
      const published = await run.invoke(["publish"]);
      expect(published.error, state).toBe(
        publicationBlockers.length === 0 ? null : ["publish refused:", ...publicationBlockers.map((blocker: string) => `  - ${blocker}`)].join("\n"),
      );
      if (!published.ok) continue;
      ready.push(state);
      expect(readRunMetadata(run.out), state).toMatchObject({ published: true, runStatus, incompleteReason });
      const complete = incompleteReason === null;
      expect(run.stdout(), state).toContain(`\ncoverage ${complete ? "complete" : `incomplete (${incompleteReason})`}`);
      expect(run.stdout().includes("An incomplete run reports its gaps"), state).toBe(!complete);
    }
    expect(ready).toEqual(["covered", "candidate", "deferred", "deferred, a token among its reasons", "out_of_scope", "not_applicable, confirmed"]);
  }, 30_000);

  it("still reports and publishes a stored run whose unit excludes its own ordinary block (ADR-0203)", async () => {
    const run = await startRun(aRun());
    const { covered } = aUnitInEveryState();
    const excluded_blocks = [{ block: covered!.ordinary_attack_class_block, reason: "no interpreter" }];
    writeArtifact(run, "ledger.json", JSON.stringify([{ ...covered, excluded_blocks }]));
    await mergeStop(run);
    expect((await run.invoke(["status"])).error).toBeNull();
    expect(run.stdout()).toContain("\npublication: ready");
    expect((await run.invoke(["publish"])).error).toBeNull();
    expect(readFileSync(join(run.out, "REPORT.md"), "utf8")).toContain("1 of 1 coverage units are covered");
    expect((await run.invoke(["findings"])).error).toBeNull();
    expect(readLedger(run.out)[0]).toMatchObject({ excluded_blocks });
  });

  it("prints an open run that nothing holds back as ready, and its findings with the status its ledger has now", async () => {
    const run = await startRun(aRun());
    expect((await run.invoke(["defer", "--cause", "critic_budget_exhausted", "--reason", "out of budget"])).error).toBeNull();
    await mergeStop(run);
    expect((await run.invoke(["status"])).error).toBeNull();
    expect(run.stdout()).toContain("\npublication: ready");
    expect((await run.invoke(["findings"])).error).toBeNull();
    expect(run.stdout()).toContain("**Run status: incomplete — `critic_budget_exhausted`.**");
    expect(run.stdout()).not.toContain("## Publication blockers");
    expect((await run.invoke(["publish"])).error).toBeNull();
    expect((await run.invoke(["status"])).error).toBeNull();
    expect(run.stdout().trimEnd().endsWith("\npublication: published")).toBe(true);
    // Its records still support it, so publishing them again changes nothing.
    expect((await run.invoke(["publish"])).error).toBeNull();
  });

  it("reports an unset budget and an empty run without inventing numbers", async () => {
    const run = await startRun(aRun());
    const status = await run.invoke(["status", "--json"]);
    expect(status.ok).toBe(true);
    const report = JSON.parse(run.stdout()) as Record<string, unknown>;
    expect(report.publicationBlockers).toEqual([
      "coverage ledger still has planned, in-progress or blocked units",
      expect.stringContaining("no coverage critic's answer was merged — "),
    ]);
    expect((report.findings as { records: number }).records).toBe(0);
    expect((report.coverage as { complete: boolean }).complete).toBe(false);
  });
});
