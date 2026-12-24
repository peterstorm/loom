/**
 * The brief's section on the Findings its dispatch is for (ADR-0176): each
 * Finding the Task's last reopening named and that is still open
 * (`reopenedFindings`), as its reviewer reported it. Pure.
 */

import { match } from "ts-pattern";
import { advisoryPlace } from "./advisory-lines";
import { reopenedFindingName } from "./reopening-findings";
import type { FindingBasis, ReviewerEvidence } from "./reviewer-contract";
import type { Finding } from "../types";

const evidenceLines = (evidence: ReviewerEvidence): readonly string[] =>
  match(evidence)
    .with({ kind: "reproduction" }, ({ setup, input }) => [`Setup: ${setup}`, `Input: ${input}`])
    .with({ kind: "execution-trace" }, ({ preconditions, steps }) => [`Preconditions: ${preconditions.join("; ")}`, `Steps: ${steps.join("; ")}`])
    .exhaustive();

const basisLines = ({ evidence, violatedContract, consequence }: FindingBasis): readonly string[] => [
  ...evidenceLines(evidence),
  `Observed: ${evidence.observed}`,
  `Expected: ${evidence.expected}`,
  `Evidence at: ${evidence.reference}`,
  `Must hold (${violatedContract.reference}): ${violatedContract.statement}`,
  `Impact on ${consequence.affected}: ${consequence.impact}`,
];

/** What the reviewer wrote beyond the claim; a Finding stored before reviewer protocol 2 has nothing more. */
function detailLines(finding: Finding): readonly string[] {
  if (finding.protocolVersion !== 2) return [];
  return [
    ...(finding.severity === "advisory" ? [`Reason: ${finding.reason}`] : []),
    ...(finding.basis === undefined ? [] : basisLines(finding.basis)),
  ];
}

/** Literal for a brief whose Task was reopened for no named Finding, or never. */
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
