import { describe, expect, expectTypeOf, it } from "vitest";
import fc from "fast-check";
import {
  prepareStandaloneLineageSource,
  prepareStandaloneDisposition,
  prepareStandaloneSuccessor,
  readPublishedStandaloneDisposition,
  type PreparedStandaloneDisposition,
} from "../../src/core/standalone-review";
import { standaloneOriginReference, findingOf } from "../../src/core/standalone-finding-origin";
import { type PublishedStandaloneDisposition } from "../../src/core/standalone-review-model";
import { parseStandaloneDispositionStartBytes, parseStandaloneDispositionStartInput, parseRegisteredStandaloneDispositionProgram, registerStandaloneDisposition,
  startStandaloneDisposition, reduceStandaloneDisposition, standaloneDispositionReceipt, checkStandaloneDispositionCheckpoint, withFixRoundConvergence } from "../../src/core/standalone-disposition-machine";
import { standaloneFixture } from "../fixtures/standalone-remediation-authority";
import { value } from "../fixtures/parse-result";
import { dispositionPublicationFixture, firstRoundDeclaration, fixRoundConvergenceFixture } from "../fixtures/standalone-disposition-publication";
import { nonEmptyOf } from "../../src/core/orchestration-contract";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const source = value(prepareStandaloneLineageSource(standaloneFixture(["a.ts"], false,
  { firstTranscript: "CRITICAL_COUNT: 0\nADVISORY_COUNT: 1\nADVISORY: bounded advisory" }).input.standaloneResult, "/owned/source"));
function fixture(reason = "Declared reason") {
  const declared = firstRoundDeclaration(source.publication,
    source.inventory.map(row => ({ origin: standaloneOriginReference(row.origin), decision: "accepted" as const, reason })));
  const convergence = fixRoundConvergenceFixture(nonEmptyOf(source.publication));
  const record = { ...declared.record, convergence };
  const prepared = value(prepareStandaloneDisposition(source, bytes(record)));
  const start = value(parseStandaloneDispositionStartBytes(bytes(declared)));
  const input = value(withFixRoundConvergence(start, convergence));
  const registration = value(registerStandaloneDisposition("run.policy", input));
  return { prepared, declared, input, registration };
}

