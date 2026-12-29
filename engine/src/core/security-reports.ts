/**
 * Report derivation: `REPORT.md`, `FINDINGS-DETAIL.md` and
 * `NEEDS-VALIDATION.md` are rendered from validated records, never written
 * beside them.
 *
 * That is the point of this volume. Upstream derived its prose from the same
 * records but left the derivation to the orchestrator, so prose and JSON could
 * disagree — and a reader believes prose. Here the only inputs are the
 * metadata, the ledger, the critic's standing and the findings list; the output
 * is a total function of them, so `engine/tests/security/security-reports.test.ts`
 * can assert that every published fingerprint appears exactly once, that rejected
 * claims never appear as findings, and that two renders of the same run are
 * byte-identical.
 *
 * The report also ends on the handoff (ADR-0066): an audit never patches, so the
 * last section prints the disposition set `/review-and-fix` consumes and names
 * the exact command that loads it. The disposition is derived ONCE, by
 * `derivePublication`, and handed to the renderer: the report's handoff and
 * `disposition.json` come from one derivation, and a disposition that cannot
 * be derived refuses the publication instead of rendering as an error sentence.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { P, match } from "ts-pattern";
import type { LoomCommands } from "./loom-cli-command";
import type { SecurityRunMetadata } from "./security-audit-contract";
import { success, type DomainResult } from "./orchestration-contract/identity";
import { summarizeCoverage, unitsOfFingerprint, type CoverageLedger, type CoverageUnit } from "./security-coverage";
import { describeCriticStanding, replacedAnswerNote, type CriticStanding } from "./security-critic-standing";
import {
  renderDispositionHandoff,
  securityDisposition,
  type DispositionError,
  type SecurityDisposition,
} from "./security-disposition";
import {
  sortByFingerprint,
  type ConfirmedFinding,
  type EvidenceEntry,
  type NeedsValidationFinding,
  type SecurityFinding,
  type TraceStep,
} from "./security-findings";

export type ReportInput = Readonly<{
  metadata: SecurityRunMetadata;
  ledger: CoverageLedger;
  findings: readonly SecurityFinding[];
  /** Non-finding notes a hunter raised; parent bookkeeping, never a severity. */
  hardening?: readonly string[];
  /** Where the run stands with its coverage critic (ADR-0218). */
  critic: CriticStanding;
  /** The printed commands of the Loom package the handoff command runs through. */
  commands: Pick<LoomCommands, "orchestrationStart">;
  /** The decision set this publication hands off, derived once by
   *  `derivePublication` from these same findings. It carries the locator the
   *  handoff command names, so the report needs no second copy of it. */
  disposition: SecurityDisposition;
}>;

/** What the detail documents read: the run's name and its records. */
export type DetailInput = Pick<ReportInput, "metadata" | "findings">;

/** Each boundary a unit that filed the fingerprint stands on, as the ledger's
 *  `unitsOfFingerprint` answers. `unmapped` when none did. Only confirmed records
 *  and leads are printed with a boundary, and `submit` refuses either without a
 *  unit, so only a run filed before it checked prints `unmapped`. A `rejected`
 *  record may have no unit; it is printed by fingerprint alone (ADR-0203). */
const boundaryOf = (ledger: CoverageLedger, fingerprint: string): string =>
  [...new Set(unitsOfFingerprint(ledger, fingerprint).map((unit) => unit.boundary))].join(", ") || "unmapped";

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

const confirmedOf = (findings: readonly SecurityFinding[]): readonly ConfirmedFinding[] =>
  sortByFingerprint(findings.filter((finding): finding is ConfirmedFinding => finding.verdict === "confirmed"));

const needsValidationOf = (findings: readonly SecurityFinding[]): readonly NeedsValidationFinding[] =>
  sortByFingerprint(findings.filter((finding): finding is NeedsValidationFinding => finding.verdict === "needs_validation"));

const rejectedOf = (findings: readonly SecurityFinding[]): readonly SecurityFinding[] =>
  sortByFingerprint(findings.filter((finding) => finding.verdict === "rejected"));

/** A diff scope names both refs by construction (the scope is a union), so the
 *  line never has a placeholder to print. */
const scopeLine = (metadata: SecurityRunMetadata): string =>
  metadata.scope.kind === "diff"
    ? `${metadata.scope.baseRef}..${metadata.scope.headRef}`
    : `${metadata.scopePaths.length} path(s)`;

const coverageTable = (ledger: CoverageLedger): string => {
  const summary = summarizeCoverage(ledger);
  const rows = Object.entries(summary.byStatus)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `| ${status} | ${count} |`);
  return [
    `Total units: ${summary.total}`,
    "",
    "| Status | Units |",
    "|---|---|",
    ...rows,
  ].join("\n");
};

