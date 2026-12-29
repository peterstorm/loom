/**
 * Report derivation properties. The reports are the part a human believes, so
 * the tests are about agreement between prose and records:
 *
 *   INV-S6  every published record appears in the derived prose exactly where
 *           its verdict says, and never where it does not;
 *   INV-S6b the same records always render byte-identical prose;
 *   INV-S4b no `needs_validation` lead is rendered with a severity.
 */

import { describe, expect, it } from "vitest";
import { loomCommandsAt } from "../fixtures/loom-package-root";
import { parseSecurityFindings, type SecurityFinding } from "../../src/core/security-findings";
import {
  assignUnits,
  coverageSettled,
  deferPlannedUnits,
  mergeCritic,
  recordUnitResult,
  seedCoverageUnit,
  unitsOfFingerprint,
  type CoverageLedger,
  type CoverageUnit,
} from "../../src/core/security-coverage";
import type { CriticStanding } from "../../src/core/security-critic-standing";
import { securityDisposition } from "../../src/core/security-disposition";
import { reportedStatusOf, runStateOf } from "../../src/core/security-run-report";
import { HUNTER_AGENT as HUNTER, STOPPED, aCommitId, aCriticResult, aRefs, aRunMetadata, aSeed, ok } from "./fixtures";
import {
  derivePublication,
  renderFindingsDetail,
  renderNeedsValidation,
  type PublicationInput,
} from "../../src/core/security-reports";

/** One fixture package root for every publication this file derives. */
const COMMANDS = loomCommandsAt("/loom");

const CONFIRMED = {
  verdict: "confirmed",
  fingerprint: "authz:1",
  title: "Report export skips the tenant predicate",
  description: "The export query filters on the path id only, so a foreign tenant id exports another tenant's rows.",
  root_cause: "the export handler builds its predicate from the path parameter alone",
  intended_behavior: "every read of a report is scoped to the caller's tenant",
  trace: [
    { kind: "entrypoint", file: "src/reports/export.ts", line: 12, scope: "exportReport", description: "path id reaches the query" },
    { kind: "sink", file: "src/reports/query.ts", line: 44, scope: "selectById", description: "no tenant predicate is added" },
  ],
  evidence: [{ file: "src/reports/query.ts", line: 44, description: "predicate is id-only" }],
  conditions: [{ kind: "authorization_role", description: "any authenticated tenant user" }],
  execution: {
    attacker_perspective: "an authenticated user of tenant B",
    payloads: ["GET /reports/<tenant-A-id>/export"],
    instructions: ["authenticate as tenant B", "request tenant A's report id"],
    observed_result: "tenant A's rows are returned in the CSV",
  },
  remediation: { strategy: "add the tenant predicate to the export query" },
  severity: {
    likelihood: { score: "high", reason: "no privileged setup is needed" },
    impact: { score: "high", reason: "cross-tenant disclosure of report data" },
    overall_severity: "high",
  },
  confidence: { score: "high", reason: "the query text and the response are both observed" },
} as const;

const NEEDS_VALIDATION = {
  verdict: "needs_validation",
  fingerprint: "ssrf:1",
  title: "Webhook target may be re-resolved after validation",
  description: "Validation resolves the hostname, then the client resolves it again at connect time.",
  claimed_root_cause: "the validated address is not pinned for the request",
  trace: [
    { kind: "entrypoint", file: "src/webhooks/send.ts", line: 20, scope: "sendWebhook", description: "url comes from tenant config" },
  ],
  evidence: [{ file: "src/webhooks/validate.ts", line: 8, description: "only the first resolution is checked" }],
  blockers: ["the HTTP client's resolver is not exercised by any local test"],
  validation_plan: { local: "run a local resolver double that answers differently on the second lookup" },
} as const;

const REJECTED = {
  verdict: "rejected",
  fingerprint: "xss:1",
  title: "Report title is reflected unescaped",
  description: "The title is escaped by the template engine.",
  claimed_root_cause: "raw interpolation",
  reason: "the rendering path escapes by default and the observed page shows the entity",
  trace: [
    { kind: "sink", file: "src/reports/view.tsx", line: 9, scope: "ReportTitle", description: "the title is escaped by the template" },
  ],
  evidence: [{ file: "src/reports/view.tsx", line: 9, description: "escaped by the template" }],
} as const;

