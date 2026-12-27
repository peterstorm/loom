import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { parseStandaloneSuccessorStartInput, parseStandaloneSuccessorRegistration } from "../../../../src/handlers/helpers/programs/standalone-successor-registration";
import { parseStandaloneStartInput, parseRegisteredFacadeProgram } from "../../../../src/handlers/helpers/programs/registration";
import { encodeByteSection } from "../../../../src/core/context-packets";
import { STANDALONE_REVIEWER_PROTOCOL_V3 } from "../../../../src/core/standalone-lineage-contract";
import { REVIEWER_PROTOCOL_V2 } from "../../../../src/core/reviewer-contract";
const input = { schemaVersion: 3, kind: "types", files: ["a.ts"], dryRun: false,
  successor: { source: { locator: "/owned/source", runId: "source", resultDigest: "a".repeat(64) },
    disposition: { kind: "selected-record", publication: { locator: "/owned/policy", runId: "policy", dispositionDigest: "b".repeat(64) } } } };

describe("explicit bounded successor registration ingress", () => {
  it("keeps independent issuance unversioned and Wave v2; only exact standalone v3 input selects successors", () => {
    expect(parseStandaloneStartInput({ kind: "types", files: ["a.ts"], dryRun: false })).toEqual({ ok: true, value: { kind: "types", files: ["a.ts"], dryRun: false } });
    expect(parseStandaloneStartInput(input).ok).toBe(true);
    expect(parseRegisteredFacadeProgram({ schemaVersion: 3, reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "a".repeat(64) }).kind).toBe("invalid");
    expect(parseRegisteredFacadeProgram({ schemaVersion: 2, reviewerProtocol: REVIEWER_PROTOCOL_V2, kind: "wave-gate", input: { wave: 1 }, taskIds: ["T1"], authorityDigest: "a".repeat(64) }).kind).toBe("registered");
    for (const raw of [{ ...input, schemaVersion: 2 }, { ...input, files: null }, { ...input, dryRun: true },
      { ...input, successor: { ...input.successor, disposition: null } }, { ...input, files: ["a.ts", "a.ts"] },
      { ...input, files: ["../outside.ts"] }]) expect(parseStandaloneSuccessorStartInput(raw).ok, JSON.stringify(raw)).toBe(false);
    const ordered = { ...input, files: ["b.ts", "a.ts"] };
    expect(parseStandaloneSuccessorStartInput(ordered)).toEqual({ ok: true, value: ordered });
  });
  it("starts a plan-design review only over exactly one named file, and never as a successor", () => {
    const plan = { kind: "plan-design", files: [".claude/plans/feature.md"], dryRun: false };
    expect(parseStandaloneStartInput(plan)).toEqual({ ok: true, value: plan });
    for (const files of [null, [".claude/plans/feature.md", "src/a.ts"]]) {
      expect(parseStandaloneStartInput({ ...plan, files })).toEqual({
        ok: false, message: "standalone-review kind plan-design requires files to name exactly the plan" });
    }
    expect(parseStandaloneSuccessorStartInput({ ...input, kind: "plan-design" })).toEqual({
      ok: false, message: "a plan-design review has no successor; start a fresh plan-design review of the edited plan" });
  });
  it.each<[string, unknown, unknown, string]>([
    ["an unknown kind over a valid scope", "bogus", ["a.ts"], "successor kind or bounded explicit scope is invalid"],
    ["an unknown kind over an invalid scope", "bogus", "a.ts", "successor kind or bounded explicit scope is invalid"],
    ["a kind that is not text", 7, ["a.ts"], "successor kind or bounded explicit scope is invalid"],
    ["a refused kind over an invalid scope", "plan-design", "a.ts",
      "a plan-design review has no successor; start a fresh plan-design review of the edited plan"],
    ["a refused kind over an oversized scope", "plan-design", Array.from({ length: 4097 }, (_, i) => `a${i}.ts`),
      "a plan-design review has no successor; start a fresh plan-design review of the edited plan"],
    ["an allowed kind over a scope that is not a list", "types", "a.ts", "successor kind or bounded explicit scope is invalid"],
    ["an allowed kind over an oversized scope", "types", Array.from({ length: 4097 }, (_, i) => `a${i}.ts`),
      "successor kind or bounded explicit scope is invalid"],
  ])("refuses %s in order: unknown kind, then a kind with no successor, then the scope", (_label, kind, files, message) => {
    expect(parseStandaloneSuccessorStartInput({ ...input, kind, files })).toEqual({ ok: false, message });
  });

  it("preserves exact explicit source and policy identities for arbitrary valid SHA-256 references", () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), bytes => {
      const digest = Buffer.from(bytes).toString("hex");
      const raw = { ...input, successor: { ...input.successor, source: { ...input.successor.source, resultDigest: digest } } };
      const parsed = parseStandaloneSuccessorStartInput(raw);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) { expect(parsed.value).toEqual(raw); expect(Object.isFrozen(parsed.value.successor.source)).toBe(true); }
    }));
  });
  it("refuses accessors without evaluating them, unknown fields, oversized scopes and missing frozen authority", () => {
    let reads = 0;
    const source = { ...input.successor.source };
    Object.defineProperty(source, "resultDigest", { enumerable: true, get() { reads += 1; return "a".repeat(64); } });
    expect(parseStandaloneSuccessorStartInput({ ...input, successor: { ...input.successor, source } }).ok).toBe(false);
    expect(reads).toBe(0);
    expect(parseStandaloneSuccessorStartInput({ ...input, files: Array.from({ length: 4097 }, (_, i) => `a${i}.ts`) }).ok).toBe(false);
    expect(parseStandaloneSuccessorStartInput({ ...input, latest: true }).ok).toBe(false);
    expect(parseStandaloneSuccessorRegistration({ schemaVersion: 3, kind: "standalone-review", reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3, input, authority: {} }).ok).toBe(false);
  });

  it("admits the exact encoded frozen-source shape and refuses every byte shape the shared packet grammar refuses", () => {
    // The section byte grammar is owned by the packet core; the registration
    // adapter consumes it. This pin keeps the successor path from drifting:
    // the exact encoded section is admitted, and each hostile byte shape the
    // packet parser refuses collapses to the same registration refusal.
    const section = encodeByteSection("standalone-frozen-source", JSON.stringify({ kind: "fixture" }));
    if (!section.ok) throw new Error(section.error.message);
    const registration = (bytes: unknown) => ({
      schemaVersion: 3,
      kind: "standalone-review",
      reviewerProtocol: STANDALONE_REVIEWER_PROTOCOL_V3,
      input,
      authority: {},
      currentSource: { label: "standalone-frozen-source", bytes, digest: section.value.digest, byteLength: section.value.byteLength },
      previousContexts: [],
    });
    const admitted = parseStandaloneSuccessorRegistration(registration(section.value.bytes));
    expect(admitted.ok).toBe(true);
    if (admitted.ok) {
      expect(admitted.value.currentSource.digest).toBe(section.value.digest);
      expect(admitted.value.currentSource.byteLength).toBe(section.value.byteLength);
      expect(admitted.value.previousContexts).toEqual([]);
    }
    for (const hostile of ["abc", 42, {}, null, [300], [1, -1], [1, undefined]]) {
      expect(parseStandaloneSuccessorRegistration(registration(hostile)).ok, JSON.stringify(hostile)).toBe(false);
    }
    // A section of another label, or with a field a section does not have, is no frozen source whatever its bytes hold.
    const source = registration(section.value.bytes).currentSource;
    for (const currentSource of [{ ...source, label: "standalone-review-authority" }, { ...source, extra: true }]) {
      expect(parseStandaloneSuccessorRegistration({ ...registration(section.value.bytes), currentSource }))
        .toEqual({ ok: false, message: "invalid bounded frozen successor source section" });
    }
  });
});