/** The lines of the incomplete-run notice; none for any other run. The token is
 *  upstream's closed vocabulary: the waiver's cause, or the cause the first
 *  deferred unit recorded (ADR-0131). Each deferral's own cause and reason are
 *  listed under "Units without a hunt result". An open run may hold a deferral
 *  that names no cause yet; it is no less a partial pass. A waived critic is
 *  named here with its reason, because the waiver may be the run's only gap, with
 *  no deferred unit to explain why it is incomplete (ADR-0218). */
const incompleteNotice = (metadata: SecurityRunMetadata, critic: CriticStanding): readonly string[] => {
  if (metadata.runStatus !== "incomplete") return [];
  const reason = metadata.incompleteReason === null ? "a deferred unit names no cause" : `\`${metadata.incompleteReason}\``;
  const waiver = critic.kind === "waived"
    ? ` The coverage critic was waived${replacedAnswerNote(critic.namedUnits)}, so no critic vouches for this coverage: ${critic.reason}`
    : "";
  return [`**Run status: incomplete — ${reason}.** This is a partial pass: the units without a hunt result are listed below and are not evidence of coverage.${waiver}`, ""];
};

const confirmedTable = (confirmed: readonly ConfirmedFinding[], ledger: CoverageLedger): string =>
  confirmed.length === 0
    ? "_No confirmed findings._"
    : [
        "| Severity | Title | Boundary | Observed result |",
        "|---|---|---|---|",
        ...confirmed.map(
          (finding) =>
            `| ${finding.severity.overall_severity} | ${cell(finding.title)} | ${cell(boundaryOf(ledger, finding.fingerprint))} | ${cell(finding.execution.observed_result)} |`,
        ),
      ].join("\n");

const confirmedSection = (finding: ConfirmedFinding, index: number): string =>
  [
    `### ${index + 1}. ${finding.title} (${finding.severity.overall_severity})`,
    "",
    `- Fingerprint: \`${finding.fingerprint}\``,
    `- Confirmed by bounded local result; confidence ${finding.confidence.score} — ${finding.confidence.reason}`,
    `- Root cause: ${finding.root_cause}`,
    `- Intended behavior: ${finding.intended_behavior}`,
    `- Attacker: ${finding.execution.attacker_perspective}`,
    `- Observed result: ${finding.execution.observed_result}`,
    `- Likelihood: ${finding.severity.likelihood.score} — ${finding.severity.likelihood.reason}`,
    `- Impact: ${finding.severity.impact.score} — ${finding.severity.impact.reason}`,
    `- Smallest effective fix: ${finding.remediation.strategy}`,
    "",
    "Trace:",
    ...finding.trace.map((step) => `- ${step.kind} ${step.file}:${step.line} (${step.scope}) — ${step.description}`),
  ].join("\n");

const needsValidationTable = (needsValidation: readonly NeedsValidationFinding[], ledger: CoverageLedger): string =>
  needsValidation.length === 0
    ? "_No unresolved leads._"
    : [
        "| Lead | Boundary | Exact blocker |",
        "|---|---|---|",
        ...needsValidation.map(
          (finding) =>
            `| ${cell(finding.title)} | ${cell(boundaryOf(ledger, finding.fingerprint))} | ${cell(finding.blockers.join("; "))} |`,
        ),
      ].join("\n");

/** A deferral's label. One a critic had reassigned was hunted before it was
 *  deferred, and its archived attempts say how often. */
const deferredAs = ({ deferral_cause: cause, attempts }: Extract<CoverageUnit, Readonly<{ status: "deferred" }>>): string => {
  const deferred = cause === undefined ? "deferred" : `deferred, \`${cause}\``;
  return attempts.length === 0 ? deferred : `hunted in ${attempts.length} earlier ${attempts.length === 1 ? "attempt" : "attempts"}, then ${deferred}`;
};

/** Why a unit ended without a hunt result, as the report labels it, or null for
 *  one that has a result or may still get one. An exclusion says whether a critic
 *  agreed with it. */
const withoutResultAs = (unit: CoverageUnit): string | null =>
  match(unit)
    .with({ status: "deferred" }, deferredAs)
    .with({ status: "out_of_scope" }, () => "out_of_scope")
    .with({ status: "not_applicable" }, ({ exclusion_confirmed_wave: wave }) =>
      `not_applicable, ${wave === undefined ? "confirmed by no critic" : `confirmed by the critic of wave ${wave}`}`)
    .with({ status: P.union("planned", "in_progress", "covered", "candidate", "blocked") }, () => null)
    .exhaustive();