const parse = (document: unknown): readonly SecurityFinding[] => ok(parseSecurityFindings(document));

const metadata = aRunMetadata({
  runId: "audit-2026-11-07",
  target: "example/app",
  repo: "example/app",
  scope: { kind: "diff", paths: ["src/reports/export.ts", "src/reports/query.ts", "src/webhooks/send.ts"], baseRef: aCommitId("0".repeat(40)), headRef: aCommitId("1".repeat(40)) },
  scopePaths: ["src/reports/export.ts", "src/reports/query.ts", "src/webhooks/send.ts"],
  sourceRef: { commit: "1".repeat(40), worktreeDirty: false },
  budget: 24,
  selectedCompanions: ["ATTACK-CLASSES.md", "DATA-ISOLATION-AND-LIFECYCLE.md"],
});

const deferReason = "budget_cannot_reserve_critics_and_validation";

/** One unit, planned until a test settles it. */
const planned = (): CoverageLedger => [ok(seedCoverageUnit({
  refs: aRefs({ surface: "http:GET /reports/:id/export", boundary: "tenant isolation", subsystem: "reporting", attack_class: "access-control" }),
  starting_paths: ["src/reports/export.ts"],
  ordinary_attack_class_block: "ATTACK-CLASSES.md#access-control",
  selected_companion_blocks: ["DATA-ISOLATION-AND-LIFECYCLE.md#tenant-and-object-isolation-attack-classes"],
  excluded_blocks: [],
  prior: null,
}))];

const ledger = (): CoverageLedger => {
  const [unit] = planned();
  const assigned = ok(assignUnits([unit!], [{ coverageId: unit!.coverage_id, agentId: HUNTER, wave: 1 }]));
  return ok(recordUnitResult(assigned.ledger, {
    coverageId: unit!.coverage_id,
    wave: 1,
    agentId: HUNTER,
    status: "candidate",
    reviewedPaths: ["src/reports/export.ts"],
    checks: [{ agent_id: HUNTER, reviewed_paths: ["src/reports/export.ts"], invariant: "tenant predicate present", method: "source", result: "absent", artifact: null }],
    fingerprints: ["authz:1"],
  }));
};

/** The run's publication, through the one derivation. Its critic found no work
 *  left unless a test says otherwise. */
type Published = Omit<PublicationInput, "locator" | "commands" | "critic"> & Partial<Pick<PublicationInput, "critic">>;
const statusOf = (ledger: CoverageLedger, critic: CriticStanding) => reportedStatusOf(runStateOf(ledger, critic));
const publicationOf = (input: Published) => derivePublication({ critic: STOPPED, ...input, locator: "/out", commands: COMMANDS });
const documentsOf = (input: Published) => ok(publicationOf(input)).documents;
const reportOf = (input: Published): string => documentsOf(input)["REPORT.md"];

