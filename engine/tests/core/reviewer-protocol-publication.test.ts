import { createHash } from "node:crypto";
import {
  prepareStandaloneLineageSource,
  aggregateStandaloneReview,
  parseStandaloneAggregate,
  proveStandaloneRosterCompletion,
  reduceStandaloneReviewMachine,
  startStandaloneReviewMachine,
} from "../../src/core/standalone-review";
import { findingOf, storedFinding } from "../../src/core/standalone-finding-origin";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ContextPacket } from "../../src/core/context-packets";
import type { Finding } from "../../src/core/findings-shape";
import { STANDALONE_FROZEN_SOURCE_SECTION } from "../../src/core/standalone-frozen-source";
import {
  REVIEWER_PROTOCOL_V2, REVIEWER_PROTOCOL_V6, REVIEWER_PAYLOAD_EXAMPLE_V2,
  type ReviewerDraftV2, type ReviewerDraftV6, type StandaloneReviewerProtocolDescriptor,
} from "../../src/core/reviewer-contract";
import { acceptedAgentResult, createPublicationAuthorityResolver, parseArtifactRef, parseEffectId, parseIssuedSpawnRequest, prepareInitialBatchPublicationIntent } from "../../src/core/orchestration-contract";
import { capturedReviewerResultFromBytes } from "../../src/core/standalone-reviewer-capture";
import { parseStandaloneReviewAuthority } from "../../src/core/standalone-review-preparation";
import { renderStandaloneReviewSummary, serializeAdjudicatedStandaloneReview, serializeStandaloneAggregate, serializeStandaloneReviewAuthority } from "../../src/core/standalone-review-records";
import { parseStandaloneReviewMachineState, serializeStandaloneReviewMachineState } from "../../src/core/standalone-review-checkpoint";
import { publicationFile } from "../../src/handlers/helpers/programs/durable-requests";
import { parsedAuthority, type RegisteredReviewProgram } from "../../src/handlers/helpers/programs/registration";
import { recoverOrPublishStandaloneRetry, standaloneRetryEffectId } from "../../src/handlers/helpers/programs/standalone-requests";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { issuedStandaloneReview } from "../fixtures/issued-standalone-review";
import { fixtureReviewerProtocols } from "../fixtures/standalone-reviewer-protocol";
import { citedDraft } from "../fixtures/cited-review";
import { value } from "../fixtures/parse-result";

const bytes = (raw: unknown) => Buffer.from(JSON.stringify(raw));
const hash = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");

/** Every descriptor a schema-2 standalone run can have been registered under, and how each writes a finding (ADR-0182). A new version does not compile until it is here. */
const PROTOCOLS = Object.values({
  2: { descriptor: REVIEWER_PROTOCOL_V2, written: (draft: ReviewerDraftV2) => draft },
  6: { descriptor: REVIEWER_PROTOCOL_V6, written: citedDraft },
} satisfies Record<StandaloneReviewerProtocolDescriptor["version"], Readonly<{
  descriptor: StandaloneReviewerProtocolDescriptor; written: (draft: ReviewerDraftV2) => ReviewerDraftV2 | ReviewerDraftV6;
}>>);
type Protocol = (typeof PROTOCOLS)[number];

function fixture({ descriptor }: Protocol, name = "run.current-publication") {
  const { runId, packets, registration, authority } = issuedStandaloneReview(descriptor, name);
  const request = authority.roster.orderedSlots[0].attempts[0];
  const inputs = [{ authority: request, context: { digest: request.contextDigest, slot: `contexts/${request.contextDigest}.json` } }];
  const intent = value(prepareInitialBatchPublicationIntent(runId, "effect:current-review", inputs));
  const receipt = { schemaVersion: 1, kind: "batch-published", effectId: intent.identity.effectId, runId,
    requestIds: intent.requestIds, contextDigests: intent.contextDigests, issuedRequests: intent.issuedRequests, publicationDigest: intent.identity.publicationDigest };
  const publications = createPublicationAuthorityResolver(() => ({ ok: true, value: [...bytes(receipt)] }));
  const issued = value(parseIssuedSpawnRequest(publications, { ...inputs[0], issuance: { schemaVersion: 1, kind: "issued-spawn-request-proof",
    runId, effectId: receipt.effectId, publicationDigest: receipt.publicationDigest, batchIndex: 0 } }));
  const protocols = fixtureReviewerProtocols(authority, publications, [issued], packets);
  const complete = (raw: Uint8Array) => {
    const artifact = value(parseArtifactRef({ runId, slot: request.outputSlot, digest: hash(raw), byteLength: raw.byteLength }));
    const captured = value(capturedReviewerResultFromBytes(artifact, raw));
    return proveStandaloneRosterCompletion(authority, publications, [value(acceptedAgentResult(issued, captured))], protocols);
  };
  const report = (findings: readonly unknown[]) => complete(bytes({ schemaVersion: descriptor.version, kind: "standalone-review", findings }));
  return { authority, registration, publications, protocols, packets, complete, report, issued };
}

