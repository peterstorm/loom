import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  decideRefutationTranscriptRead,
  frameText,
  parseWaveRetryDiagnosticSection,
  refutationRetryAppendixFrame,
  REVIEWER_EXTRACTION_RETRY_INSTRUCTION,
  reviewerRetryInstruction,
  securityVerifierRetryAppendixFrame,
  specCheckRetryAppendixFrame,
  standaloneRestartAppendixFrame,
  standaloneRetryAppendixFrame,
  type StandaloneRetryProtocolVersion,
  WAVE_RETRY_FIXED_TAIL,
  WAVE_RETRY_PREAMBLE,
  WAVE_REVIEWER_RETRY_REASON_BYTES,
  waveRetryDiagnostic,
  waveRetryDiagnosticFrame,
  waveReviewerRetryAppendixFrame,
} from "../../src/core/reviewer-retry";
import { appendixText } from "../../src/core/issued-request-task";
import { SPEC_CHECK_FOOTER_FORMAT } from "../../src/core/spec-check-footer";
import { emissionToolPrimaryInstruction } from "../../src/core/issued-emission-capability";
import { STANDALONE_SUCCESSOR_ROSTER_RULE } from "../../src/core/standalone-lineage-contract";
import { emissionRouteFor, EXTRACTION_ROUTE, REFUTATION_V1, REVIEWER_V2 } from "../fixtures/issued-emission";

const bytes = (text: string): readonly number[] => [...new TextEncoder().encode(text)];
const nonBlankReason = fc.string({ minLength: 1, maxLength: 400 })
  .filter((reason) => reason.trim().length > 0 && !reason.includes("\n\n"));

describe("waveRetryDiagnostic ↔ parseWaveRetryDiagnosticSection", () => {
  it("round-trips an archived v1 reason verbatim behind the fixed schema tail", () => {
    fc.assert(fc.property(nonBlankReason, (reason) => {
      const diagnostic = waveRetryDiagnostic(reason, 1);
      expect(diagnostic.startsWith(WAVE_RETRY_PREAMBLE)).toBe(true);
      expect(diagnostic.endsWith(WAVE_RETRY_FIXED_TAIL)).toBe(true);
      expect(parseWaveRetryDiagnosticSection(bytes(diagnostic), 1)).toEqual({ ok: true, reason });
    }));
  });

  it("inverts a current v2 reason's bounded JSON escape and re-renders it byte-exactly", () => {
    fc.assert(fc.property(fc.string({ maxLength: 3000 }).filter((reason) => reason.trim().length > 0), (reason) => {
      const diagnostic = waveRetryDiagnostic(reason, 2);
      expect(diagnostic.endsWith(REVIEWER_EXTRACTION_RETRY_INSTRUCTION)).toBe(true);
      const parsed = parseWaveRetryDiagnosticSection(bytes(diagnostic), 2);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      // Parse is the encode's inverse: the observed reason is the RAW text the
      // discovering pass composed from, and re-rendering it through the same
      // frame reproduces the persisted bytes exactly — the property Pi's
      // dispatch equality needs, and the bound without a separate length check.
      expect(frameText(waveRetryDiagnosticFrame(2), parsed.reason)).toBe(diagnostic);
    }));
  });

  it("keeps a current Wave reason up to its 8 KiB budget, so a refused attempt's findings note reaches the retry whole (ADR-0110)", () => {
    const escaped = (text: string) => new TextEncoder().encode(JSON.stringify(text).slice(1, -1)).byteLength;
    const reason = `${"r".repeat(3000)}\n\nThe refused attempt also reported 1 finding(s) (1 critical)\n${"n".repeat(4000)}`;
    expect(escaped(reason)).toBeLessThanOrEqual(WAVE_REVIEWER_RETRY_REASON_BYTES);
    expect(parseWaveRetryDiagnosticSection(bytes(waveRetryDiagnostic(reason, 2)), 2)).toEqual({ ok: true, reason });
    const over = "x".repeat(WAVE_REVIEWER_RETRY_REASON_BYTES + 10);
    expect(parseWaveRetryDiagnosticSection(bytes(waveRetryDiagnostic(over, 2)), 2))
      .toEqual({ ok: true, reason: "x".repeat(WAVE_REVIEWER_RETRY_REASON_BYTES) });
  });

  it("still reads a section an earlier engine bounded at 2048 bytes as canonical", () => {
    const legacy = `${WAVE_RETRY_PREAMBLE}${JSON.stringify("y".repeat(2048))}${waveRetryDiagnosticFrame(2).after}`;
    expect(parseWaveRetryDiagnosticSection(bytes(legacy), 2)).toEqual({ ok: true, reason: "y".repeat(2048) });
  });

  it("leaves every other retry frame at its 2048-byte bound", () => {
    const long = "z".repeat(5000);
    for (const frame of [specCheckRetryAppendixFrame(), securityVerifierRetryAppendixFrame()]) {
      expect(frame.encode(long)).toBe(JSON.stringify("z".repeat(2048)));
    }
  });

  it("refuses a diagnostic rendered for the other protocol version", () => {
    expect(parseWaveRetryDiagnosticSection(bytes(waveRetryDiagnostic("bad finding_id", 1)), 2).ok).toBe(false);
    expect(parseWaveRetryDiagnosticSection(bytes(waveRetryDiagnostic("bad finding_id", 2)), 1).ok).toBe(false);
  });

  it("a re-observed v2 retry composes the words the drive composed from the raw reason", () => {
    // The defect this repairs: the section stores the bounded JSON escape, and
    // a parse that returned the escape verbatim made the appendix Pi derives
    // escape the reason a SECOND time — never equal to the bytes the drive
    // issued, so every v2 extraction-only Wave reviewer retry was refused at
    // dispatch and the gate could never complete that slot.
    const raw = 'attempt 1 emitted "id" instead of "finding_id"';
    const parsed = parseWaveRetryDiagnosticSection(bytes(waveRetryDiagnostic(raw, 2)), 2);
    expect(parsed).toEqual({ ok: true, reason: raw });
    if (!parsed.ok) return;
    const observed = { kind: "wave-reviewer-retry" as const, reason: parsed.reason, protocolVersion: 2 as const };
    expect(appendixText(EXTRACTION_ROUTE, observed))
      .toBe(appendixText(EXTRACTION_ROUTE, { kind: "wave-reviewer-retry", reason: raw, protocolVersion: 2 }));
  });
});

