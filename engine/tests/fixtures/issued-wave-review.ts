/**
 * One Wave reviewer request, issued in memory over chosen prior Findings and a
 * chosen descriptor, and joined to its authority by the production parser. The
 * protocol suites share it, so what each version admits is asked of the same
 * issuance.
 */
import { CITABLE_REQUIREMENTS_SECTION, renderCitableRequirements } from "../../src/core/citable-source";
import { buildReviewerContextPacket, encodeByteSection, type ContextPacket } from "../../src/core/context-packets";
import { attributeFindings, type Finding } from "../../src/core/findings";
import { parseOrchestrationRunId, parseRequestId, type SpawnRequest } from "../../src/core/orchestration-contract";
import {
  parseIssuedReviewerProtocol, type IssuedWaveReviewerProtocol, type ReviewerSubjectBinding,
} from "../../src/core/review-output";
import { waveRequestProtocol, type ReviewerProtocolDescriptor } from "../../src/core/reviewer-contract";
import { waveFrozenSource, WAVE_FROZEN_SOURCE_SECTION } from "../../src/core/wave-frozen-source";
import { value } from "./parse-result";
import { observedWorkspace } from "./reviewed-workspace";
import { publishReviewerRequest } from "./reviewer-publication";

export const ISSUED_RUN_ID = value(parseOrchestrationRunId("run.wave-reviewer-protocol"));
export const ISSUED_PACKET_ID = "a".repeat(64);
export const ISSUED_GENERATION = 2;
export const ISSUED_ROLE = "code-reviewer";
const HEAD = "c".repeat(64);

/** What a request freezes: its scoped files (null is absent) and, when the run has a Spec Index, the IDs it lists. */
export type IssuedSource = Readonly<{
  files: Readonly<Record<string, string | null>>;
  requirements?: Parameters<typeof renderCitableRequirements>[0];
}>;
export const DEFAULT_ISSUED_SOURCE: IssuedSource = { files: { "src/a.ts": "one\ntwo\nthree\n" } };

const scopeOf = ({ files }: IssuedSource): readonly string[] => Object.keys(files).sort();

/** `count` prior Findings raised by one earlier reviewer: IDs `old-reviewer-1` … `old-reviewer-<count>`, each naming `file`. */
export const priorsOf = (count: number, file: string | null = null): readonly Finding[] => count === 0 ? [] : attributeFindings(
  Array.from({ length: count }, (_, index) => ({ severity: "advisory" as const, claim: `prior ${index + 1}`, file, line: null })),
  "old-reviewer");

function sourceSections(source: IssuedSource) {
  const scope = scopeOf(source);
  const files = scope.map((path) => {
    const content = source.files[path] ?? null;
    return { path, bytes: content === null ? null : Buffer.from(content) };
  });
  const frozen = value(encodeByteSection(WAVE_FROZEN_SOURCE_SECTION, JSON.stringify(waveFrozenSource(observedWorkspace("T1", scope, files)))));
  if (source.requirements === undefined) return [frozen];
  return [frozen, value(encodeByteSection(CITABLE_REQUIREMENTS_SECTION, renderCitableRequirements(source.requirements)))];
}

/** The caller sections of one Wave review request over `priors`: what issuance wraps in the reviewer contract. */
export function wavePacketInput(priors: readonly Finding[], attempt: 1 | 2, source: IssuedSource = DEFAULT_ISSUED_SOURCE) {
  const section = { runId: ISSUED_RUN_ID, wave: 1, authorityDigest: "b".repeat(64), batchEpoch: HEAD, subject: { role: ISSUED_ROLE, taskId: "T1" },
    taskRun: { taskId: "T1", generation: ISSUED_GENERATION, packetId: ISSUED_PACKET_ID, headSha: HEAD },
    task: { id: "T1", description: "review", agent: "code-implementer-agent", reviewGeneration: ISSUED_GENERATION, planContext: null,
      specAnchors: [], specContributions: [], declaredFiles: scopeOf(source), modifiedFiles: [], proof: null, testResult: null, priorFindings: priors },
    specCheckScope: null, packetId: ISSUED_PACKET_ID, specFile: null, planFile: null };
  return { requestId: value(parseRequestId(`request:${ISSUED_ROLE}:${attempt}`)), role: ISSUED_ROLE, requiredSkill: "none",
    fixedContext: [value(encodeByteSection("wave-review-authority", JSON.stringify(section))), ...sourceSections(source)], variableContext: [] };
}

/** The issued packet of one Wave review request over `priors`, under `descriptor`. */
export function wavePacket(
  priors: readonly Finding[], descriptor: ReviewerProtocolDescriptor, attempt: 1 | 2, source: IssuedSource = DEFAULT_ISSUED_SOURCE,
): ContextPacket {
  return value<ContextPacket>(buildReviewerContextPacket(
    wavePacketInput(priors, attempt, source), waveRequestProtocol(descriptor, priors.map(({ id }) => id))));
}

export const publishWaveRequest = (packet: ContextPacket, attempt: 1 | 2): SpawnRequest =>
  publishReviewerRequest(packet, { runId: ISSUED_RUN_ID, program: "wave-gate", attempt });

export const waveSubject = (priors: readonly Finding[], source: IssuedSource = DEFAULT_ISSUED_SOURCE): ReviewerSubjectBinding => ({
  kind: "wave-review", runId: ISSUED_RUN_ID, scope: scopeOf(source), taskId: "T1", packetId: ISSUED_PACKET_ID,
  generation: ISSUED_GENERATION, priorFindingIds: priors.map(({ id }) => id),
});

/** The join of `packet` to a subject over `priors`: refused when the two disagree. */
export const joinWavePacket = (
  packet: ContextPacket, priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor,
  source: IssuedSource = DEFAULT_ISSUED_SOURCE,
) => parseIssuedReviewerProtocol({ request: publishWaveRequest(packet, attempt), packet,
  registration: { schemaVersion: 2, runId: ISSUED_RUN_ID, program: "wave-gate", reviewerProtocol: descriptor }, subject: waveSubject(priors, source) });

/** The issued-authority join for one Wave review request over `priors`, its packet and subject built from them. */
export const issuedJoin = (
  priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor, source: IssuedSource = DEFAULT_ISSUED_SOURCE,
) => joinWavePacket(wavePacket(priors, descriptor, attempt, source), priors, attempt, descriptor, source);

export function issuedWaveReview(
  priors: readonly Finding[], attempt: 1 | 2, descriptor: ReviewerProtocolDescriptor, source: IssuedSource = DEFAULT_ISSUED_SOURCE,
): IssuedWaveReviewerProtocol {
  const protocol = value(issuedJoin(priors, attempt, descriptor, source));
  if (protocol.subject.kind !== "wave-review") throw new Error("Wave authority expected");
  return protocol as IssuedWaveReviewerProtocol;
}