const withoutResultSection = (ledger: CoverageLedger): string =>
  ledger.flatMap((unit) => {
    const label = withoutResultAs(unit);
    return label === null ? [] : [`- \`${unit.coverage_id}\` (${label}): ${unit.unresolved.join("; ")}`];
  }).join("\n") || "_None: every unit has a hunt result or may still get one._";

/** The run's identifying header lines, ending on the incomplete-run notice. */
const runHeader = (metadata: SecurityRunMetadata, critic: CriticStanding): readonly string[] => [
  `# Security audit — ${metadata.repo}`,
  "",
  `- Profile: ${metadata.profile}`,
  `- Scope: ${scopeLine(metadata)}`,
  `- Source ref: ${metadata.sourceRef.commit}${metadata.sourceRef.worktreeDirty ? " (dirty worktree — generated or modified files are not part of the reviewed revision)" : ""}`,
  `- Budget: ${metadata.budget === null ? "unset" : `${metadata.budget} agent invocations`}`,
  `- Execution policy: ${metadata.executionPolicy}`,
  `- Prior runs read: ${metadata.priorRuns.length === 0 ? "none" : metadata.priorRuns.join(", ")}`,
  `- Selected lenses: ${metadata.selectedCompanions.join(", ") || "ATTACK-CLASSES.md"}`,
  "",
  ...incompleteNotice(metadata, critic),
];

const hardeningNotes = (hardening: readonly string[] | undefined): string =>
  hardening === undefined || hardening.length === 0
    ? "_None recorded._"
    : hardening.map((note) => `- ${note}`).join("\n");

const rejectedNote = (rejected: readonly SecurityFinding[]): string =>
  rejected.length === 0
    ? ""
    : `Rejected claims (retained so a later run must bring changed evidence): ${rejected.map((finding) => `\`${finding.fingerprint}\``).join(", ")}.`;

/** `REPORT.md` — the reader-facing summary. */
export function renderReport(input: ReportInput): string {
  const { metadata, ledger, findings, critic } = input;
  const confirmed = confirmedOf(findings);
  const needsValidation = needsValidationOf(findings);
  const rejected = rejectedOf(findings);
  const summary = summarizeCoverage(ledger);

  return [
    ...runHeader(metadata, critic),
    "## Security posture",
    "",
    `${confirmed.length} confirmed, ${needsValidation.length} needing validation, ${rejected.length} rejected. ` +
      `${summary.byStatus.covered} of ${summary.total} coverage units are covered; ${summary.byStatus.deferred} deferred, ${summary.byStatus.blocked} blocked, ` +
      `${summary.byStatus.not_applicable} excluded as not applicable and never hunted.`,
    "",
    "## Confirmed findings",
    "",
    confirmedTable(confirmed, ledger),
    "",
    ...confirmed.map(confirmedSection).flatMap((section) => [section, ""]),
    "## Needs validation",
    "",
    needsValidationTable(needsValidation, ledger),
    "",
    "## Hardening notes and positive patterns",
    "",
    hardeningNotes(input.hardening),
    "",
    "## Coverage",
    "",
    coverageTable(ledger),
    "",
    `Final coverage critic: ${describeCriticStanding(critic)}.`,
    "",
    "Units without a hunt result:",
    "",
    withoutResultSection(ledger),
    "",
    rejectedNote(rejected),
    "",
    renderDispositionHandoff(input.commands, input.disposition),
  ].join("\n");
}

/** A trace as the numbered list both detail documents print. */
const traceLines = (trace: readonly TraceStep[]): readonly string[] =>
  trace.map((step) => `1. \`${step.kind}\` ${step.file}:${step.line} — ${step.scope}: ${step.description}`);

/** Evidence as the bullet list both detail documents print. */
const evidenceLines = (evidence: readonly EvidenceEntry[]): readonly string[] =>
  evidence.map((entry) => `- ${entry.file}:${entry.line} — ${entry.description}`);

const reproductionLines = (finding: ConfirmedFinding): readonly string[] => [
  "### Reproduction",
  "",
  `Attacker: ${finding.execution.attacker_perspective}`,
  "",
  "Input:",
  "",
  ...finding.execution.payloads.map((payload) => `    ${payload}`),
  "",
  "Steps:",
  "",
  ...finding.execution.instructions.map((instruction) => `1. ${instruction}`),
  "",
  `Observed result: ${finding.execution.observed_result}`,
];

const fixLines = (finding: ConfirmedFinding): readonly string[] => [
  "### Fix",
  "",
  finding.remediation.strategy,
  "",
  ...(finding.remediation.code_changes === undefined
    ? []
    : [
        "Changed files:",
        "",
        ...finding.remediation.code_changes.map(
          (change) => `- \`${change.file_name}\`\n\n\`\`\`\n${change.fixed_code}\n\`\`\``,
        ),
        "",
      ]),
];