describe("specCheckRetryAppendixFrame", () => {
  it("frames every reason between the shared preamble and the spec-check footer contract", () => {
    fc.assert(fc.property(fc.string({ maxLength: 200 }), (reason) => {
      const diagnostic = frameText(specCheckRetryAppendixFrame(), reason);
      expect(diagnostic.startsWith(WAVE_RETRY_PREAMBLE)).toBe(true);
      expect(diagnostic.endsWith(`\n\n${SPEC_CHECK_FOOTER_FORMAT}`)).toBe(true);
    }));
  });
});

describe("decideRefutationTranscriptRead", () => {
  const readBytes = (text: string) => ({ ok: true as const, value: new TextEncoder().encode(text) });
  const readFailure = (message: string) => ({ ok: false as const, error: { message } });

  // Captured bytes win over any tombstone; only an explicit capture-rejection
  // tombstone turns a failed read into semantic rejection; a failed read with
  // no tombstone stays blocking infrastructure failure, never evidence.
  it.each([
    ["captured bytes beside a tombstone", readBytes("{}"), "rejected", { kind: "verdict", captured: new TextEncoder().encode("{}") }],
    ["captured bytes with no tombstone", readBytes('{"verdict":"upheld"}'), undefined, { kind: "verdict", captured: new TextEncoder().encode('{"verdict":"upheld"}') }],
    ["a failed read with a tombstone", readFailure("no transcript bytes exist"), "capture runtime terminally rejected this attempt",
      { kind: "capture-rejection", diagnostic: "capture runtime terminally rejected this attempt" }],
    ["a failed read with no tombstone", readFailure("captured transcript is unreadable"), undefined,
      { kind: "infrastructure-failure", message: "captured transcript is unreadable" }],
  ] as const)("decides %s", (_label, read, tombstone, expected) => {
    expect(decideRefutationTranscriptRead(read, tombstone)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Route-aware retry final actions: the issued route is data handed over by the
// render that produced the task, never re-parsed out of the task text.
// ---------------------------------------------------------------------------

const EMISSION_ROUTE = emissionRouteFor(REVIEWER_V2);
const FRESH_SPAWN_TOOL_RULE = `This is a fresh spawn with a fresh one-call budget. ${emissionToolPrimaryInstruction(REVIEWER_V2)}`;

describe("reviewerRetryInstruction", () => {
  it("closes an emission route with the fresh-spawn tool rule and every other route with the extraction instruction", () => {
    expect(reviewerRetryInstruction(EMISSION_ROUTE)).toBe(FRESH_SPAWN_TOOL_RULE);
    expect(reviewerRetryInstruction(EXTRACTION_ROUTE)).toBe(REVIEWER_EXTRACTION_RETRY_INSTRUCTION);
  });
});

describe("standaloneRetryAppendixFrame", () => {
  it("writes the route-aware final action for a current standalone request", () => {
    const emission = frameText(standaloneRetryAppendixFrame(EMISSION_ROUTE, 2), "bad payload");
    expect(emission).toContain(`calling the exact tool ${REVIEWER_V2.toolName} exactly once`);
    expect(emission).toContain("fresh one-call budget");
    expect(emission.endsWith(REVIEWER_EXTRACTION_RETRY_INSTRUCTION)).toBe(false);
    // Scope discipline is stated, not implied: the retry names the rule the
    // admission enforces AND the escape hatch that avoids re-emitting the same
    // defect (a real path outside the frozen slice).
    expect(emission).toContain("Every finding's file is either null or a path inside the frozen scope.");
    expect(emission).toContain("or emit an honest null location — never an unfrozen path.");
    // The appendix begins with the blank line a render separates it by, so the
    // task and its retry notice cannot be joined two different ways.
    expect(emission).toBe(["", "Your previous attempt was rejected by the engine's admission check.",
      JSON.stringify("bad payload"), "",
      "Satisfy BOTH admission rules:\n1. Every finding's file is either null or a path inside the frozen scope.\n" +
        "2. The payload conforms exactly to the issued reviewer-payload-schema and reviewer-impact-rubric.\n" +
        "When the evidence lies outside the frozen scope, name the frozen file that should have carried\n" +
        "the assertion, or emit an honest null location — never an unfrozen path.",
      "", `This is your final attempt. ${FRESH_SPAWN_TOOL_RULE}`].join("\n"));
    expect(frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 2), "bad payload"))
      .toContain(`This is your final attempt. ${REVIEWER_EXTRACTION_RETRY_INSTRUCTION}`);
  });

  it("tells a successor retry the v3 envelope and the roster rule, and no other version (issue #185)", () => {
    const successor = frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 3), "bad assessment");
    const current = frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 2), "bad assessment");
    // The roster rule is the one wording every successor prompt surface shares, verbatim.
    for (const phrase of ['"schemaVersion": 3', '"kind": "standalone-successor-review"', STANDALONE_SUCCESSOR_ROSTER_RULE,
      "in roster order", "repairablePaths"]) {
      expect(successor, phrase).toContain(phrase);
      expect(current, phrase).not.toContain(phrase);
    }
    // The successor rule sits between the shared rules and the closing action, which is unchanged.
    expect(successor.endsWith(`This is your final attempt. ${REVIEWER_EXTRACTION_RETRY_INSTRUCTION}`)).toBe(true);
    expect(successor.startsWith(current.slice(0, current.indexOf("This is your final attempt.")))).toBe(true);
  });

  describe("states exactly the rules of the version it retries, and no other's", () => {
    /** Every rule an appendix can state, by a sentence only it has. */
    const RULES = {
      machineSummary: "1. End with a `### Machine Summary` block",
      strictScope: "2. Every structured finding must name a path strictly inside the frozen scope.",
      scope: "1. Every finding's file is either null or a path inside the frozen scope.",
      schema: "2. The payload conforms exactly to the issued reviewer-payload-schema and reviewer-impact-rubric.",
      citations: "Every citation is checked as well: it holds against the frozen scope, or the whole payload is refused.",
      successorEnvelope: 'A successor payload also has "schemaVersion": 3 and "kind": "standalone-successor-review".',
      successorRoster: STANDALONE_SUCCESSOR_ROSTER_RULE,
      finalAttempt: `This is your final attempt. ${REVIEWER_EXTRACTION_RETRY_INSTRUCTION}`,
    } as const;

    it.each<[StandaloneRetryProtocolVersion, readonly (keyof typeof RULES)[]]>([
      [1, ["machineSummary", "strictScope"]],
      [2, ["scope", "schema", "finalAttempt"]],
      [3, ["scope", "schema", "successorEnvelope", "successorRoster", "finalAttempt"]],
      [6, ["scope", "schema", "citations", "finalAttempt"]],
    ])("v%i", (version, stated) => {
      const appendix = frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, version), "bad payload");
      const found = Object.entries(RULES).filter(([, sentence]) => appendix.includes(sentence))
        .sort(([, left], [, right]) => appendix.indexOf(left) - appendix.indexOf(right)).map(([name]) => name);
      expect(found).toEqual(stated);
    });

    it("v2 goes from the shared rules straight to the closing action, one blank line between them", () => {
      const shared = frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 2), "bad payload");
      expect(shared.endsWith(`or emit an honest null location — never an unfrozen path.\n\n${RULES.finalAttempt}`)).toBe(true);
    });

    it.each([
      [6, "the citation rule (ADR-0182)", RULES.citations],
      [3, "the successor rules (issue #185)", `${RULES.successorEnvelope}\n${RULES.successorRoster}`],
    ] as const)("v%i differs from v2 only by %s, a paragraph of its own before the closing action", (version, _rule, added) => {
      const [own, shared] = ([version, 2] as const).map((of) => frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, of), "bad payload"));
      expect(own).toBe(shared!.replace(RULES.finalAttempt, `${added}\n\n${RULES.finalAttempt}`));
    });
  });

  it.each<StandaloneRetryProtocolVersion>([1, 2, 3, 6])("a restarted v%i slot hears the refusals before it and the retry's own rules, and not that this is its final attempt (ADR-0204)", (version) => {
    const refusals = "attempt 1: line one\nattempt 2: line two";
    const [opening, rules] = frameText(standaloneRestartAppendixFrame(version), refusals)
      .split(`\n${JSON.stringify(refusals)}\n\nMake your own review. Report each finding named above that holds.\n\n`);
    expect(opening).toBe("\nEarlier attempts at this review were rejected by the engine's admission check, and none of their findings counted.");
    const retry = frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, version), "refused");
    expect(rules).not.toBe("");
    expect(retry).toContain(`\n\n${rules}`);
    expect(retry.replace(rules!, "")).not.toMatch(/admission rules|payload also has|citation is checked/u);
    expect(rules).not.toContain("final attempt");
  });

  it("keeps the archived schema-1 retry wording whatever the route", () => {
    const archived = frameText(standaloneRetryAppendixFrame(EMISSION_ROUTE, 1), "missing summary");
    expect(archived).toBe(frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 1), "missing summary"));
    expect(archived).toContain("### Machine Summary");
    expect(archived).not.toContain(REVIEWER_V2.toolName);
  });
});