describe("report derivation", () => {
  it("renders every published record exactly where its verdict says (INV-S6)", () => {
    const findings = parse([CONFIRMED, NEEDS_VALIDATION, REJECTED]);
    const documents = documentsOf({ metadata, ledger: ledger(), findings });

    const report = documents["REPORT.md"];
    expect(report.match(/authz:1/g)?.length).toBe(1);
    expect(report).toContain("Report export skips the tenant predicate");
    expect(report).toContain("Webhook target may be re-resolved after validation");
    expect(report).toContain("xss:1");
    // The rejected claim is retained as a fingerprint, never as a finding row.
    expect(report).toContain("Rejected claims");
    expect(report).not.toContain("Report title is reflected unescaped");

    const needsValidation = documents["NEEDS-VALIDATION.md"];
    expect(needsValidation).toContain("ssrf:1");
    expect(needsValidation).not.toContain("authz:1");
    expect(needsValidation).not.toContain("xss:1");

    const detail = documents["FINDINGS-DETAIL.md"];
    expect(detail).toContain("authz:1");
    expect(detail).not.toContain("ssrf:1");
  });

  it("gives a needs_validation lead no severity anywhere (INV-S4b)", () => {
    const findings = parse([NEEDS_VALIDATION]);
    const needsValidation = renderNeedsValidation({ metadata, findings });
    expect(needsValidation).not.toMatch(/\b(critical|high|medium|low)\b/i);
    expect(needsValidation).not.toContain("Severity:");
    expect(needsValidation).toContain("Blockers:");
  });

  it("is byte-identical for identical records (INV-S6b)", () => {
    const findings = parse([CONFIRMED, NEEDS_VALIDATION, REJECTED]);
    const first = publicationOf({ metadata, ledger: ledger(), findings });
    const second = publicationOf({ metadata, ledger: ledger(), findings });
    expect(first).toEqual(second);
  });

  it("discloses an incomplete run instead of claiming coverage", () => {
    const deferred = ok(deferPlannedUnits(ledger(), { cause: deferReason, reason: "the budget ran out" }));
    expect(coverageSettled(deferred)).toBe(true);
    const report = reportOf({
      metadata: { ...metadata, runStatus: "incomplete", incompleteReason: deferReason },
      ledger: deferred,
      findings: [],
    });
    expect(report).toContain("Run status: incomplete");
    expect(report).toContain("This is a partial pass: the units without a hunt result are listed below and are not evidence of coverage.");
    expect(report).toContain(deferReason);
    expect(report).toContain("deferred");
  });

  it("names the recorded cause, and lists each deferral's cause beside its reason (ADR-0131)", () => {
    const render = (deferred: CoverageLedger) =>
      reportOf({ metadata: { ...metadata, ...statusOf(deferred, STOPPED) }, ledger: deferred, findings: [] });
    const recorded = render(ok(deferPlannedUnits(planned(), { cause: deferReason, reason: "the export endpoint was unreachable" })));
    expect(recorded).toContain(`\`${deferReason}\`.**`);
    expect(recorded).toContain(`(deferred, \`${deferReason}\`): the export endpoint was unreachable`);
    expect(recorded).not.toContain("inferred");
  });

  it("still says a run is a partial pass while a deferred unit names no cause (ADR-0131)", () => {
    const uncaused = [ok(seedCoverageUnit(aSeed({ status: "deferred", unresolved: ["the export endpoint was unreachable"] })))];
    expect(reportOf({ metadata: { ...metadata, ...statusOf(uncaused, STOPPED) }, ledger: uncaused, findings: [] }))
      .toContain("**Run status: incomplete — a deferred unit names no cause.** This is a partial pass:");
    // A complete run has no such notice: its posture follows the header.
    expect(reportOf({ metadata: aRunMetadata({ runStatus: "complete" }), ledger: ledger(), findings: [] }))
      .toMatch(/\n- Selected lenses: [^\n]*\n\n## Security posture\n/);
  });

  it("says where the run stands with its critic, and names a waiver with its reason beside the run status (ADR-0218)", () => {
    const settled = ledger();
    const lineOf = (critic: CriticStanding): string | undefined =>
      reportOf({ metadata, ledger: settled, findings: [], critic }).split("\n").find((line) => line.startsWith("Final coverage critic: "));
    expect(lineOf(STOPPED)).toBe("Final coverage critic: reported no remaining work.");
    expect(lineOf({ kind: "never-merged" })).toBe("Final coverage critic: no answer was merged.");

    const waived = { kind: "waived", cause: "critic_budget_exhausted", reason: "the budget ended with the last hunt", namedUnits: [] } as const;
    const notice = "The coverage critic was waived, so no critic vouches for this coverage: the budget ended with the last hunt";
    const report = reportOf({ metadata: { ...metadata, ...statusOf(settled, waived) }, ledger: settled, findings: [], critic: waived });
    expect(report).toContain("**Run status: incomplete — `critic_budget_exhausted`.**");
    expect(report).toContain(notice);
    expect(lineOf(waived)).toBe("Final coverage critic: waived (`critic_budget_exhausted`) — the budget ended with the last hunt.");
    // A waiver never hides that a critic had asked for work.
    const replacing = { ...waived, namedUnits: ["a", "b"] };
    expect(reportOf({ metadata: { ...metadata, ...statusOf(settled, replacing) }, ledger: settled, findings: [], critic: replacing }))
      .toContain("The coverage critic was waived, replacing an answer that named remaining work (a, b), so no critic vouches for this coverage: the budget");
    // Only a waiver is announced as one: a deferral's partial pass does not mention it.
    const deferred = ok(deferPlannedUnits(planned(), { cause: deferReason, reason: "out of budget" }));
    expect(reportOf({ metadata: { ...metadata, ...statusOf(deferred, STOPPED) }, ledger: deferred, findings: [] })).not.toContain("was waived");
  });

  it("says a deferred unit was hunted when a critic had sent it back, and how often", () => {
    /** The run after one more hunt of its unit, reassigned again by a critic. */
    const huntedAgain = (run: CoverageLedger, wave: number): CoverageLedger => {
      const id = run[0]!.coverage_id;
      const { ledger: inFlight, assigned } = ok(assignUnits(run, [{ coverageId: id, agentId: HUNTER }]));
      const agentId = assigned[0]!.ownerId;
      const settled = ok(recordUnitResult(inFlight, {
        coverageId: id, wave, agentId, status: "covered", reviewedPaths: ["src/reports/export.ts"],
        checks: [{ agent_id: agentId, reviewed_paths: ["src/reports/export.ts"], invariant: "tenant predicate present", method: "source", result: "present", artifact: null }],
      }));
      return ok(mergeCritic(settled, aCriticResult({ reassignIds: [id] }), { wave, reassignmentReasons: { [id]: "the sink was never read" } })).ledger;
    };
    const line = (run: CoverageLedger): string =>
      reportOf({ metadata, ledger: ok(deferPlannedUnits(run, { cause: deferReason, reason: "out of budget" })), findings: [] })
        .split("Units without a hunt result:\n\n")[1]!.split("\n")[0]!;
    const once = huntedAgain(planned(), 1);
    const id = once[0]!.coverage_id;
    expect(line(planned())).toBe(`- \`${id}\` (deferred, \`${deferReason}\`): out of budget`);
    expect(line(once)).toBe(`- \`${id}\` (hunted in 1 earlier attempt, then deferred, \`${deferReason}\`): out of budget`);
    expect(line(huntedAgain(once, 2))).toBe(`- \`${id}\` (hunted in 2 earlier attempts, then deferred, \`${deferReason}\`): out of budget`);
  });

  it("lists every unit without a hunt result with who settled it, and counts the exclusions in the posture (ADR-0203)", () => {
    const [hunted] = ledger();
    const start = (subsystem: string, status: "not_applicable" | "out_of_scope" | "planned", reason: string) =>
      ok(seedCoverageUnit(aSeed({ refs: aRefs({ subsystem }), status, unresolved: status === "planned" ? [] : [reason] })));
    const [agreed, unasked, outside, waiting] = [
      start("a", "not_applicable", "no browser surface"), start("b", "not_applicable", "no queue"),
      start("c", "out_of_scope", "vendored code"), start("d", "planned", ""),
    ];
    const confirmed = ok(mergeCritic([agreed], aCriticResult({ confirmedExclusions: [agreed.coverage_id] }), { wave: 3, reassignmentReasons: {} })).ledger;
    const report = reportOf({ metadata, ledger: [...confirmed, unasked, outside, waiting, hunted!], findings: [] });
    expect(report).toContain([
      "Units without a hunt result:",
      "",
      `- \`${agreed.coverage_id}\` (not_applicable, confirmed by the critic of wave 3): no browser surface`,
      `- \`${unasked.coverage_id}\` (not_applicable, confirmed by no critic): no queue`,
      `- \`${outside.coverage_id}\` (out_of_scope): vendored code`,
      "",
    ].join("\n"));
    expect(report).toContain("0 deferred, 0 blocked, 2 excluded as not applicable and never hunted.");
    // An older deferral that recorded no cause is listed by its status alone.
    const uncaused = ok(seedCoverageUnit(aSeed({ status: "deferred", unresolved: ["out of time"] })));
    expect(reportOf({ metadata, ledger: [uncaused], findings: [] })).toContain(`(deferred): out of time`);
    expect(reportOf({ metadata, ledger: ledger(), findings: [] })).toContain("Units without a hunt result:\n\n_None: every unit has a hunt result or may still get one._");
  });

  it("prints a diff scope by its two commits", () => {
    expect(reportOf({ metadata, ledger: ledger(), findings: [] })).toContain(`- Scope: ${"0".repeat(40)}..${"1".repeat(40)}`);
  });

  it("renders the positive case without inventing findings", () => {
    const settledLedger = ok(deferPlannedUnits(ledger(), { cause: "validation_budget_exhausted", reason: "no_remaining_work" }));
    const report = reportOf({ metadata, ledger: settledLedger, findings: [], hardening: ["Parameterized queries are used throughout the export path."] });
    expect(report).toContain("0 confirmed, 0 needing validation, 0 rejected");
    expect(report).toContain("Parameterized queries are used throughout the export path.");
    expect(renderFindingsDetail({ metadata, findings: [] })).toContain("No medium-or-higher confirmed finding");
    expect(renderNeedsValidation({ metadata, findings: [] })).toContain("No unresolved lead");
  });
});

describe("one derivation of the disposition (INV-S6)", () => {
  it("hands the report the very disposition disposition.json is derived from", () => {
    const findings = parse([CONFIRMED, NEEDS_VALIDATION, REJECTED]);
    const publication = ok(publicationOf({ metadata, ledger: ledger(), findings }));
    expect(publication.disposition).toEqual(ok(securityDisposition({ metadata, locator: "/out", findings })));
    expect(publication.documents["REPORT.md"]).toContain(`Decision set: disposition.json (${publication.disposition.source.resultDigest}).`);
  });

  it("refuses the publication when the disposition cannot be derived, rather than rendering the error as prose", () => {
    // Two records under one fingerprint (two parsed documents concatenated)
    // give one origin two decisions: no report is produced at all.
    const twice = [...parse([CONFIRMED]), ...parse([CONFIRMED])];
    const refused = publicationOf({ metadata, ledger: ledger(), findings: twice });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.error.message).toContain("duplicate fingerprint authz:1");
  });
});

