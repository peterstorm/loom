/**
 * Rejected-Attempt Findings (ADR-0110, issue #276 item 4): when admission
 * refuses a reviewer attempt, every finding the engine can still read from it
 * is named in the refusal itself, so the retry is told "the refused attempt
 * also reported …" and the operator's status shows them. A parser refusal can
 * no longer make a finding vanish without a trace.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  REFUSAL_DIAGNOSTIC_BYTES,
  REJECTED_ATTEMPT_NOTE_BYTES,
  namingRejectedAttemptFindings,
  readRejectedAttemptFindings,
  rejectedAttemptFindingsNote,
  withRejectedAttemptFindings,
  type RejectedAttemptFinding,
} from "../../src/core/rejected-attempt-findings";

const bytes = (raw: unknown) => new TextEncoder().encode(typeof raw === "string" ? raw : JSON.stringify(raw));
const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;
const escapedLength = (text: string) => utf8Length(JSON.stringify(text).slice(1, -1));

describe("readRejectedAttemptFindings", () => {
  it("reads every findings entry of a payload the schema refused, whatever made it refuse", () => {
    const payload = { schemaVersion: 4, kind: "wave-review", prior_findings: "not an array", findings: [
      { severity: "critical", file: "src/a.ts", line: 4, claim: "the write skips the version check", basis: null },
      { severity: "advisory", file: null, line: null, claim: "  the retry loop repeats a lookup ", reason: "r", basis: null },
    ] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual([
      { severity: "critical", file: "src/a.ts", line: 4, claim: "the write skips the version check" },
      { severity: "advisory", file: null, line: null, claim: "the retry loop repeats a lookup" },
    ]);
  });

  it("reads a successor payload's drafts", () => {
    const payload = { schemaVersion: 3, findings: [{ draft: { severity: "advisory", file: "src/b.ts", line: 9, claim: "c" }, relation: null }] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual([{ severity: "advisory", file: "src/b.ts", line: 9, claim: "c" }]);
  });

  it("keeps an entry with an unreadable severity or location as unstated, and skips only one with no claim at all", () => {
    const payload = { findings: [
      { severity: "blocker", file: 7, line: "x", claim: "still a claim" },
      { severity: "critical", claim: "   " }, "not an object", { claim: 4 },
    ] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual([{ severity: "unstated", file: null, line: null, claim: "still a claim" }]);
  });

  it("reads a prose-wrapped payload the way admission extracts one", () => {
    const text = `Here is my review:\n${JSON.stringify({ findings: [{ severity: "advisory", claim: "c" }] })}\nThanks.`;
    expect(readRejectedAttemptFindings(bytes(text))).toEqual([{ severity: "advisory", file: null, line: null, claim: "c" }]);
  });

  it("reads nothing from bytes that are not one JSON object", () => {
    expect(readRejectedAttemptFindings(bytes('{"findings": [{"claim": "unterminated'))).toEqual([]);
    expect(readRejectedAttemptFindings(bytes("[]"))).toEqual([]);
    expect(readRejectedAttemptFindings(new Uint8Array([0xff, 0xfe]))).toEqual([]);
  });
});

describe("rejectedAttemptFindingsNote", () => {
  const finding = (claim: string, severity: RejectedAttemptFinding["severity"] = "advisory", file: string | null = null, line: number | null = null): RejectedAttemptFinding =>
    ({ severity, file, line, claim });

  it("is empty when the refused attempt reported nothing", () => {
    expect(rejectedAttemptFindingsNote([])).toBe("");
  });

  it("names the count by severity, each finding with its location, and what a retry must do", () => {
    expect(rejectedAttemptFindingsNote([
      finding("the write skips the version check", "critical", "src/a.ts", 4),
      finding("the retry loop repeats a lookup", "advisory", "src/a.ts"),
      finding("naming drifts", "advisory"),
    ])).toBe([
      "",
      "",
      "The refused attempt also reported 3 finding(s) (1 critical, 2 advisory); none was recorded, because the whole attempt was refused:",
      "1. [critical] src/a.ts:4 — the write skips the version check",
      "2. [advisory] src/a.ts — the retry loop repeats a lookup",
      "3. [advisory] (no location) — naming drifts",
      "A retry must re-emit in \"findings\" each one that still holds, corrected where the reason above requires; only an admitted payload's findings are recorded.",
    ].join("\n"));
  });

  it("keeps each finding on one line and shortens a long claim", () => {
    const note = rejectedAttemptFindingsNote([finding(`first\nsecond\u0000${"x".repeat(400)}`)]);
    const line = note.split("\n").find((entry) => entry.startsWith("1. "));
    expect(line).toMatch(/^1\. \[advisory\] \(no location\) — first second x+…$/u);
    expect([...(line ?? "")].length).toBeLessThan(260);
  });

  it("property: stays within its byte budget and accounts for every finding, listed or counted", () => {
    const severity = fc.constantFrom("critical" as const, "advisory" as const, "unstated" as const);
    const entry = fc.record({ severity, file: fc.option(fc.string({ maxLength: 80 }), { nil: null }),
      line: fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: null }), claim: fc.string({ minLength: 1, maxLength: 600 }) });
    fc.assert(fc.property(fc.array(entry, { minLength: 1, maxLength: 128 }), (findings) => {
      const note = rejectedAttemptFindingsNote(findings);
      expect(escapedLength(note)).toBeLessThanOrEqual(REJECTED_ATTEMPT_NOTE_BYTES);
      expect(utf8Length(note)).toBeLessThanOrEqual(escapedLength(note));
      expect(note).toContain(`also reported ${findings.length} finding(s)`);
      const listed = note.split("\n").filter((line) => /^\d+\. \[/u.test(line)).length;
      const more = /…and (\d+) more not listed here/u.exec(note);
      expect(listed + (more === null ? 0 : Number(more[1]))).toBe(findings.length);
    }), { numRuns: 200 });
  });
});

describe("namingRejectedAttemptFindings", () => {
  const one: RejectedAttemptFinding = { severity: "advisory", file: null, line: null, claim: "c" };

  it("closes the last problem with the note, leaving the others as they were", () => {
    expect(namingRejectedAttemptFindings(["a", "b"], [one])).toEqual(["a", `b${rejectedAttemptFindingsNote([one])}`]);
  });

  it("returns the problems unchanged when there is nothing to name or nothing to close", () => {
    const problems = ["a"];
    expect(namingRejectedAttemptFindings(problems, [])).toBe(problems);
    expect(namingRejectedAttemptFindings([], [one])).toEqual([]);
  });
});

describe("withRejectedAttemptFindings", () => {
  const one: RejectedAttemptFinding = { severity: "critical", file: "src/a.ts", line: 1, claim: "c" };

  it("leaves a diagnostic unchanged when the refused attempt reported nothing, however long", () => {
    const long = "d".repeat(10_000);
    expect(withRejectedAttemptFindings(long, [])).toBe(long);
  });

  it("appends the note after the diagnostic", () => {
    expect(withRejectedAttemptFindings("refused at /x", [one])).toBe(`refused at /x${rejectedAttemptFindingsNote([one])}`);
  });

  it("property: shortens only the diagnostic, so the note survives whole inside the Wave retry budget", () => {
    fc.assert(fc.property(fc.string({ maxLength: 12_000 }), fc.array(fc.constant(one), { minLength: 1, maxLength: 200 }), (diagnostic, findings) => {
      const combined = withRejectedAttemptFindings(diagnostic, findings);
      const note = rejectedAttemptFindingsNote(findings);
      expect(combined.endsWith(note)).toBe(true);
      const kept = combined.slice(0, combined.length - note.length);
      expect(escapedLength(kept)).toBeLessThanOrEqual(REFUSAL_DIAGNOSTIC_BYTES);
      expect(kept === diagnostic || (kept.endsWith("…") && diagnostic.startsWith(kept.slice(0, -1)))).toBe(true);
      expect(escapedLength(combined)).toBeLessThanOrEqual(REFUSAL_DIAGNOSTIC_BYTES + REJECTED_ATTEMPT_NOTE_BYTES);
    }), { numRuns: 100 });
  });
});
