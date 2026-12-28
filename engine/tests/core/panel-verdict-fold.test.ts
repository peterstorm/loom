/**
 * A verdict enters the persistent panel with the source capture accepted its
 * bytes from (ADR-0212). The panel records that source on the durable accepted
 * event and selects nothing: its parser keeps the lens binding and complete
 * finding coverage whatever the source is, so a source can never override
 * issuance. The selection itself is `emission-ingestion.test.ts`.
 *
 * These tests cross the production seam (`submitRefutationVerdict` over the
 * real publication authority).
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  completePersistentRefutationPanel,
  panelRequestIdentity,
  parsePersistentRefutationPanelEvent,
  parseRefutationPanelCheckpointRecord,
  reducePersistentRefutationPanel,
  refutationPanelCheckpoint,
  startPersistentRefutationPanel,
  submitRefutationVerdict,
  type RefutationPanelState,
} from "../../src/core/persistent-panel";
import { EXTRACTION_SOURCE, type AcceptedSource } from "../../src/core/accepted-source";
import {
  createPanelPublications,
  type RefutationPanelFixture as RefutationFixture,
} from "../fixtures/panel-authority";
import { emissionSource } from "../fixtures/accepted-source";
import { value } from "../fixtures/parse-result";

/** This suite's private publication store: its resolver reads only the panels issued here. */
const { refutationPanelFixture, resolver: publicationResolver } = createPanelPublications();

// ---------------------------------------------------------------------------
// Fixtures (the persistent panel's publication authority, minted — never asserted)
// ---------------------------------------------------------------------------

const hexDigest = (seed: string): string => createHash("sha256").update(seed).digest("hex");

const refutationFixture = (suffix: string): RefutationFixture =>
  refutationPanelFixture(`run.verdict-fold.ref.${suffix}`, ["reproduction", "intent"]);

const verdictText = (fixture: RefutationFixture, index: number, lens: string = fixture.authority.lenses[index]!): string => JSON.stringify({
  criterion: lens,
  verdicts: fixture.authority.findings.map(({ id }) => ({
    finding_id: id,
    verdict: "upheld",
    reasoning: "the packet still exhibits the finding",
  })),
});

/** A single call refused at the tool, the final message accepted over it. */
const OVER_REFUSAL: AcceptedSource = { source: "extraction", emissionRefusal: { code: "invalid-schema", message: "verdict must be upheld or refuted" } };

const submit = (state: RefutationPanelState, fixture: RefutationFixture, index: number, rawJson: unknown, source: AcceptedSource) =>
  value(submitRefutationVerdict(state, publicationResolver, panelRequestIdentity(fixture.requests[index]!), rawJson, source));

const refutationHistoryValue = (fixture: RefutationFixture) => ({
  criterion: fixture.authority.lenses[0],
  entries: fixture.authority.findings.map(({ id }) => ({
    findingId: id,
    verdict: "upheld",
    reasoning: "the packet still exhibits the finding",
  })),
});

describe("a verdict submitted with its accepted source", () => {
  it.each([
    ["the emission tool", emissionSource("tool-call-verifier-1")],
    ["the final message", EXTRACTION_SOURCE],
    ["the final message over a refused call", OVER_REFUSAL],
  ])("records %s on the accepted event, beside the same verdict", (_label, source) => {
    const fixture = refutationFixture(`accepted-${source.source}-${"emissionRefusal" in source}`);
    const submitted = submit(startPersistentRefutationPanel(fixture.authority).state, fixture, 0, verdictText(fixture, 0), source);
    const event = submitted.recordedEvent!;
    if (event.type !== "refutation-verdict-accepted") throw new Error(`expected acceptance, got ${event.type}`);
    expect(event.source).toEqual(source);
    expect(event.value.criterion).toBe(fixture.authority.lenses[0]);
    expect(event.value.entries).toHaveLength(2);
  });

  it.each([
    ["the emission tool", emissionSource("tool-call-foreign"), /^emission tool call tool-call-foreign produced a refutation verdict that refuses its authoritative parse: refutation criterion/],
    ["the final message", EXTRACTION_SOURCE, /^refutation criterion/],
  ])("keeps the lens join whatever the source: a foreign lens from %s is refused", (_label, source, message) => {
    const fixture = refutationFixture(`foreign-lens-${source.source}`);
    const submitted = submit(startPersistentRefutationPanel(fixture.authority).state, fixture, 0, verdictText(fixture, 0, "blast-radius"), source);
    expect(submitted.recordedEvent).toMatchObject({
      type: "refutation-verdict-rejected", category: "result-binding-mismatch", message: expect.stringMatching(message),
    });
  });

  it("names both causes when the message accepted over a refused call is refused too (AD-9)", () => {
    const fixture = refutationFixture("refused-both");
    const submitted = submit(startPersistentRefutationPanel(fixture.authority).state, fixture, 0, "not json at all", OVER_REFUSAL);
    const event = submitted.recordedEvent!;
    if (event.type !== "refutation-verdict-rejected") throw new Error(`expected rejection, got ${event.type}`);
    expect(event.category).toBe("malformed-result");
    expect(event.message).toContain("emission arguments were refused [invalid-schema]: verdict must be upheld or refuted");
    expect(event.message).toContain("refutation verdict is not valid JSON");
  });
});

// ---------------------------------------------------------------------------
// Durable accepted-event source arm: projection, validation, replay
// ---------------------------------------------------------------------------

const historicalRefutationEvent = (fixture: RefutationFixture, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  type: "refutation-verdict-accepted",
  request: panelRequestIdentity(fixture.requests[0]!),
  value: refutationHistoryValue(fixture),
  ...extra,
});