describe("waveReviewerRetryAppendixFrame", () => {
  it("carries the canonical extraction diagnostic unchanged on an extraction route", () => {
    fc.assert(fc.property(fc.string({ maxLength: 300 }), fc.constantFrom(1 as const, 2 as const), (reason, protocolVersion) => {
      expect(frameText(waveReviewerRetryAppendixFrame(EXTRACTION_ROUTE, protocolVersion), reason))
        .toBe(waveRetryDiagnostic(reason, protocolVersion));
    }));
  });

  it("swaps only the closing action of a current rejection on an emission route — byte-identical to the persisted diagnostic's preamble and bounded reason", () => {
    fc.assert(fc.property(fc.string({ maxLength: 3000 }), (reason) => {
      const persisted = waveRetryDiagnostic(reason, 2);
      const lead = persisted.slice(0, -REVIEWER_EXTRACTION_RETRY_INSTRUCTION.length);
      const appendix = frameText(waveReviewerRetryAppendixFrame(EMISSION_ROUTE, 2), reason);
      expect(appendix).toBe(`${lead}${FRESH_SPAWN_TOOL_RULE}`);
      expect(appendix.endsWith(REVIEWER_EXTRACTION_RETRY_INSTRUCTION)).toBe(false);
      expect(appendix).toContain(`calling the exact tool ${REVIEWER_V2.toolName} exactly once`);
    }));
  });

  it("appends the tool rule after an archived v1 diagnostic", () => {
    expect(frameText(waveReviewerRetryAppendixFrame(EMISSION_ROUTE, 1), "bad finding_id"))
      .toBe(`${waveRetryDiagnostic("bad finding_id", 1)}\n\n${FRESH_SPAWN_TOOL_RULE}`);
  });
});