describe("fingerprint ownership survives a reassignment", () => {
  /** The candidate unit of `ledger()`, reassigned by a critic: its filing moves
   *  into an archived attempt and the live list is cleared. */
  const reassigned = (): CoverageLedger => {
    const settled = ledger();
    const [unit] = settled;
    return ok(mergeCritic(settled, aCriticResult({ reassignIds: [unit!.coverage_id] }), {
      wave: 1,
      reassignmentReasons: { [unit!.coverage_id]: "the tenant predicate needs a second look" },
    })).ledger;
  };

  it("finds the unit that filed a fingerprint in an archived attempt", () => {
    const after = reassigned();
    expect(after[0]!.result_fingerprints).toEqual([]);
    expect(unitsOfFingerprint(after, "authz:1")).toEqual([after[0]]);
    expect(unitsOfFingerprint(after, "never:filed")).toEqual([]);
  });

  it("names every boundary the record's units stand on, each once, and unmapped when it has no unit", () => {
    const [unit] = ledger();
    // Three units cite one record: two of them on one boundary.
    const at = (surface: string, boundary: string): CoverageUnit => ({ ...unit!, surface, boundary });
    const row = (units: CoverageLedger) => reportOf({ metadata, ledger: units, findings: parse([CONFIRMED]) });
    expect(row([unit!, at("queue", "worker"), at("cron", "worker")])).toContain("| tenant isolation, worker |");
    // A record filed before `submit` asked for its unit (ADR-0203).
    expect(row(planned())).toContain("| unmapped |");
  });

  it("keeps the finding's boundary in the report instead of printing it unmapped", () => {
    const report = reportOf({ metadata, ledger: reassigned(), findings: parse([CONFIRMED]) });
    expect(report).toContain("| high | Report export skips the tenant predicate | tenant isolation |");
    expect(report).not.toContain("unmapped");
  });
});