describe("the durable accepted-event source arm", () => {
  it("projects a historical accepted event without a source arm as extraction", () => {
    const fixture = refutationFixture("historical");
    const { state } = startPersistentRefutationPanel(fixture.authority);
    const parsedEvent = value(parsePersistentRefutationPanelEvent(state, historicalRefutationEvent(fixture), publicationResolver));
    expect(parsedEvent.type === "refutation-verdict-accepted" ? parsedEvent.source : null).toEqual({ source: "extraction" });
  });

  it("refuses malformed present-day source arms instead of calling them historical absence", () => {
    const fixture = refutationFixture("malformed-arm");
    const { state } = startPersistentRefutationPanel(fixture.authority);
    const malformedArms = [
      { source: { source: "emission-tool" } },
      { source: { source: "emission-tool", toolCallId: "call", producerKind: "refutation-verdict", emissionSchemaVersion: "v1", schemaDigest: "not-a-digest" } },
      { source: { source: "emission-tool", toolCallId: "call", producerKind: "refutation-verdict", schemaDigest: hexDigest("d") } },
      { source: { source: "extraction", toolCallId: "call" } },
      { source: { source: "extraction", emissionRefusal: { code: "x" } } },
      { source: { source: "something-else" } },
      { source: "extraction" },
    ];
    for (const arm of malformedArms) {
      const refused = parsePersistentRefutationPanelEvent(state, historicalRefutationEvent(fixture, arm), publicationResolver);
      expect(refused.ok, JSON.stringify(arm)).toBe(false);
      if (refused.ok) throw new Error("unreachable");
      expect(refused.error.kind).toBe("malformed-event");
    }
  });

  it("replays a recorded emission source arm into a fresh panel verbatim", () => {
    const fixture = refutationFixture("replay-arm");
    const started = startPersistentRefutationPanel(fixture.authority);
    const submitted = submit(started.state, fixture, 0, verdictText(fixture, 0), emissionSource("call-replay-arm"));
    const recorded = submitted.recordedEvent!;
    // The recorded event replays into a fresh panel: the projected arm is the
    // SAME source, and the slot re-accepts from the replayed event alone.
    const reparsed = value(parsePersistentRefutationPanelEvent(started.state, JSON.parse(JSON.stringify(recorded)), publicationResolver));
    expect(reparsed.type === "refutation-verdict-accepted" ? reparsed.source : null).toEqual(recorded.type === "refutation-verdict-accepted" ? recorded.source : null);
    const reducedStep = value(reducePersistentRefutationPanel(started.state, reparsed));
    expect(reducedStep.state.slots[0]?.status).toBe("accepted");
  });

  it("round-trips a checkpoint whose event prefix carries emission source arms", () => {
    const fixture = refutationFixture("checkpoint-parse");
    let step = startPersistentRefutationPanel(fixture.authority);
    step = submit(step.state, fixture, 0, verdictText(fixture, 0), emissionSource("call-cp"));
    const emissionEvent = step.recordedEvent!;
    step = submit(step.state, fixture, 1, verdictText(fixture, 1), EXTRACTION_SOURCE);
    const extractionEvent = step.recordedEvent!;
    const completed = value(completePersistentRefutationPanel(step.state, publicationResolver));
    const tallyEvent = completed.recordedEvent!;
    const checkpoint = value(refutationPanelCheckpoint(completed.state, [emissionEvent, extractionEvent, tallyEvent], publicationResolver));
    const replayed = value(parseRefutationPanelCheckpointRecord(JSON.parse(JSON.stringify(checkpoint)), publicationResolver)).step;
    expect(replayed.state.stage).toBe("done");
    const persistedEvents = JSON.parse(JSON.stringify(checkpoint.events)) as readonly { type?: string; source?: { toolCallId?: string } }[];
    const persistedEmission = persistedEvents.find((event) => event.type === "refutation-verdict-accepted" && event.source?.toolCallId === "call-cp");
    expect(persistedEmission).toBeDefined();
    // The reloaded prefix keeps the emission arm exactly as it was recorded.
    expect(replayed.state.stage === "done" && replayed.state.decision.verdicts).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(checkpoint.events))[0]).toEqual(JSON.parse(JSON.stringify(emissionEvent)));
  });
});

const arbitrarySource = fc.oneof<fc.Arbitrary<AcceptedSource>[]>(
  fc.constant(EXTRACTION_SOURCE),
  fc.constant(OVER_REFUSAL),
  fc.stringMatching(/^call-[a-z0-9]{1,8}$/).map(emissionSource),
);

describe("property: a source never decides a verdict", () => {
  it("accepts and refuses exactly the same bytes whatever source they came from", () => {
    const fixture = refutationFixture("property");
    const { state } = startPersistentRefutationPanel(fixture.authority);
    const bytes = fc.oneof(
      fc.constantFrom("reproduction", "intent", "blast-radius").map((lens) => verdictText(fixture, 0, lens)),
      fc.string({ maxLength: 40 }),
    );
    fc.assert(fc.property(bytes, arbitrarySource, (raw, source) => {
      const fromSource = submit(state, fixture, 0, raw, source);
      const plain = submit(state, fixture, 0, raw, EXTRACTION_SOURCE);
      expect(fromSource.recordedEvent!.type).toBe(plain.recordedEvent!.type);
      expect(fromSource.state.slots.map(({ status }) => status)).toEqual(plain.state.slots.map(({ status }) => status));
    }), { numRuns: 60 });
  });
});
