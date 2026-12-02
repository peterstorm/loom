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
  readRejectedAttemptFindings,
  refusalDiagnostic,
  refusalProblems,
  rejectedAttemptFindingsNote,
  type RejectedAttemptFinding,
  type RejectedAttemptFindings,
} from "../../src/core/rejected-attempt-findings";
import { WAVE_REVIEWER_RETRY_REASON_BYTES } from "../../src/core/reviewer-retry";

const bytes = (raw: unknown) => new TextEncoder().encode(typeof raw === "string" ? raw : JSON.stringify(raw));
const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;
const escapedLength = (text: string) => utf8Length(JSON.stringify(text).slice(1, -1));
const readable = (...findings: RejectedAttemptFinding[]): RejectedAttemptFindings => ({ readable: findings, unreadable: 0 });
const at = (file: string, line: number | null = null) => ({ file, line });

describe("readRejectedAttemptFindings", () => {
  it("reads every findings entry of a payload the schema refused, whatever made it refuse", () => {
    const payload = { schemaVersion: 4, kind: "wave-review", prior_findings: "not an array", findings: [
      { severity: "critical", file: "src/a.ts", line: 4, claim: "the write skips the version check", basis: null },
      { severity: "advisory", file: null, line: null, claim: "  the retry loop repeats a lookup ", reason: "r", basis: null },
    ] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual(readable(
      { severity: "critical", location: at("src/a.ts", 4), claim: "the write skips the version check" },
      { severity: "advisory", location: null, claim: "the retry loop repeats a lookup" },
    ));
  });

  it("reads a successor payload's drafts", () => {
    const payload = { schemaVersion: 3, findings: [{ draft: { severity: "advisory", file: "src/b.ts", line: 9, claim: "c" }, relation: null }] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual(readable({ severity: "advisory", location: at("src/b.ts", 9), claim: "c" }));
  });

  it("keeps an entry with an unreadable severity or location as unstated, and counts each one with no readable claim", () => {
    const payload = { findings: [
      { severity: "blocker", file: 7, line: "x", claim: "still a claim" },
      { severity: "critical", claim: "   " }, "not an object", { claim: 4 },
    ] };
    expect(readRejectedAttemptFindings(bytes(payload))).toEqual({
      readable: [{ severity: "unstated", location: null, claim: "still a claim" }], unreadable: 3,
    });
  });

  it("never reads a line without a file as a location", () => {
    expect(readRejectedAttemptFindings(bytes({ findings: [{ severity: "advisory", file: null, line: 4, claim: "c" }] })))
      .toEqual(readable({ severity: "advisory", location: null, claim: "c" }));
    expect(readRejectedAttemptFindings(bytes({ findings: [{ severity: "advisory", file: "src/a.ts", line: 0, claim: "c" }] })))
      .toEqual(readable({ severity: "advisory", location: at("src/a.ts"), claim: "c" }));
  });

  it("reads a prose-wrapped payload the way admission extracts one", () => {
    const text = `Here is my review:\n${JSON.stringify({ findings: [{ severity: "advisory", claim: "c" }] })}\nThanks.`;
    expect(readRejectedAttemptFindings(bytes(text))).toEqual(readable({ severity: "advisory", location: null, claim: "c" }));
  });

  it("reads nothing from bytes that are not one JSON object", () => {
    expect(readRejectedAttemptFindings(bytes('{"findings": [{"claim": "unterminated'))).toEqual(readable());
    expect(readRejectedAttemptFindings(bytes("[]"))).toEqual(readable());
    expect(readRejectedAttemptFindings(new Uint8Array([0xff, 0xfe]))).toEqual(readable());
  });
});

describe("rejectedAttemptFindingsNote", () => {
  const finding = (claim: string, severity: RejectedAttemptFinding["severity"] = "advisory", file: string | null = null, line: number | null = null): RejectedAttemptFinding =>
    ({ severity, location: file === null ? null : at(file, line), claim });

  it("is empty when the refused attempt reported nothing", () => {
    expect(rejectedAttemptFindingsNote(readable())).toBe("");
  });

  it("names the count by severity, each finding with its location, and what a retry must do", () => {
    expect(rejectedAttemptFindingsNote(readable(
      finding("the write skips the version check", "critical", "src/a.ts", 4),
      finding("the retry loop repeats a lookup", "advisory", "src/a.ts"),
      finding("naming drifts", "advisory"),
    ))).toBe([
      "",
      "",
      "The refused attempt also reported 3 finding(s) (1 critical, 2 advisory); none was recorded, because the whole attempt was refused:",
      "1. [critical] src/a.ts:4 — the write skips the version check",
      "2. [advisory] src/a.ts — the retry loop repeats a lookup",
      "3. [advisory] (no location) — naming drifts",
      "A retry must re-emit in \"findings\" each one that still holds, corrected where the reason above requires; only an admitted payload's findings are recorded.",
    ].join("\n"));
  });

  it("counts the entries it cannot read, so every entry is listed or counted", () => {
    expect(rejectedAttemptFindingsNote({ readable: [finding("naming drifts")], unreadable: 2 })).toBe([
      "",
      "",
      "The refused attempt also reported 3 finding(s) (1 advisory, 2 without a readable claim); none was recorded, because the whole attempt was refused:",
      "1. [advisory] (no location) — naming drifts",
      "2 more carried no readable claim, so none of them can be listed; the transcript keeps them.",
      "A retry must re-emit in \"findings\" each one that still holds, corrected where the reason above requires; only an admitted payload's findings are recorded.",
    ].join("\n"));
  });

  it("keeps each finding on one line and shortens a long claim", () => {
    const note = rejectedAttemptFindingsNote(readable(finding(`first\nsecond\u0000${"x".repeat(400)}`)));
    const line = note.split("\n").find((entry) => entry.startsWith("1. "));
    expect(line).toMatch(/^1\. \[advisory\] \(no location\) — first second x+…$/u);
    expect([...(line ?? "")].length).toBeLessThan(260);
  });

  it("property: stays within its byte budget and accounts for every finding, listed or counted", () => {
    const severity = fc.constantFrom("critical" as const, "advisory" as const, "unstated" as const);
    const location = fc.option(fc.record({ file: fc.string({ minLength: 1, maxLength: 80 }),
      line: fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: null }) }), { nil: null });
    const entry = fc.record({ severity, location, claim: fc.string({ minLength: 1, maxLength: 600 }) });
    const reported = fc.record({ readable: fc.array(entry, { maxLength: 128 }), unreadable: fc.nat({ max: 128 }) })
      .filter(({ readable, unreadable }) => readable.length + unreadable > 0);
    fc.assert(fc.property(reported, (findings) => {
      const total = findings.readable.length + findings.unreadable;
      const note = rejectedAttemptFindingsNote(findings);
      expect(escapedLength(note)).toBeLessThanOrEqual(REJECTED_ATTEMPT_NOTE_BYTES);
      expect(utf8Length(note)).toBeLessThanOrEqual(escapedLength(note));
      expect(note).toContain(`also reported ${total} finding(s)`);
      const listed = note.split("\n").filter((line) => /^\d+\. \[/u.test(line)).length;
      const more = /…and (\d+) more not listed here/u.exec(note);
      const unreadable = /^(\d+) more carried no readable claim/mu.exec(note);
      expect(listed + Number(more?.[1] ?? 0) + Number(unreadable?.[1] ?? 0)).toBe(total);
    }), { numRuns: 200 });
  });
});

describe("refusalProblems", () => {
  const one = readable({ severity: "advisory", location: null, claim: "c" });
  const source = { kind: "payload-bytes" as const, bytes: bytes({ findings: [{ severity: "advisory", claim: "c" }] }) };

  it("closes the last problem with the note, leaving the others as they were", () => {
    expect(refusalProblems(2, ["a", "b"], source)).toEqual(["a", `b${rejectedAttemptFindingsNote(one)}`]);
  });

  it("returns the problems unchanged when there is nothing to name or nothing to close", () => {
    const problems = ["a"];
    expect(refusalProblems(2, problems, { kind: "payload-bytes", bytes: bytes({ findings: [] }) })).toBe(problems);
    expect(refusalProblems(2, [], source)).toEqual([]);
  });
});

describe("refusalDiagnostic", () => {
  const one: RejectedAttemptFinding = { severity: "critical", location: at("src/a.ts", 1), claim: "c" };
  const drafts = (count: number) => ({ kind: "admitted-drafts" as const,
    drafts: Array.from({ length: count }, () => ({ severity: "critical", file: "src/a.ts", line: 1, claim: "c" })) });

  it("leaves a diagnostic unchanged when the refused attempt reported nothing, however long", () => {
    const long = "d".repeat(10_000);
    expect(refusalDiagnostic(2, long, drafts(0))).toBe(long);
  });

  it("appends the note after the diagnostic, under every current protocol", () => {
    for (const version of [2, 3] as const) {
      expect(refusalDiagnostic(version, "refused at /x", drafts(1))).toBe(`refused at /x${rejectedAttemptFindingsNote(readable(one))}`);
    }
  });

  it("keeps an archived v1 refusal byte-exact, whatever its attempt reported", () => {
    const payload = { kind: "payload-bytes" as const, bytes: bytes({ findings: [{ severity: "critical", file: "src/a.ts", line: 1, claim: "c" }] }) };
    expect(refusalDiagnostic(1, "CRITICAL_COUNT marker not found", payload)).toBe("CRITICAL_COUNT marker not found");
    expect(refusalDiagnostic(1, "d".repeat(10_000), drafts(3))).toBe("d".repeat(10_000));
    expect(refusalProblems(1, ["a", "b"], payload)).toEqual(["a", "b"]);
  });

  it("fills exactly the current Wave retry reason's budget with the diagnostic's and the note's", () => {
    expect(REFUSAL_DIAGNOSTIC_BYTES + REJECTED_ATTEMPT_NOTE_BYTES).toBe(WAVE_REVIEWER_RETRY_REASON_BYTES);
  });

  it("property: shortens only the diagnostic, so the note survives whole inside the Wave retry budget", () => {
    fc.assert(fc.property(fc.string({ maxLength: 12_000 }), fc.integer({ min: 1, max: 200 }), (diagnostic, count) => {
      const combined = refusalDiagnostic(2, diagnostic, drafts(count));
      const note = rejectedAttemptFindingsNote(readable(...Array.from({ length: count }, () => one)));
      expect(combined.endsWith(note)).toBe(true);
      const kept = combined.slice(0, combined.length - note.length);
      expect(escapedLength(kept)).toBeLessThanOrEqual(REFUSAL_DIAGNOSTIC_BYTES);
      expect(kept === diagnostic || (kept.endsWith("…") && diagnostic.startsWith(kept.slice(0, -1)))).toBe(true);
      expect(escapedLength(combined)).toBeLessThanOrEqual(WAVE_REVIEWER_RETRY_REASON_BYTES);
    }), { numRuns: 100 });
  });
});
