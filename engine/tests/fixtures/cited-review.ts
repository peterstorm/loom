/**
 * Reviewer findings and verdicts written with free-text references, as the v6
 * payload spells them (ADR-0180): the one conversion every suite uses that
 * reports a finding but does not test its citations.
 *
 * The citations hold under every scope that does not contain
 * `fixture/evidence.md`, so a suite can report the same finding whatever it
 * issued. A value that is not a complete free-text finding or verdict passes
 * through unchanged: a suite that submits a malformed one means to.
 */
import type { ContextPacket } from "../../src/core/context-packets";
import type { EvidenceCitation, ReviewerDraftV2, ReviewerDraftV6 } from "../../src/core/reviewer-contract";
import { reviewerDraftV2Schema, reviewerDraftV6Schema } from "../../src/core/reviewer-contract";
import { issuedCitableSource } from "../../src/core/citable-source";
import { readWaveReviewContext } from "../../src/core/wave-review-authority";
import { value } from "./parse-result";

/** Evidence that holds under any scope without this file. */
export const FIXTURE_EVIDENCE: EvidenceCitation = Object.freeze({ kind: "outside-scope", file: "fixture/evidence.md", line: null });

/** `draft` with its two free-text references as citations: the contract keeps its text as an `unanchored` source. */
export function citedDraft(draft: ReviewerDraftV2): ReviewerDraftV6 {
  const { basis } = draft;
  return reviewerDraftV6Schema.parse(basis === undefined ? draft : {
    ...draft,
    basis: {
      ...basis,
      evidence: { ...basis.evidence, reference: FIXTURE_EVIDENCE },
      violatedContract: { ...basis.violatedContract, reference: { kind: "unanchored", source: basis.violatedContract.reference } },
    },
  });
}

const citedFinding = (raw: unknown): unknown => {
  const draft = reviewerDraftV2Schema.safeParse(raw);
  return draft.success ? citedDraft(draft.data) : raw;
};

export const citedFindings = (findings: readonly unknown[]): readonly unknown[] => findings.map(citedFinding);

/** The current standalone reviewer's payload over `findings`, as a value. */
export const standaloneAnswer = (findings: readonly unknown[] = []) =>
  ({ schemaVersion: 6, kind: "standalone-review", findings: citedFindings(findings) }) as const;

/** The same payload as the reviewer's exact final message. */
export const standalonePayload = (findings?: readonly unknown[]): string => JSON.stringify(standaloneAnswer(findings));

/** One prior Finding's verdict with `place` as the citation it requires. */
export function citedVerdict(entry: unknown, place: EvidenceCitation): unknown {
  if (typeof entry !== "object" || entry === null || !("verdict" in entry) || "fixedAt" in entry || "counterEvidence" in entry) return entry;
  if (entry.verdict === "resolved_by_remediation") return { ...entry, fixedAt: [place] };
  return entry.verdict === "still_present" ? { ...entry, counterEvidence: [place] } : entry;
}

/** A citation that holds for every verdict of the issued Wave packet: its first scoped file, at line 1 or absent. */
export function issuedVerdictPlace(packet: ContextPacket): EvidenceCitation {
  const context = readWaveReviewContext([packet], packet.digest);
  if (packet.schemaVersion !== 2 || context.kind !== "loaded" || context.value.task === null) throw new Error("expected an issued Wave Task packet");
  const { declaredFiles, modifiedFiles } = context.value.task;
  const [first] = value(issuedCitableSource(packet, [...declaredFiles, ...modifiedFiles])).files;
  if (first === undefined) throw new Error("the issued Wave packet froze no file to cite");
  const [file, frozen] = first;
  return frozen.kind === "absent" ? { kind: "absent-file", file } : { kind: "line", file, line: 1 };
}
