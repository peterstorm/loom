/**
 * The brief's section on the Findings its dispatch is for (ADR-0176): each
 * Finding the operator last reopened the Task for that still asks for a fix
 * (`reopenedFindings`), as its reviewer reported it. Pure.
 */

import { match } from "ts-pattern";
import { advisoryPlace } from "./advisory-lines";
import { reopenedFindingName } from "./reopening-findings";
import { citationText } from "./review-citation";
import type { FindingBasis, FindingBasisV6, ReviewCitation, ReviewerEvidence, ReviewerEvidenceV6 } from "./reviewer-contract";
import type { Finding } from "../types";

/** What a Finding points at: its reviewer's own words, or from reviewer protocol 6 a typed citation (ADR-0180). */
const referenceText = (reference: string | ReviewCitation): string => typeof reference === "string" ? reference : citationText(reference);

const executionLine = (execution: Extract<ReviewerEvidence, { kind: "reproduction" }>["execution"]): string =>
  match(execution)
    .with("reviewer-reported", () => "Executed: yes, as the reviewer reports")
    .with("not-executed", () => "Executed: no, so what was observed is a prediction")
    .exhaustive();

const evidenceLines = (evidence: ReviewerEvidence | ReviewerEvidenceV6): readonly string[] =>
  match(evidence)
    .with({ kind: "reproduction" }, ({ execution, setup, input }) => [executionLine(execution), `Setup: ${setup}`, `Input: ${input}`])
    .with({ kind: "execution-trace" }, ({ preconditions, steps }) => [`Preconditions: ${preconditions.join("; ")}`, `Steps: ${steps.join("; ")}`])
    .exhaustive();

const basisLines = ({ evidence, violatedContract, consequence, truthConfidence, severityRationale }: FindingBasis | FindingBasisV6): readonly string[] => [
  ...evidenceLines(evidence),
  `Observed: ${evidence.observed}`,
  `Expected: ${evidence.expected}`,
  `Evidence at: ${referenceText(evidence.reference)}`,
  `Must hold (${referenceText(violatedContract.reference)}): ${violatedContract.statement}`,
  `Impact on ${consequence.affected}: ${consequence.impact}`,
  `Impact requires: ${consequence.preconditions}`,
  `Evidence limits: ${consequence.evidenceLimits}`,
  `Reviewer's confidence that it is true: ${truthConfidence}%`,
  `Severity because: ${severityRationale}`,
];

/** What the reviewer wrote beyond the claim; a Finding stored before reviewer protocol 2 has nothing more. */
function detailLines(finding: Finding): readonly string[] {
  if (finding.protocolVersion === undefined) return [];
  return [
    ...(finding.severity === "advisory" ? [`Reason: ${finding.reason}`] : []),
    ...(finding.basis === undefined ? [] : basisLines(finding.basis)),
  ];
}

/** Literal for a brief with no Finding to show: the Task was never reopened, or for no named one, or each named one has since been resolved, deferred or dismissed. */
export const NO_REOPENED_FINDINGS = "None — this dispatch is for no named Finding.";

/** The brief's section on the Findings its dispatch is for, each as the reviewer reported it, one line per field. */
export function renderReopenedFindings(taskId: string, findings: readonly Finding[]): string {
  if (findings.length === 0) return NO_REOPENED_FINDINGS;
  const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();
  return findings.flatMap((finding) => [
    `- ${reopenedFindingName({ taskId, findingId: finding.id })} (${finding.severity}), ${advisoryPlace(finding.file, finding.line)}: ${oneLine(finding.claim)}`,
    ...detailLines(finding).map((line) => `  ${oneLine(line)}`),
  ]).join("\n");
}