describe("refutationRetryAppendixFrame", () => {
  it("names the rejection it was given and closes with the one-object final-action contract", () => {
    const named = frameText(refutationRetryAppendixFrame(EXTRACTION_ROUTE), "verdict payload had no criterion");
    expect(named).toContain("Your previous attempt was rejected:");
    expect(named).toContain("verdict payload had no criterion");
    expect(named).toContain("Your FINAL message must be exactly one JSON object and nothing else");
    expect(named.startsWith("\n")).toBe(true);
  });

  it("renders exactly the fixed frame around the diagnostic: no notice arm exists", () => {
    // A diagnostic-less refutation retry is unrepresentable, so this pins the
    // whole block rather than a substring: the frame is what a dispatch check
    // proves when the diagnostic itself is not the reader's to know.
    expect(frameText(refutationRetryAppendixFrame(EXTRACTION_ROUTE), "verdict payload had no criterion")).toBe(["",
      "Your previous attempt was rejected:", "", "verdict payload had no criterion", "",
      "Your FINAL message must be exactly one JSON object and nothing else — no preamble,",
      "no postscript, no code fences, no second object. Re-emit the verdict for the same",
      "criterion covering every finding id you were given."].join("\n"));
  });

  it("closes with the tool the fresh spawn has when the request is issued one, never with the final-message contract", () => {
    const route = emissionRouteFor(REFUTATION_V1);
    const text = frameText(refutationRetryAppendixFrame(route), "verdict payload had no criterion");
    expect(text).toBe(["",
      "Your previous attempt was rejected:", "", "verdict payload had no criterion", "",
      "Re-emit the verdict for the same", "criterion covering every finding id you were given.",
      reviewerRetryInstruction(route)].join("\n"));
    expect(text).toContain(REFUTATION_V1.toolName);
    expect(text).not.toContain("Your FINAL message must be");
  });
});