const findingDetail = (finding: ConfirmedFinding, index: number): readonly string[] => [
  `## ${index + 1}. ${finding.title}`,
  "",
  `Fingerprint: \`${finding.fingerprint}\` — severity ${finding.severity.overall_severity}.`,
  "",
  finding.description,
  "",
  "### Trace",
  "",
  ...traceLines(finding.trace),
  "",
  "### Evidence",
  "",
  ...evidenceLines(finding.evidence),
  "",
  ...reproductionLines(finding),
  "",
  "### Conditions",
  "",
  finding.conditions.length === 0
    ? "_None beyond the demonstrated path._"
    : finding.conditions.map((condition) => `- ${condition.kind}: ${condition.description}`).join("\n"),
  "",
  ...fixLines(finding),
];

/** `FINDINGS-DETAIL.md` — full traces and reproductions for medium and above. */
export function renderFindingsDetail(input: DetailInput): string {
  const detail = confirmedOf(input.findings).filter(
    (finding) => finding.severity.overall_severity !== "informational" && finding.severity.overall_severity !== "low",
  );
  if (detail.length === 0) return `# Findings detail — ${input.metadata.repo}\n\n_No medium-or-higher confirmed finding._\n`;

  return [
    `# Findings detail — ${input.metadata.repo}`,
    "",
    ...detail.flatMap(findingDetail),
  ].join("\n");
}

/** `NEEDS-VALIDATION.md` — prioritised leads, no severity, exact blockers. */
export function renderNeedsValidation(input: DetailInput): string {
  const leads = needsValidationOf(input.findings);
  if (leads.length === 0) return `# Needs validation — ${input.metadata.repo}\n\n_No unresolved lead._\n`;

  return [
    `# Needs validation — ${input.metadata.repo}`,
    "",
    "Ordered by fingerprint. No severity is assigned: each lead is blocked on one exact fact, and the plan names how an owner resolves it without touching a live target.",
    "",
    ...leads.flatMap((finding, index) => [
      `## ${index + 1}. ${finding.title}`,
      "",
      `Fingerprint: \`${finding.fingerprint}\``,
      "",
      finding.description,
      "",
      `Claimed root cause: ${finding.claimed_root_cause}`,
      "",
      "Trace:",
      "",
      ...traceLines(finding.trace),
      "",
      "Evidence:",
      "",
      ...evidenceLines(finding.evidence),
      "",
      "Blockers:",
      "",
      ...finding.blockers.map((blocker) => `- ${blocker}`),
      "",
      "Resolution plan:",
      "",
      ...(finding.validation_plan.local === undefined ? [] : [`- Local: ${finding.validation_plan.local}`]),
      ...(finding.validation_plan.deployment === undefined ? [] : [`- Owner-observed deployment fact: ${finding.validation_plan.deployment}`]),
      "",
    ]),
  ].join("\n");
}

/** The three derived prose documents, keyed by their fixed filenames. */
export type RunDocuments = Readonly<Record<"REPORT.md" | "FINDINGS-DETAIL.md" | "NEEDS-VALIDATION.md", string>>;

/** A run's publication: its decision set and the prose that describes it, from
 *  ONE derivation of the disposition. */
export type Publication = Readonly<{ disposition: SecurityDisposition; documents: RunDocuments }>;

export type PublicationInput = Omit<ReportInput, "disposition"> & Readonly<{
  /** Where the published records live: the handoff command loads them from
   *  here, so a publication derived without it would name the working
   *  directory as the decision set's home. */
  locator: string;
}>;

/**
 * Derive a run's publication: the disposition set (`securityDisposition`, the
 * same function `disposition.json` is written from) and the three prose
 * documents that print it. INV-S6 holds by construction — the report's
 * handoff is that disposition, not a second derivation of it — and a
 * disposition that cannot be derived (a duplicate fingerprint) is a refusal the
 * caller acts on, never prose inside a report that still publishes.
 */
export function derivePublication(input: PublicationInput): DomainResult<Publication, DispositionError> {
  const { locator, ...report } = input;
  const disposition = securityDisposition({ metadata: input.metadata, locator, findings: input.findings });
  if (!disposition.ok) return disposition;
  const reportInput: ReportInput = { ...report, disposition: disposition.value };
  return success({
    disposition: disposition.value,
    documents: {
      "REPORT.md": renderReport(reportInput),
      "FINDINGS-DETAIL.md": renderFindingsDetail(reportInput),
      "NEEDS-VALIDATION.md": renderNeedsValidation(reportInput),
    },
  });
}
