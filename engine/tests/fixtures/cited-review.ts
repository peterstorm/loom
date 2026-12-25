/**
 * Reviewer findings and verdicts written with free-text references, as the v6
 * payload spells them (ADR-0180): the one conversion every suite uses that
 * reports a finding but does not test its citations.
 *
 * The citations hold under every scope that does not contain
 * `fixture/evidence.md`, so a suite can report the same finding whatever it
 * issued. Only a free-text reference is converted: whatever else is wrong
 * with a finding a suite malformed on purpose stays its one defect.
 */
import type { ContextPacket } from "../../src/core/context-packets";
import type { EvidenceCitation, ReviewCitation, ReviewerDraftV2, ReviewerDraftV6 } from "../../src/core/reviewer-contract";
import { reviewerDraftV6Schema } from "../../src/core/reviewer-contract";
import { issuedCitableSource } from "../../src/core/citable-source";
import { isRecord } from "../../src/core/plain-record";
import { readWaveReviewContext } from "../../src/core/wave-review-authority";
import { value } from "./parse-result";

/** Evidence that holds under any scope without this file. */
const FIXTURE_EVIDENCE: EvidenceCitation = Object.freeze({ kind: "outside-scope", file: "fixture/evidence.md", line: null });

const withCitedReference = (part: unknown, cite: (text: string) => ReviewCitation): unknown =>
  isRecord(part) && typeof part.reference === "string" ? { ...part, reference: cite(part.reference) } : part;

/** `raw` with each free-text reference of its basis as a citation: the contract keeps its text as an `unanchored` source. */
function citedFinding(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.basis)) return raw;
  const { evidence, violatedContract, ...rest } = raw.basis;
  return { ...raw, basis: { ...rest,
    ...(evidence === undefined ? {} : { evidence: withCitedReference(evidence, () => FIXTURE_EVIDENCE) }),
    ...(violatedContract === undefined ? {} : { violatedContract: withCitedReference(violatedContract, (source) => ({ kind: "unanchored", source })) }),
  } };
}

/** `draft` as a v6 reviewer writes it. */
export const citedDraft = (draft: ReviewerDraftV2): ReviewerDraftV6 => reviewerDraftV6Schema.parse(citedFinding(draft));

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
  const [first] = value(issuedCitableSource(packet, { kind: "wave-review", scope: [...declaredFiles, ...modifiedFiles], priorFindings: [] })).files;
  if (first === undefined) throw new Error("the issued Wave packet froze no file to cite");
  const [file, frozen] = first;
  return frozen.kind === "absent" ? { kind: "absent-file", file } : { kind: "line", file, line: 1 };
}
