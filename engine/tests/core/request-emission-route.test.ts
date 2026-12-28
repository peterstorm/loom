/**
 * What an issued request's child owes the engine through an emission tool, as
 * both shells derive it (render and capture): the producer kind, the
 * registration's protocol projection, and the claim the route is qualified
 * from. Pinning them here pins the two shells' agreement.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  emissionProducerOf,
  issuedProducerClaim,
  projectRegisteredReviewerProtocol,
  type IssuedReviewerProtocol,
} from "../../src/core/request-emission-route";
import { qualifyIssuedSpawnEmissionRoute, type ChildLaunchRoute } from "../../src/core/issued-emission-capability";
import type { PayloadProducerKindName } from "../../src/core/agent-catalog-projections";
import { issueEmissionBinding } from "../../src/core/emission-tool";
import { REVIEWER_PROTOCOL_V2 } from "../../src/core/reviewer-contract";
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from "../../src/core/standalone-lineage-contract";
import { STANDALONE_REVIEWER_ROLES } from "../../src/core/standalone-review-scope";
import { lowerModelProfile, recordedProfileBindings, resolveModelProfile, type PiBinding } from "../../src/core/model-profiles";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";

// The fixture request is a code-reviewer issued under its catalog profile. The
// catalog's Pi route IS the qualified emission route, so a catalog-issued
// reviewer is on it; the only off-route reviewer requests are history: stored
// requests carrying a cloud binding the profile issued before it was retired.
const reviewerProfile = resolveModelProfile("general-review");
if (!reviewerProfile.ok) throw new Error("the fixture reviewer's catalog profile must resolve");
const CATALOG_PI = lowerModelProfile(reviewerProfile.value, "pi");
const RETIRED_PI: readonly PiBinding[] = recordedProfileBindings("general-review").pi.slice(1);
if (RETIRED_PI.length === 0) throw new Error("general-review must record a retired cloud binding");

const request = (pi: PiBinding, overrides: Record<string, unknown> = {}): AgentRequestAuthority => {
  const base = agentRequestAuthority("run.reviewer-route", overrides);
  return { ...base, harnessBinding: { ...base.harnessBinding, pi } } as AgentRequestAuthority;
};
const qualified = (overrides: Record<string, unknown> = {}): AgentRequestAuthority => request(CATALOG_PI, overrides);

const V1: IssuedReviewerProtocol = { schemaVersion: 1 };
const V2: IssuedReviewerProtocol = { schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 };
const V3: IssuedReviewerProtocol = { schemaVersion: 3, reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3 };

/** The route both shells qualify for a request that owes `producer`. */
const routeOf = (
  producer: PayloadProducerKindName,
  protocol: IssuedReviewerProtocol | null,
  authority: AgentRequestAuthority,
  piParent: boolean,
  child: ChildLaunchRoute | null = null,
) => {
  const claim = issuedProducerClaim(producer, protocol, authority);
  if (claim === null) throw new Error(`a ${producer} request must have a claim here`);
  return qualifyIssuedSpawnEmissionRoute(claim, authority, piParent, child);
};

describe("emissionProducerOf", () => {
  it("names a reviewer payload for exactly the reviewer roles on standalone-review and wave-gate requests", () => {
    for (const role of STANDALONE_REVIEWER_ROLES) {
      expect(emissionProducerOf({ role, program: "standalone-review" })).toBe("reviewer-payload");
      expect(emissionProducerOf({ role, program: "wave-gate" })).toBe("reviewer-payload");
      expect(emissionProducerOf({ role, program: "refutation-panel" })).toBeNull();
    }
  });

  it("names a refutation verdict for the panel's verifier alone, and only on a panel request", () => {
    const role = "review-verifier-agent";
    expect(emissionProducerOf({ role, program: "refutation-panel" })).toBe("refutation-verdict");
    for (const program of ["standalone-review", "wave-gate", "security-verification", "architecture-panel"] as const) {
      expect(emissionProducerOf({ role, program }), program).toBeNull();
    }
  });

  it("names a judge verdict for the architecture panel's judge alone, and only on that panel's request", () => {
    const role = "arch-judge-agent";
    expect(emissionProducerOf({ role, program: "architecture-panel" })).toBe("judge-verdict");
    for (const program of ["standalone-review", "wave-gate", "security-verification", "refutation-panel"] as const) {
      expect(emissionProducerOf({ role, program }), program).toBeNull();
    }
  });

  it("names nothing for a request outside those contracts", () => {
    expect(emissionProducerOf({ role: "spec-check-invoker", program: "wave-gate" })).toBeNull();
    expect(emissionProducerOf({ role: "security-verifier-agent", program: "security-verification" })).toBeNull();
  });
});