describe("securityVerifierRetryAppendixFrame", () => {
  it("names the rejection it was given and closes with the verifier's one-object contract", () => {
    const named = frameText(securityVerifierRetryAppendixFrame(), "verdict payload had no fingerprint");
    expect(named.startsWith("\n")).toBe(true);
    expect(named).toContain("Your previous attempt was rejected:");
    expect(named).toContain("verdict payload had no fingerprint");
    expect(named).toContain("Your FINAL message must be exactly one security-verification-result JSON object");
  });

  it("renders exactly the fixed frame around the diagnostic: the program has no notice arm", () => {
    // `decideVerificationSlot` returns an attempt-2 awaiting slot with a
    // diagnostic or none at all, so the notice that used to stand in for it
    // cannot be produced by the program — nor represented in the appendix.
    expect(frameText(securityVerifierRetryAppendixFrame(), "verdict payload had no fingerprint")).toBe(["",
      "Your previous attempt was rejected:", "", JSON.stringify("verdict payload had no fingerprint"), "",
      "Your FINAL message must be exactly one security-verification-result JSON object and nothing else, " +
      "with one verdict per fingerprint in the brief."].join("\n"));
  });

  it("encodes the diagnostic single-line-safe, so a multi-line rejection still dispatches", () => {
    // The frame-only dispatch check admits exactly one non-empty line of
    // facts; the bounded JSON encode makes that a property of the produced
    // bytes rather than of today's diagnostic sources.
    const fixed = frameText(securityVerifierRetryAppendixFrame(), "single line").split("\n").length;
    expect(frameText(securityVerifierRetryAppendixFrame(), "line one\nline two").split("\n").length).toBe(fixed);
  });
});

describe("appendix spacing: the joiner's one newline, and what each arm adds to it", () => {
  // `composeIssuedTask` separates the task from its appendix with exactly one
  // newline; an appendix owns any separation beyond that. Three arms open with
  // a blank line, so a child reads a paragraph break before the notice; the
  // Wave and spec-check arms open an instruction block with no gap. The
  // difference is deliberate bytes — unifying it would change the final-attempt
  // prompt every live child reads — so each arm pins its own opening.
  it.each([
    ["a current standalone retry", frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 2), "bad payload"), ["",
      "Your previous attempt was rejected by the engine's admission check.", JSON.stringify("bad payload")]],
    ["an archived standalone retry", frameText(standaloneRetryAppendixFrame(EXTRACTION_ROUTE, 1), "missing summary"), ["",
      "Your previous attempt was rejected by the engine's admission check:", ""]],
    ["a refutation retry", frameText(refutationRetryAppendixFrame(EXTRACTION_ROUTE), "no verdict object"), ["",
      "Your previous attempt was rejected:", ""]],
    ["a security verifier retry", frameText(securityVerifierRetryAppendixFrame(), "no fingerprint"), ["",
      "Your previous attempt was rejected:", ""]],
    ["a Wave reviewer retry", frameText(waveReviewerRetryAppendixFrame(EXTRACTION_ROUTE, 2), "bad finding_id"),
      [WAVE_RETRY_PREAMBLE.split("\n")[0], "", `Parser rejection reason: ${JSON.stringify("bad finding_id")}`]],
    ["a spec-check retry", frameText(specCheckRetryAppendixFrame(), "SPEC_CHECK_VERDICT missing"),
      [WAVE_RETRY_PREAMBLE.split("\n")[0], "", `Parser rejection reason: ${JSON.stringify("SPEC_CHECK_VERDICT missing")}`]],
  ] as const)("%s opens with exactly the separation it owns", (_label, appendix, opening) => {
    expect(appendix.split("\n").slice(0, opening.length)).toEqual(opening);
  });
});