function completed(f: ReturnType<typeof fixture>, findings: readonly unknown[] = []) {
  const completion = value(f.report(findings));
  const aggregate = value(aggregateStandaloneReview({ authority: f.authority, completion }));
  const awaiting = value(reduceStandaloneReviewMachine(startStandaloneReviewMachine(f.authority), { kind: "review-batch-published", runId: f.authority.runId }));
  const aggregating = value(reduceStandaloneReviewMachine(awaiting, { kind: "complete-roster-proved", completion }));
  const ready = value(reduceStandaloneReviewMachine(aggregating, { kind: "aggregate-clean", aggregate: aggregate.aggregate }));
  if (ready.kind !== "ready-to-finalize") throw new Error("ready required");
  const done = value(reduceStandaloneReviewMachine(ready, { kind: "result-published", result: JSON.parse(serializeAdjudicatedStandaloneReview(ready.result)),
    receipt: { kind: "artifact-set-published", runId: f.authority.runId, effectId: ready.publicationIntent.effectId, artifacts: ready.publicationIntent.artifacts } }));
  if (done.kind !== "done") throw new Error("done required");
  return { done, ready, completion, aggregate: aggregate.aggregate, awaiting };
}

describe.each(PROTOCOLS)("current standalone publication authority under reviewer protocol v$descriptor.version", (protocol) => {
  const { descriptor, written } = protocol;
  const schemaVersion = descriptor.version;

  it("publishes schema 2 for an empty report and retains the complete registered roster on replay", () => {
    const f = fixture(protocol);
    const c = completed(f);
    expect(c.aggregate.schemaVersion).toBe(2);
    expect(c.done.result.schemaVersion).toBe(2);
    expect(c.done.result.reviewerProtocol).toEqual(descriptor);
    expect(c.done.result.reviewerEvidence).toHaveLength(f.authority.reviewers.length);
    const checkpoint = JSON.parse(serializeStandaloneReviewMachineState(c.done));
    expect(checkpoint.schema_version).toBe(2);
    const replay = value(parseStandaloneReviewMachineState(checkpoint, f.publications, f.protocols, value(parsedAuthority(f.registration)).registered));
    if (replay.kind !== "done") throw new Error("done replay required");
    expect(serializeAdjudicatedStandaloneReview(replay.result)).toBe(serializeAdjudicatedStandaloneReview(c.done.result));
    expect(Object.keys(JSON.parse(serializeAdjudicatedStandaloneReview(replay.result))).slice(0, 3)).toEqual(["schema_version", "reviewer_protocol", "run_id"]);
    expect(renderStandaloneReviewSummary(replay.result)).toContain("Emitted/admitted: 0 critical; 0 advisory.");
  });

  it("preserves ordered duplicates, exact strings, reason and optional complete basis through opaque done replay", () => {
    const f = fixture(protocol);
    fc.assert(fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 100 }), (count, confidence) => {
      const basis = REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0]!.basis;
      if (basis === undefined) throw new Error("example basis required");
      const draft = written({ severity: "advisory", file: "src/a.ts", line: 1, claim: "  exact | <claim>\n text  ", reason: "  honest benefit  ", basis: { ...basis, truthConfidence: confidence } });
      const c = completed(f, Array.from({ length: count }, () => draft));
      const replay = value(parseStandaloneReviewMachineState(JSON.parse(serializeStandaloneReviewMachineState(c.done)), f.publications, f.protocols, value(parsedAuthority(f.registration)).registered));
      if (replay.kind !== "done") throw new Error("done required");
      expect(replay.result.advisories).toEqual(Array.from({ length: count }, (_, index) => ({ protocolVersion: schemaVersion, ...draft, id: `code-reviewer-${index + 1}`, agent: "code-reviewer" })));
      expect(serializeAdjudicatedStandaloneReview(replay.result)).toBe(serializeAdjudicatedStandaloneReview(c.done.result));
      expect(renderStandaloneReviewSummary(replay.result)).toContain(`Emitted/admitted: 0 critical; ${count} advisory.`);
      expect(renderStandaloneReviewSummary(replay.result)).not.toContain("<claim>");
      // Each Finding's reason and basis, the evidence reference included, follow the table.
      const details = renderStandaloneReviewSummary(replay.result).split("\n").filter((line) => line.includes(" detail: "));
      expect(details).toHaveLength(count);
      for (const detail of details) expect(detail).toContain(`"reference":${JSON.stringify(draft.basis?.evidence.reference)}`);
      expect(Object.isFrozen(replay.result.advisories[0]?.basis?.evidence)).toBe(true);
      const lineage = value(prepareStandaloneLineageSource(replay.result, "/owned/current-publication"));
      expect(lineage.inventory.map(findingOf)).toEqual(replay.result.advisories);
      expect(lineage.publication.resultDigest).toBe(c.done.outcome.digest);
      expect(lineage.inventory.every(row => "draft" in row.finding && row.finding.protocolVersion === schemaVersion)).toBe(true);
    }), { seed: 2409, numRuns: 25 });
  });

  it.each([
    "CRITICAL_COUNT: 0\nADVISORY_COUNT: 0",
    `{"schemaVersion":${schemaVersion},"kind":"standalone-review","findings":[],"findings":[]}`,
    JSON.stringify({ schemaVersion, kind: "standalone-review", findings: [{ severity: "critical", file: null, line: null, claim: "no basis" }] }),
    // Another version's envelope, complete in itself.
    JSON.stringify({ schemaVersion: schemaVersion === 2 ? 6 : 2, kind: "standalone-review", findings: [] }),
  ])("refuses the whole invalid current response before completion: %s", (raw) => {
    const f = fixture(protocol);
    const result = f.complete(Buffer.from(raw));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("Review output parsing failed");
  });

  it("cannot aggregate a spread completion proof or use another request's minted protocol", () => {
    const f = fixture(protocol);
    const c = completed(f);
    expect(aggregateStandaloneReview({ authority: f.authority, completion: { ...c.completion } as typeof c.completion }).ok).toBe(false);
    const foreign = fixture(protocol, "run.foreign-publication");
    const other = value(foreign.protocols(foreign.issued.authority));
    expect(proveStandaloneRosterCompletion(f.authority, f.publications, c.completion.results, () => ({ ok: true, value: other })).ok).toBe(false);
    const supplied = { ...f.authority };
    const proof = value(proveStandaloneRosterCompletion(supplied, f.publications, c.completion.results, f.protocols));
    Object.assign(supplied, { schemaVersion: 1 });
    expect(aggregateStandaloneReview({ authority: supplied, completion: proof }).ok).toBe(false);
  });

  it("checks independent registration before preparing, awaiting, done and recoverable predecessor branches", () => {
    const f = fixture(protocol);
    const c = completed(f);
    const preparing = startStandaloneReviewMachine(f.authority);
    const effectId = value(parseEffectId("effect:preparing-write"));
    const blocked = value(reduceStandaloneReviewMachine(preparing, { kind: "recoverable-effect-failed",
      diagnostic: { kind: "effect-blocked", category: "infrastructure-failure", runId: f.authority.runId, effectId, message: "disk unavailable",
        retry: { kind: "infrastructure", eligible: true, consumesSemanticAttempt: false }, recovery: { kind: "retry-effect", effectId } },
      intent: { kind: "reserve-agent-requests", effectId, runId: f.authority.runId, requests: [f.issued.authority] },
    }));
    const registered = value(parsedAuthority(f.registration)).registered;
    for (const state of [preparing, c.awaiting, c.done, blocked]) {
      const raw = JSON.parse(serializeStandaloneReviewMachineState(state));
      expect(parseStandaloneReviewMachineState(raw, f.publications, f.protocols, registered).ok).toBe(true);
      const old = { ...raw, schema_version: 1, authority: { ...raw.authority, schema_version: 1 } };
      delete old.authority.reviewer_protocol;
      expect(parseStandaloneReviewMachineState(old, f.publications, f.protocols, registered).ok).toBe(false);
      expect(parseStandaloneReviewMachineState({ ...raw, authority: { ...raw.authority, reviewer_protocol: null } }, f.publications, f.protocols, registered).ok).toBe(false);
      if (raw.kind === "recoverable-blocked") {
        raw.predecessor.schema_version = 1;
        expect(parseStandaloneReviewMachineState(raw, f.publications, f.protocols, registered).ok).toBe(false);
      }
    }
  });

  describe("a retry whose packet the run never published", () => {
    /** Recover attempt 2 of the fixture's one slot in a run that holds only `held` as attempt 1's packet, up to its durable receipt, which cannot be read. */
    async function recovered(f: ReturnType<typeof fixture>, held: ContextPacket) {
      const runDirectory = canonicalTempDir("loom-retry-rebuild-");
      try {
        const slot = f.authority.roster.orderedSlots[0];
        const effectId = value(standaloneRetryEffectId(slot.slotId, slot.attempts[1].requestId));
        mkdirSync(join(runDirectory, "artifacts", publicationFile(effectId)), { recursive: true });
        const published: ContextPacket[] = [];
        const handle = { runId: f.authority.runId, runDirectory,
          readContext: (digest: string) => digest === slot.attempts[0].contextDigest ? { ok: true, value: held } : { ok: false, error: { message: "no such packet" } },
          publishContext: async (packet: ContextPacket) => { published.push(packet); return { ok: true, value: undefined }; },
        } as unknown as RunDirHandle;
        // Publishing the request is never reached, so its emission authority is never read.
        const result = await recoverOrPublishStandaloneRetry(handle, f.authority, slot, f.publications, {} as RegisteredReviewProgram);
        return { result, published };
      } finally {
        rmSync(runDirectory, { recursive: true, force: true });
      }
    }

    it("is rebuilt from attempt 1's frozen source into exactly the packet its request was issued with", async () => {
      const f = fixture(protocol);
      const { result, published } = await recovered(f, f.packets[0]);
      expect(published).toEqual([f.packets[1]]);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("cannot read durable publication receipt") });
    });

    it("is refused when attempt 1's packet holds no frozen source to rebuild it from", async () => {
      const f = fixture(protocol);
      const [first] = f.packets;
      const held = { ...first, fixedContext: first.fixedContext.filter(({ label }) => label !== STANDALONE_FROZEN_SOURCE_SECTION) } as ContextPacket;
      expect(await recovered(f, held)).toEqual({ published: [],
        result: { ok: false, message: `attempt-1 context packet lacks the ${STANDALONE_FROZEN_SOURCE_SECTION} section` } });
    });
  });

  it("reads back a registered authority under its descriptor, and one registered before descriptors under none", () => {
    const stored = JSON.parse(serializeStandaloneReviewAuthority(fixture(protocol).authority));
    expect(value(parseStandaloneReviewAuthority(stored))).toMatchObject({ schemaVersion: 2, reviewerProtocol: descriptor });
    const { reviewer_protocol: _none, ...unversioned } = stored;
    const historical = value(parseStandaloneReviewAuthority({ ...unversioned, schema_version: 1 }));
    expect(historical.schemaVersion).toBe(1);
    expect(historical).not.toHaveProperty("reviewerProtocol");
  });

  it("retains a Finding under its origin's role and reads it back whole, a historical one in the flat form it always had", () => {
    const [row] = value(prepareStandaloneLineageSource(completed(fixture(protocol),
      [written({ severity: "advisory", file: "src/a.ts", line: 1, claim: "current", reason: "clearer" })]).done.result, "/owned/current")).inventory;
    if (row === undefined) throw new Error("one retained row expected");
    const current = findingOf(row);
    const historical: Finding = { id: current.id, agent: "old-name", severity: "advisory", file: null, line: null, claim: "historical" };
    for (const finding of [{ ...current, agent: "old-name" }, historical]) {
      const retained = storedFinding(finding, "code-reviewer");
      expect("draft" in retained).toBe(finding.protocolVersion !== undefined);
      expect(findingOf({ ...row, finding: retained })).toEqual({ ...finding, agent: "code-reviewer" });
    }
  });

  it("refuses a stored aggregate whose Findings are another version's than its descriptor", () => {
    const basis = REVIEWER_PAYLOAD_EXAMPLE_V2.findings[0]!.basis;
    const draft = written({ severity: "advisory", file: null, line: null, claim: "nonblocking", reason: "clearer", ...(basis === undefined ? {} : { basis }) });
    const raw = JSON.parse(serializeStandaloneAggregate(completed(fixture(protocol), [draft]).aggregate));
    expect(parseStandaloneAggregate(raw).ok).toBe(true);
    for (const other of PROTOCOLS.filter((entry) => entry !== protocol)) {
      const refused = parseStandaloneAggregate({ ...raw, reviewer_protocol: other.descriptor });
      expect(refused).toEqual({ ok: false, errors: ["aggregate Finding protocol differs from aggregate authority"] });
    }
  });

  it("rejects descriptor, aggregate Finding basis and final result mutations during replay", () => {
    const f = fixture(protocol);
    const c = completed(f, [{ severity: "advisory", file: null, line: null, claim: "nonblocking", reason: "clearer" }]);
    const raw = JSON.parse(serializeStandaloneReviewMachineState(c.done));
    for (const changed of [
      { ...raw, aggregate: { ...raw.aggregate, schema_version: 1 } },
      { ...raw, result: { ...raw.result, reviewer_protocol: null } },
      { ...raw, aggregate: { ...raw.aggregate, findings: raw.aggregate.findings.map(({ protocolVersion: _removed, ...finding }: { protocolVersion: number }) => finding) } },
    ]) expect(parseStandaloneReviewMachineState(changed, f.publications, f.protocols, value(parsedAuthority(f.registration)).registered).ok).toBe(false);
    expect(Object.keys(JSON.parse(serializeStandaloneAggregate(c.aggregate))).slice(0, 3)).toEqual(["schema_version", "reviewer_protocol", "run_id"]);
  });
});