describe("projectRegisteredReviewerProtocol — only the frozen descriptors project", () => {
  const registration = (fields: Record<string, unknown>) => fields;

  it("projects no reviewer program as null", () => {
    for (const raw of [null, "x", [], {}, registration({ kind: "refutation", schemaVersion: 2 })]) {
      expect(projectRegisteredReviewerProtocol(raw)).toEqual({ ok: true, value: null });
    }
  });

  it("projects the archived schema-1 contract and the exact frozen v2/v3 descriptors", () => {
    expect(projectRegisteredReviewerProtocol(registration({ kind: "wave-gate", schemaVersion: 1 })))
      .toEqual({ ok: true, value: { schemaVersion: 1 } });
    expect(projectRegisteredReviewerProtocol(registration({ kind: "wave-gate", schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2 })))
      .toEqual({ ok: true, value: V2 });
    expect(projectRegisteredReviewerProtocol(registration({ kind: "standalone-review", schemaVersion: 3, reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3 })))
      .toMatchObject({ ok: true, value: { schemaVersion: 3, reviewerProtocol: { schemaDigest: STANDALONE_REVIEWER_PROTOCOL_V3.schemaDigest } } });
  });

  it("refuses drifted descriptors and unsupported schema versions — never an extraction downgrade", () => {
    const drift = { schemaDigest: "f".repeat(64) };
    expect(projectRegisteredReviewerProtocol(registration({ kind: "wave-gate", schemaVersion: 2, reviewerProtocol: { ...REVIEWER_PROTOCOL_V2, ...drift } })))
      .toEqual({ ok: false, error: "program registration does not carry the exact frozen reviewer protocol descriptor" });
    expect(projectRegisteredReviewerProtocol(registration({ kind: "standalone-review", schemaVersion: 3, reviewerProtocol: { ...STANDALONE_REVIEWER_PROTOCOL_V3, ...drift } })).ok)
      .toBe(false);
    expect(projectRegisteredReviewerProtocol(registration({ kind: "standalone-review", schemaVersion: 3, reviewerProtocol: REVIEWER_PROTOCOL_V2 })).ok)
      .toBe(false);
    expect(projectRegisteredReviewerProtocol(registration({ kind: "wave-gate", schemaVersion: 3, reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3 })))
      .toEqual({ ok: false, error: "program registration carries no supported reviewer protocol projection (schema version 3)" });
  });
});

describe("the issued route of a reviewer request", () => {
  it.each([["v2", V2, "wave-gate"], ["v3", V3, "standalone-review"]] as const)(
    "routes a %s reviewer on the qualified Pi route to the mint's own cell",
    (version, protocol, program) => {
      const authority = qualified({ program });
      const route = routeOf("reviewer-payload", protocol, authority, true, null);
      expect(route.kind).toBe("emission");
      if (route.kind !== "emission") return;
      const minted = issueEmissionBinding({ requestId: authority.requestId, kind: "reviewer-payload", version });
      expect(minted.ok).toBe(true);
      if (minted.ok) expect(route.binding).toEqual(minted.value);
      expect(route.contextDigest).toBe(authority.contextDigest);
    },
  );

  it("keeps the archived schema-1 contract extraction-only even on the qualified route", () => {
    expect(routeOf("reviewer-payload", V1, qualified(), true, null).kind).toBe("extraction-only");
  });

  it("derives one answer for render and capture when model routing inherits the parent model", () => {
    const inherited = Object.freeze({ provider: CATALOG_PI.provider, model: "warmind-1017-native" });
    // Both shells call this one function, so pinning the off-route arm here
    // pins their agreement: the task carries no descriptor AND capture expects
    // no emission call.
    expect(routeOf("reviewer-payload", V2, qualified(), true, inherited)).toMatchObject({
      kind: "extraction-only",
      reason: expect.stringContaining(`model routing launches this child on ${inherited.provider}/${inherited.model}`),
    });
    // Routing that resolves back onto the frozen route, and no routing
    // observation at all, both keep the emission arm.
    expect(routeOf("reviewer-payload", V2, qualified(), true, Object.freeze({
      provider: CATALOG_PI.provider,
      model: CATALOG_PI.model,
    })).kind).toBe("emission");
    expect(routeOf("reviewer-payload", V2, qualified(), true, null).kind).toBe("emission");
  });

  it("never routes to emission without a Pi parent or off the qualified route (a retired binding), for any issued protocol", () => {
    fc.assert(fc.property(
      fc.constantFrom(V1, V2, V3),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom(...RETIRED_PI),
      (protocol, piParent, onQualifiedRoute, retired) => {
        const authority = onQualifiedRoute ? qualified() : request(retired);
        const route = routeOf("reviewer-payload", protocol, authority, piParent, null);
        const emission = route.kind === "emission";
        // Emission requires BOTH a Pi parent and the qualified route, and a
        // current (v2/v3) contract; the route is never refused for a reviewer.
        expect(emission).toBe(piParent && onQualifiedRoute && protocol.schemaVersion !== 1);
        expect(route.kind).not.toBe("refused");
      },
    ));
  });
});

describe("the issued route of a refutation verifier request", () => {
  const verifier = (pi: PiBinding = CATALOG_PI): AgentRequestAuthority =>
    request(pi, { program: "refutation-panel", role: "review-verifier-agent" });

  it("is the frozen verdict cell, whatever reviewer protocol the review was registered under", () => {
    const authority = verifier();
    const minted = issueEmissionBinding({ requestId: authority.requestId, kind: "refutation-verdict", version: "v1" });
    if (!minted.ok) throw new Error(minted.error.message);
    // The panel's contract is its own: even an archived schema-1 review, whose
    // reviewers have no emission schema, issues its verifiers the verdict tool.
    for (const protocol of [V1, V2, V3]) {
      expect(routeOf("refutation-verdict", protocol, authority, true)).toEqual({
        kind: "emission", binding: minted.value, contextDigest: authority.contextDigest,
      });
    }
  });

  it("is extraction-only without a Pi parent, off the qualified route, or when routing launches another model", () => {
    const elsewhere = Object.freeze({ provider: "openai-codex", model: "gpt-6-sol" });
    expect(routeOf("refutation-verdict", V2, verifier(), false).kind).toBe("extraction-only");
    expect(routeOf("refutation-verdict", V2, verifier(RETIRED_PI[0]!), true).kind).toBe("extraction-only");
    expect(routeOf("refutation-verdict", V2, verifier(), true, elsewhere).kind).toBe("extraction-only");
  });
});