describe("durable standalone disposition lifecycle and nominal policy", () => {
  it("preparation alone can neither correct nor select policy; copied publication authority is refused", () => {
    const f = fixture();
    const correction = bytes({ ...f.prepared.record, revision: { kind: "correction", previousDigest: f.prepared.digest } });
    const selection = bytes({ runId: "run.next", snapshot: [{ kind: "absent", path: "a.ts" }], reviewers: source.reviewers });
    const published = dispositionPublicationFixture(f.prepared).published;
    for (const hostile of [f.prepared as unknown as PublishedStandaloneDisposition, { ...published }]) {
      expect(prepareStandaloneDisposition(source, correction, hostile).ok).toBe(false);
      expect(prepareStandaloneSuccessor(source, selection, { kind: "selected-record", disposition: hostile }).ok).toBe(false);
    }
    expect(prepareStandaloneDisposition(source, correction, published).ok).toBe(true);
    expect(prepareStandaloneSuccessor(source, selection, { kind: "selected-record", disposition: published }).ok).toBe(true);
    expectTypeOf<PreparedStandaloneDisposition>().not.toMatchTypeOf<PublishedStandaloneDisposition>();
  });
  it("rejects a critical from the same authentic mixed source rather than only foreign origins", () => {
    const mixed = value(prepareStandaloneLineageSource(standaloneFixture(["a.ts"], true, {
      firstTranscript: "CRITICAL_COUNT: 1\nADVISORY_COUNT: 1\nCRITICAL: original blocking assertion\nADVISORY: original optional assertion",
    }).input.standaloneResult, "/owned/mixed"));
    const advisory = mixed.inventory.find(row => findingOf(row).severity === "advisory")!;
    const critical = mixed.inventory.find(row => findingOf(row).severity === "critical")!;
    const record = { ...firstRoundDeclaration(mixed.publication,
      [{ origin: standaloneOriginReference(advisory.origin), decision: "dismissed", reason: "Parent policy, not adjudication" }]).record,
      convergence: fixRoundConvergenceFixture(nonEmptyOf(mixed.publication), { survivingCriticals: 1 }) };
    expect(prepareStandaloneDisposition(mixed, bytes(record)).ok).toBe(true);
    expect(prepareStandaloneDisposition(mixed, bytes({ ...record, entries: [{ ...record.entries[0], origin: standaloneOriginReference(critical.origin) }] })).ok).toBe(false);
    expect(prepareStandaloneDisposition(mixed, bytes({ ...record, entries: [...record.entries, { ...record.entries[0], origin: standaloneOriginReference(critical.origin) }] })).ok).toBe(false);
  });
  it("refuses to publish a structurally identical declaration this process never prepared, before reading any evidence", () => {
    const f = fixture();
    const publication = dispositionPublicationFixture(f.prepared);
    const copied = { ...f.prepared } as PreparedStandaloneDisposition;
    let reads = 0;
    expect(readPublishedStandaloneDisposition(copied, publication.reference, (lookup) => {
      reads++;
      return publication.reader(lookup);
    })).toEqual({ ok: false, error: { kind: "standalone-lineage-rejected", code: "invalid-disposition", message: "Publication requires a prepared declaration." } });
    expect(reads).toBe(0);
  });
  it("requires exact actual reader evidence, not internally consistent changed bytes, Run, effect or receipt", () => {
    const f = fixture();
    const publication = dispositionPublicationFixture(f.prepared);
    expect(readPublishedStandaloneDisposition(f.prepared, publication.reference, () => ({ ok: false, error: { message: "absent" } })).ok).toBe(false);
    for (const receipt of [{ ...publication.receipt, runId: "run.foreign" }, { ...publication.receipt, effectId: "effect:foreign" },
      { ...publication.receipt, artifacts: [] }, { ...publication.receipt, artifacts: [{ ...publication.receipt.artifacts[0], digest: "f".repeat(64) }] }]) {
      expect(readPublishedStandaloneDisposition(f.prepared, publication.reference, () => ({ ok: true, value: { recordBytes: publication.recordBytes, receipt } })).ok).toBe(false);
    }
    expect(readPublishedStandaloneDisposition(f.prepared, publication.reference, () => ({ ok: true, value: { recordBytes: bytes({ ...f.prepared.record, provenance: "PROVEN" }), receipt: publication.receipt } })).ok).toBe(false);
  });
  it("round trips registration and idempotently reconciles every legal crash prefix", () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 80 }).filter(text => text.trim() !== ""), reason => {
      const f = fixture(reason);
      expect(parseRegisteredStandaloneDispositionProgram(JSON.parse(JSON.stringify(f.registration)))).toEqual({ ok: true, value: f.registration });
      const registered = startStandaloneDisposition(f.registration);
      const artifact = value(reduceStandaloneDisposition(f.registration, registered, { kind: "artifact-published" }));
      const receipt = standaloneDispositionReceipt(f.registration);
      expect(reduceStandaloneDisposition(f.registration, registered, { kind: "receipt-recorded", receipt }).ok).toBe(false);
      const done = value(reduceStandaloneDisposition(f.registration, artifact, { kind: "receipt-recorded", receipt }));
      expect(reduceStandaloneDisposition(f.registration, done, { kind: "receipt-recorded", receipt })).toEqual({ ok: true, value: done });
      expect(reduceStandaloneDisposition(f.registration, done, { kind: "artifact-published" })).toEqual({ ok: true, value: done });
      for (const checkpoint of [null, registered, artifact, done]) expect(checkStandaloneDispositionCheckpoint(f.registration, done, checkpoint).ok).toBe(true);
      expect(checkStandaloneDispositionCheckpoint(f.registration, artifact, done).ok).toBe(false);
      expect(checkStandaloneDispositionCheckpoint(f.registration, registered, artifact).ok).toBe(false);
      expect(checkStandaloneDispositionCheckpoint(f.registration, done, { ...done, registrationDigest: "f".repeat(64) }).ok).toBe(false);
    }), { seed: 5201, numRuns: 50 });
  });
  it("refuses unknown fields, malformed explicit correction relations, duplicate keys and oversized byte ingress", () => {
    const f = fixture();
    let getters = 0;
    const getter = { enumerable: true, get() { getters++; throw Error("hostile getter"); } };
    for (const input of [
      { ...f.input, source: Object.defineProperty({ ...f.input.source }, "locator", getter) },
      { ...f.input, record: Object.defineProperty({ ...f.input.record }, "entries", getter) },
      { ...f.input, record: { ...f.input.record, revision: Object.defineProperty({}, "kind", getter) } },
      { ...f.input, record: { ...f.input.record, entries: [Object.defineProperty({}, "origin", getter)] } },
    ]) expect(parseStandaloneDispositionStartInput(input).ok).toBe(false);
    expect(getters).toBe(0);
    for (const input of [{ ...f.declared, previous: {} }, { ...f.declared, extra: true }, { ...f.declared, previous: dispositionPublicationFixture(f.prepared).reference },
      { ...f.declared, record: { ...f.declared.record, revision: { kind: "correction", previousDigest: f.prepared.digest } } }]) expect(parseStandaloneDispositionStartBytes(bytes(input)).ok).toBe(false);
    expect(parseRegisteredStandaloneDispositionProgram({ ...f.registration, registrationDigest: "f".repeat(64) }).ok).toBe(false);
    expect(parseStandaloneDispositionStartBytes(new Uint8Array(16_777_217)).ok).toBe(false);
    expect(parseStandaloneDispositionStartBytes(new TextEncoder().encode('{"source":null,"source":null}')).ok).toBe(false);
    fc.assert(fc.property(fc.uint8Array({ maxLength: 1024 }), raw => { expect(typeof parseStandaloneDispositionStartBytes(raw).ok).toBe("boolean"); }), { seed: 5202, numRuns: 50 });
  });
  it("takes a v2 declaration on stdin, refuses v1 and a declared convergence there, and reads v1 and v2 registrations", () => {
    const f = fixture();
    const message = (raw: unknown) => { const parsed = parseStandaloneDispositionStartBytes(bytes(raw)); return parsed.ok ? null : parsed.error.message; };
    expect(value(parseStandaloneDispositionStartBytes(bytes(f.declared))).record).toEqual(f.declared.record);
    const { round: _round, ...withoutRound } = f.declared.record;
    const v1 = { ...withoutRound, schemaVersion: 1, entries: f.declared.record.entries.map(({ instruction: _instruction, ...entry }) => entry) };
    expect(message({ ...f.declared, record: v1 })).toMatch(/^a new disposition record is schemaVersion 2: name its Fix Round in round/);
    expect(message({ ...f.declared, record: f.input.record })).toBe("a declared disposition carries no convergence; the engine computes it when it publishes");
    // A malformed declaration names the field the schema refused.
    expect(message({ ...f.declared, record: withoutRound })).toMatch(/^DECLARED disposition is malformed: round: /);
    expect(message({ ...f.declared, record: { ...f.declared.record, entries: [{ ...f.declared.record.entries[0], instruction: "" }] } }))
      .toMatch(/^DECLARED disposition is malformed: entries\.0\.instruction: /);
    // program.json of a Run registered before v2, and of one registered now.
    expect(value(parseStandaloneDispositionStartInput({ ...f.declared, record: v1 })).record.schemaVersion).toBe(1);
    expect(parseStandaloneDispositionStartInput(f.input)).toEqual({ ok: true, value: f.input });
    expect(parseStandaloneDispositionStartInput(f.declared).ok).toBe(false);
  });
  it("quotes a broken Fix Round rule, and says why a stored report that is not its rounds' rebuild is refused", () => {
    const f = fixture();
    const later = { ...f.input.record, round: { kind: "later", previous: dispositionPublicationFixture(f.prepared).reference } };
    const rule = "A later Fix Round's convergence covers the rounds before it as well.";
    expect(parseStandaloneDispositionStartInput({ ...f.input, record: later })).toEqual({ ok: false, error: { message: rule } });
    expect(prepareStandaloneDisposition(source, bytes(later))).toEqual({ ok: false,
      error: { kind: "standalone-lineage-rejected", code: "invalid-disposition", message: rule } });
    const convergence = fixRoundConvergenceFixture(nonEmptyOf(source.publication));
    const report = JSON.parse(JSON.stringify(convergence.report)) as Record<string, unknown>;
    const edited = { ...report, advisoryDefault: report.advisoryDefault === "deferred" ? "triage-on-merit" : "deferred" };
    const tampered = { ...f.input.record, convergence: { ...convergence, report: edited } };
    expect(prepareStandaloneDisposition(source, bytes(tampered))).toEqual({ ok: false, error: { kind: "standalone-lineage-rejected", code: "invalid-disposition",
      message: "Disposition record must contain complete bounded DECLARED policy: its convergence report is invalid (the report differs from the one its rounds give)." } });
  });
});
