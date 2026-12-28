/**
 * The ONE pure derivation of what an issued request's child owes the engine
 * (AD-6/AD-7, FR-001/FR-012), consumed by both shells that need it: the
 * spawn-task program, whose route renders the descriptor and tool-primary
 * instruction, and the capture runtime, which selects against the same binding.
 * Each shell keeps only its read of the durable registration. Which requests
 * owe an emission-tool payload, and under which contract, is decided here once
 * for both; the route itself is `issued-emission-capability`'s. Pi's spawn
 * admission classifies the reserved request itself (`pi/review-run-authority.ts`)
 * and refuses a task whose descriptor is not the one its own claim makes.
 *
 * Pure: no I/O, no ambient reads.
 */

import { match } from "ts-pattern";
import type { PayloadProducerKindName } from "./agent-catalog-projections";
import { STANDALONE_REVIEWER_ROLES } from "./standalone-review-scope";
import { parseReviewerProtocolDescriptorFor } from "./reviewer-contract";
import { parseStandaloneReviewerProtocolV3 } from "./standalone-lineage-contract";
import {
  canonicalRecord,
  type AgentRequestAuthority,
  type DomainResult,
} from "./orchestration-contract";
import {
  issuedJudgeVerdictClaim,
  issuedRefutationVerdictClaim,
  issuedReviewerPayloadClaim,
  type IssuedProducerClaim,
} from "./issued-emission-capability";

/** The registered review program's protocol projection the claim mint reads:
 *  archived schema 1 (no emission schema) or a current schema-2/3 protocol
 *  carrying its issued reviewer-payload schema digest. */
export type IssuedReviewerProtocol = Parameters<typeof issuedReviewerPayloadClaim>[0];

/**
 * Which payload an issued request's child owes through an emission tool, or
 * null when it owes none: a reviewer role on a standalone-review or wave-gate
 * request its reviewer payload, a Refutation Panel verifier and an architecture
 * judge their verdict. Every other request — spec-check slots, security verifiers, implementation spawns —
 * is extraction-only by construction and advertises no emission tool (FR-001).
 */
export function emissionProducerOf(request: Pick<AgentRequestAuthority, "role" | "program">): PayloadProducerKindName | null {
  return match<AgentRequestAuthority["program"], PayloadProducerKindName | null>(request.program)
    .with("standalone-review", "wave-gate", () =>
      (STANDALONE_REVIEWER_ROLES as readonly string[]).includes(request.role) ? "reviewer-payload" : null)
    .with("refutation-panel", () => request.role === "review-verifier-agent" ? "refutation-verdict" : null)
    .with("architecture-panel", () => request.role === "arch-judge-agent" ? "judge-verdict" : null)
    .with("security-verification", () => null)
    .exhaustive();
}

/** The claim of a request that owes `producer`, minted from issued authority
 *  alone, never from prompt markers, harness claims or model arguments (FR-001).
 *  A reviewer payload's contract is the `protocol` of the review program it was
 *  issued in, so without one there is no claim; a verdict's is its panel's own. */
export const issuedProducerClaim = (
  producer: PayloadProducerKindName,
  protocol: IssuedReviewerProtocol | null,
  request: AgentRequestAuthority,
): IssuedProducerClaim | null => match(producer)
  .returnType<IssuedProducerClaim | null>()
  .with("reviewer-payload", () => protocol === null ? null : issuedReviewerPayloadClaim(protocol, request))
  .with("refutation-verdict", () => issuedRefutationVerdictClaim(request))
  .with("judge-verdict", () => issuedJudgeVerdictClaim(request))
  .exhaustive();

/**
 * Project a raw durable program registration onto the protocol the claim mint
 * reads, ACCEPTING ONLY the frozen descriptors: a schema-2 registration must
 * carry the exact v2 protocol, or for a Wave Gate the exact v4 protocol
 * (ADR-0084), and a schema-3 successor the exact frozen v3 protocol — a drifted descriptor is a refusal (unavailable
 * evidence), never an extraction downgrade of a corrupt issuance. `null` is
 * the ordinary no-reviewer-program arm.
 */
export function projectRegisteredReviewerProtocol(raw: unknown): DomainResult<IssuedReviewerProtocol | null, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: true, value: null };
  const record = raw as Readonly<Record<string, unknown>>;
  const kind = Object.getOwnPropertyDescriptor(record, "kind")?.value;
  if (kind !== "standalone-review" && kind !== "wave-gate") return { ok: true, value: null };
  const schemaVersion = Object.getOwnPropertyDescriptor(record, "schemaVersion")?.value;
  if (schemaVersion === 1) return { ok: true, value: canonicalRecord({ schemaVersion: 1 as const }) };
  const descriptor = Object.getOwnPropertyDescriptor(record, "reviewerProtocol")?.value;
  if (schemaVersion === 2) {
    const parsed = parseReviewerProtocolDescriptorFor(kind, descriptor);
    return parsed.ok
      ? { ok: true, value: canonicalRecord({ schemaVersion: 2 as const, reviewerProtocol: parsed.value }) }
      : { ok: false, error: "program registration does not carry the exact frozen reviewer protocol descriptor" };
  }
  if (schemaVersion === 3 && kind === "standalone-review") {
    const parsed = parseStandaloneReviewerProtocolV3(descriptor);
    return parsed.ok
      ? { ok: true, value: canonicalRecord({ schemaVersion: 3 as const, reviewerProtocol: parsed.value }) }
      : { ok: false, error: parsed.error.message };
  }
  return {
    ok: false,
    error: `program registration carries no supported reviewer protocol projection (schema version ${String(schemaVersion)})`,
  };
}

