/**
 * One fresh standalone review of a single file and a single reviewer role,
 * prepared by the production preparation and registered under a chosen
 * descriptor. A fresh review is issued under v6; one registered under v2 is a
 * run started before it (ADR-0182).
 */
import { buildReviewerContextPacket, encodeByteSection, type ByteSection } from "../../src/core/context-packets";
import { frozenSourceFile } from "../../src/core/frozen-source-file";
import { parseOrchestrationRunId, parseRequestId } from "../../src/core/orchestration-contract";
import { standaloneRequestProtocol } from "../../src/core/reviewer-contract";
import { renderStandaloneFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION } from "../../src/core/standalone-frozen-source";
import { prepareFreshStandaloneReview } from "../../src/core/standalone-review-preparation";
import type { FrozenStandaloneReviewAuthority } from "../../src/core/standalone-review-model";
import { parsedAuthority } from "../../src/handlers/helpers/programs/registration";
import { standaloneRequestId } from "../../src/handlers/helpers/programs/standalone-requests";
import { narrowed, value } from "./parse-result";
import { standaloneFixtureRegistration } from "./standalone-reviewer-protocol";

export const STANDALONE_REVIEW_PATH = "src/a.ts";
export const STANDALONE_REVIEW_HEAD = "a".repeat(40);
type StandaloneDescriptor = Extract<FrozenStandaloneReviewAuthority, { schemaVersion: 2 }>["reviewerProtocol"];

/** The frozen source section of the reviewed file, whose one line is `text`. */
export const standaloneSourceSection = (text = "one line\n"): ByteSection => value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION,
  renderStandaloneFrozenSource(STANDALONE_REVIEW_HEAD, [frozenSourceFile(STANDALONE_REVIEW_PATH, Buffer.from(text))])));

/** The review's attempt packets, each holding `sections` after its authority, and its registration under `descriptor`. */
export function issuedStandaloneReview(descriptor: StandaloneDescriptor, name: string, sections: readonly ByteSection[] = [standaloneSourceSection()]) {
  const runId = value(parseOrchestrationRunId(name));
  const scope = [STANDALONE_REVIEW_PATH];
  const packet = (attempt: 1 | 2) => value(buildReviewerContextPacket({
    requestId: value(parseRequestId(standaloneRequestId(runId, "code-reviewer", attempt))), role: "code-reviewer", requiredSkill: "none",
    fixedContext: [value(encodeByteSection("standalone-review-authority", JSON.stringify({ runId, scope, role: "code-reviewer", attempt }))), ...sections], variableContext: [],
  }, standaloneRequestProtocol(descriptor)));
  const packets = [packet(1), packet(2)] as const;
  const prepared = value(prepareFreshStandaloneReview({ runId, explicitScope: scope,
    changedPaths: { unstaged: scope, staged: [], committed: [], base_revision: null, head_revision: STANDALONE_REVIEW_HEAD },
    reviewMetadata: { requested_kinds: ["types"], docs_only: false, source_or_test_changed: false, types_changed: false,
      comments_changed: false, additions: 1, file_count: 1, new_structure: false, languages: ["TypeScript"] },
    scopeSafety: [{ path: STANDALONE_REVIEW_PATH, status: "safe" }], reviewerContexts: [{ attempts: [packets[0].digest, packets[1].digest] }],
  }));
  const fresh = narrowed("a fresh review's schema 2", prepared.authority, (authority) => authority.schemaVersion === 2);
  const registration = standaloneFixtureRegistration({ ...fresh, reviewerProtocol: descriptor });
  return { runId, packets, registration, authority: value(parsedAuthority(registration)).registered };
}
