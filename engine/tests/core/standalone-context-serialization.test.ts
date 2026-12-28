import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  buildContextPacket, buildStandaloneReviewerContextPacketV3, encodeByteSection, serializeStandaloneReviewerContextPacketV3, type ByteSection,
} from "../../src/core/context-packets";
import { artifactDigestOfBytes, sha256Bytes } from "../../src/core/digest";
import { frozenSourceFile } from "../../src/core/frozen-source-file";
import { parseArtifactByteLength, parseRequestId } from "../../src/core/orchestration-contract";
import {
  admitStandaloneSuccessorPacketSize, standaloneSuccessorPackets, SUCCESSOR_SOURCE_FILE_BYTES, successorSourceSnapshot,
} from "../../src/handlers/helpers/programs/standalone-successor-source";
import { renderStandaloneFrozenSource, renderSuccessorFrozenSource, STANDALONE_FROZEN_SOURCE_SECTION, type SuccessorFrozenFile } from "../../src/core/standalone-frozen-source";
import { prepareStandaloneLineageSource, prepareStandaloneSuccessor } from "../../src/core/standalone-review";
import { standaloneFixture } from "../fixtures/standalone-remediation-authority";
import type { RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { publishStandalonePanelView, wrapStandalonePanelLine } from "../../src/orchestration/standalone-panel-context";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { value } from "../fixtures/parse-result";
import { successorFrozenFile as successorFile } from "../fixtures/successor-frozen-file";
describe("immutable successor section serialization", () => {
  it("conserves exact canonical JSON bytes across repeated packets and round trips", () => {
    fc.assert(fc.property(fc.string(), text => {
      const section = value(encodeByteSection("fixture", text));
      for (const role of ["code-reviewer", "type-design-analyzer"] as const) {
        const packet = value(buildStandaloneReviewerContextPacketV3({ requestId: value(parseRequestId(`request:${role}`)),
          role, requiredSkill: "none", fixedContext: [section], variableContext: [] }));
        const expected = JSON.stringify(packet);
        expect(value(serializeStandaloneReviewerContextPacketV3(packet))).toBe(expected);
        expect(value(serializeStandaloneReviewerContextPacketV3(packet))).toBe(expected);
        expect(value(serializeStandaloneReviewerContextPacketV3(JSON.parse(expected)))).toBe(expected);
        const changed = { ...packet, fixedContext: [{ ...section, bytes: [...section.bytes, 0] }, ...packet.fixedContext.slice(1)] };
        expect(serializeStandaloneReviewerContextPacketV3(changed).ok).toBe(false);
        expect(Object.isFrozen(section.bytes)).toBe(true);
      }
    }), { numRuns: 30 });
  });

  it("refuses a component-bounded packet whose exact byte-array serialization exceeds retained reads", () => {
    const section = value(encodeByteSection("fixture", "😀".repeat(1_048_576)));
    expect(section.byteLength).toBe(4_194_304);
    const packet = value(buildStandaloneReviewerContextPacketV3({
      requestId: value(parseRequestId("request:serialized-budget")),
      role: "code-reviewer",
      requiredSkill: "none",
      fixedContext: [],
      variableContext: [section],
    }));
    const serialized = value(serializeStandaloneReviewerContextPacketV3(packet));
    expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(16_777_216);
    expect(admitStandaloneSuccessorPacketSize(packet)).toEqual({
      ok: false,
      message: "successor packet exceeds 16777216 serialized byte budget",
    });
  });

  it("refuses amplified serialization through the production successor packet constructor", () => {
    const prior = value(prepareStandaloneLineageSource(
      standaloneFixture(undefined, true).input.standaloneResult,
      "/owned/predecessor",
    ));
    const prepared = value(prepareStandaloneSuccessor(prior, new TextEncoder().encode(JSON.stringify({
      runId: "run.serialized-production-budget",
      snapshot: prior.scope.map(path => ({ kind: "absent", path })),
      reviewers: prior.reviewers,
    })), { kind: "historical-decision-unavailable" }));
    const current = value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, renderSuccessorFrozenSource("a".repeat(40),
      prepared.snapshot.map(({ path }) => ({ path, kind: "absent", digest: null, byteLength: 0 })))));
    const amplified = Array.from({ length: 24 }, (_, index) =>
      value(encodeByteSection(`amplified-${index}`, "😀".repeat(43_510))));

    const packets = standaloneSuccessorPackets(prepared, current, amplified);
    if (packets.ok) {
      const serialized = value(serializeStandaloneReviewerContextPacketV3(packets.value.packets[0]!));
      throw new Error(`production constructor admitted ${Buffer.byteLength(serialized, "utf8")} serialized bytes`);
    }
    expect(packets.message).toBe("successor packet exceeds 16777216 serialized byte budget");
  });

  it("proves a snapshot only from the frozen source section its label, length and digest all name", () => {
    const scope = ["src/a.ts"];
    const section = value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION,
      renderSuccessorFrozenSource("a".repeat(40), [{ path: "src/a.ts", kind: "absent", digest: null, byteLength: 0 }])));
    expect(successorSourceSnapshot(section, scope)).toEqual({ ok: true, value: [{ kind: "absent", path: "src/a.ts" }] });
    // One fact wrong at a time, so none is checked only beside another.
    for (const forged of [
      { ...section, label: "wave-frozen-source" },
      { ...section, byteLength: value(parseArtifactByteLength(section.byteLength + 1)) },
      { ...section, digest: artifactDigestOfBytes(new Uint8Array()) },
    ]) {
      expect(successorSourceSnapshot(forged, scope)).toEqual({ ok: false, message: "frozen successor source section identity differs from its exact bytes" });
    }
  });

  const HEAD = "a".repeat(40);
  const snapshotOf = (text: string, scope: readonly string[]) =>
    successorSourceSnapshot(value(encodeByteSection(STANDALONE_FROZEN_SOURCE_SECTION, text)), scope);

  it("reads the snapshot of every file a successor's section holds, in its order", () => {
    const one = Buffer.from("one\n");
    const files = [successorFile("b.sh", one, "100755"), successorFile("a.ts", new Uint8Array()), successorFile("c.ts", null)];
    for (const head of [HEAD, "b".repeat(64)]) {
      expect(snapshotOf(renderSuccessorFrozenSource(head, files), ["b.sh", "a.ts", "c.ts"])).toEqual({ ok: true, value: [
        { kind: "present", path: "b.sh", digest: sha256Bytes(one), mode: "100755" },
        { kind: "present", path: "a.ts", digest: sha256Bytes(new Uint8Array()), mode: "100644" },
        { kind: "absent", path: "c.ts" },
      ] });
    }
  });

  it.each<[string, string, readonly string[], string]>([
    ["an independent review's source", renderStandaloneFrozenSource(HEAD, [frozenSourceFile("a.ts", null)]), ["a.ts"],
      "frozen successor source is not a successor's: version 2 with an exact head revision"],
    ["a head that is no exact revision", renderSuccessorFrozenSource(`${HEAD}b`, [successorFile("a.ts", null)]), ["a.ts"],
      "frozen successor source is not a successor's: version 2 with an exact head revision"],
    ["the selected files in another order", renderSuccessorFrozenSource(HEAD, [successorFile("b.ts", null), successorFile("a.ts", null)]), ["a.ts", "b.ts"],
      "frozen successor source scope differs"],
    ["fewer files than were selected", renderSuccessorFrozenSource(HEAD, [successorFile("a.ts", null)]), ["a.ts", "b.ts"],
      "frozen successor source scope differs"],
    ["a file its digest does not name", renderSuccessorFrozenSource(HEAD, [{ ...successorFile("a.ts", Buffer.from("x")), digest: "f".repeat(64) } as SuccessorFrozenFile]), ["a.ts"],
      "standalone-frozen-source file 0 content differs from its digest or length"],
    ["text that is not JSON", "{", ["a.ts"],
      "Reviewer payload must be exactly one strict JSON object. Parse error: CloseBraceExpected at position 1 (line 1, column 2)"],
    ["a path no selection can name", renderSuccessorFrozenSource(HEAD, [successorFile("../a.ts", null)]), ["../a.ts"],
      "frozen successor source has invalid paths"],
  ])("refuses a successor section that holds %s", (_name, text, scope, message) => {
    expect(snapshotOf(text, scope)).toEqual({ ok: false, message });
  });

  it("admits files at exactly the byte budgets, and none a byte over either", () => {
    const paths = ["a", "b", "c", "d"];
    const full = paths.map((path) => successorFile(path, Buffer.alloc(SUCCESSOR_SOURCE_FILE_BYTES)));
    const over = { ok: false, message: "frozen successor source exceeds its byte budget" };
    expect(snapshotOf(renderSuccessorFrozenSource(HEAD, full), paths).ok).toBe(true);
    expect(snapshotOf(renderSuccessorFrozenSource(HEAD, [...full, successorFile("e", Buffer.from("x"))]), [...paths, "e"])).toEqual(over);
    expect(snapshotOf(renderSuccessorFrozenSource(HEAD, [successorFile("a", Buffer.alloc(SUCCESSOR_SOURCE_FILE_BYTES + 1))]), ["a"])).toEqual(over);
  });

  it("shows a panel the frozen source of its own packet and of its predecessor's, wherever each packet holds it", async () => {
    const root = canonicalTempDir("loom-panel-view-");
    try {
      const text = (label: string, raw: string) => value(encodeByteSection(label, raw));
      const packetOf = (id: string, fixedContext: readonly ByteSection[], variableContext: readonly ByteSection[]) => value(buildContextPacket({
        requestId: value(parseRequestId(id)), role: "review-verifier-agent", requiredSkill: "none", outputContract: "Judge.", fixedContext, variableContext }));
      const frozen = (content: string) => text(STANDALONE_FROZEN_SOURCE_SECTION, renderStandaloneFrozenSource("a".repeat(40), [frozenSourceFile("src/a.ts", Buffer.from(content))]));
      // A section before the frozen source, with no file in it.
      const note = text("fixed-note", '{"files":[]}');
      const predecessor = packetOf("request:predecessor", [note, frozen("before the fix")], []);
      const path = join(root, "predecessor.json");
      const bytes = Buffer.from(JSON.stringify(predecessor));
      writeFileSync(path, bytes);
      const reference = JSON.stringify({ encoding: "published-packet-reference", purpose: "v1-v2", path, byteLength: bytes.length, digest: sha256Bytes(bytes) });
      const packet = packetOf("request:panel", [note], [text("variable-note", '{"files":[]}'), frozen("after the fix"), text(`predecessor-context:${predecessor.digest}`, reference)]);

      const published: string[] = [];
      await publishStandalonePanelView({ publishArtifactSet: async (artifacts: readonly Readonly<{ bytes: readonly number[] }>[]) => {
        published.push(...artifacts.map((artifact) => Buffer.from(artifact.bytes).toString("utf8")));
        return { ok: true, value: undefined };
      } } as unknown as RunDirHandle, packet);
      expect(published).toHaveLength(1);
      const [, current, previous] = published[0]!.split(/^# (?:Current|Predecessor) frozen source$/m);
      expect(current).toContain("after the fix");
      expect(previous).toContain("before the fix");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wraps display lines without splitting astral Unicode characters", () => {
    const original = `${"a".repeat(4095)}😀tail`;
    const chunks = wrapStandalonePanelLine(original);
    expect(chunks.join("")).toBe(original);
    expect(chunks.every(chunk => chunk.length <= 4096)).toBe(true);
    expect(Buffer.from(chunks.join("\n"), "utf8").toString("utf8")).not.toContain("�");
  });
});
