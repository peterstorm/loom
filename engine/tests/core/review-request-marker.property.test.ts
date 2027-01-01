/**
 * The Review Request Marker grammar (loom#258): one writer, one reader, and
 * the license and projection that decide when a request's task travels as its
 * marker.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  parseReviewRequestMarker,
  projectReviewRequestMarkers,
  renderReviewRequestMarker,
  REVIEW_REQUEST_EXPANDING_HARNESSES,
  REVIEW_REQUEST_MARKER,
  reviewRequestMarkerLicense,
} from "../../src/core/review-request-marker";
import type { Harness } from "../../src/core/model-profiles";
import { parseRequestId, type RequestId } from "../../src/core/orchestration-contract/identity";
import { agentRequestAuthority } from "../fixtures/agent-request-authority";
import { catalogAuthority } from "../fixtures/reviewer-request";

/** Canonical request ids, built through the production parser. */
const requestIds: fc.Arbitrary<RequestId> = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,60}$/).map((raw) => {
  const parsed = parseRequestId(raw);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
});

/** Prompt lines that make no marker claim. */
const ordinaryLine = fc.string({ maxLength: 80 })
  .map((line) => line.replace(/[\r\n]/g, " "))
  .filter((line) => !line.trim().startsWith(REVIEW_REQUEST_MARKER));
const blank = fc.constantFrom("", " ", "\t", "  ");

describe("parseReviewRequestMarker", () => {
  it("round-trips every marker renderReviewRequestMarker writes, around any blank lines", () => {
    fc.assert(fc.property(requestIds, fc.array(blank, { maxLength: 3 }), fc.array(blank, { maxLength: 3 }), (requestId, before, after) => {
      const task = [...before, renderReviewRequestMarker(requestId), ...after].join("\n");
      expect(parseReviewRequestMarker(task)).toEqual({ kind: "marker", requestId });
    }));
  });

  it("reads a task with no claim line as an ordinary prompt", () => {
    fc.assert(fc.property(fc.array(ordinaryLine, { maxLength: 6 }), (lines) => {
      expect(parseReviewRequestMarker(lines.join("\n"))).toEqual({ kind: "none" });
    }));
  });

  it("refuses a marker beside any other line, never reading it as an ordinary prompt", () => {
    const nonBlank = ordinaryLine.filter((line) => line.trim() !== "");
    fc.assert(fc.property(requestIds, nonBlank, fc.boolean(), (requestId, other, markerFirst) => {
      const marker = renderReviewRequestMarker(requestId);
      const parsed = parseReviewRequestMarker((markerFirst ? [marker, other] : [other, marker]).join("\n"));
      expect(parsed).toMatchObject({ kind: "malformed", reason: expect.stringContaining("other line(s) beside it") });
    }));
  });

  it("refuses a marker that appears more than once, even naming the same request", () => {
    fc.assert(fc.property(requestIds, requestIds, (first, second) => {
      const parsed = parseReviewRequestMarker([renderReviewRequestMarker(first), renderReviewRequestMarker(second)].join("\n"));
      expect(parsed).toMatchObject({ kind: "malformed", reason: expect.stringContaining("claims it 2 times") });
    }));
  });

  it("refuses an id the canonical request-id parser rejects", () => {
    const invalid = fc.string({ minLength: 1, maxLength: 40 })
      .filter((raw) => !/\s/.test(raw) && !parseRequestId(raw).ok);
    fc.assert(fc.property(invalid, (raw) => {
      expect(parseReviewRequestMarker(`${REVIEW_REQUEST_MARKER}: ${raw}`)).toMatchObject({
        kind: "malformed",
        reason: expect.stringContaining("request-id must be a non-empty canonical authority id"),
      });
    }));
  });

  it.each([
    ["an empty value", `${REVIEW_REQUEST_MARKER}:`],
    ["an empty value after the colon", `${REVIEW_REQUEST_MARKER}: `],
    ["two values", `${REVIEW_REQUEST_MARKER}: request:a:1 request:b:1`],
    ["no colon", `${REVIEW_REQUEST_MARKER} request:a:1`],
    ["no space after the colon", `${REVIEW_REQUEST_MARKER}:request:a:1`],
    ["the bare token", REVIEW_REQUEST_MARKER],
  ])("refuses %s as malformed", (_label, task) => {
    expect(parseReviewRequestMarker(task)).toMatchObject({ kind: "malformed" });
  });

  it("does not read a longer token as a claim", () => {
    expect(parseReviewRequestMarker(`${REVIEW_REQUEST_MARKER}S: x`)).toEqual({ kind: "none" });
    expect(parseReviewRequestMarker(`${REVIEW_REQUEST_MARKER}_ID: x`)).toEqual({ kind: "none" });
  });
});

describe("reviewRequestMarkerLicense", () => {
  const retry = (overrides: Parameters<typeof catalogAuthority>[0]) => ({ ...catalogAuthority(overrides), attempt: 2 as const });

  it("licenses every first attempt, with no appendix to observe", () => {
    expect(reviewRequestMarkerLicense(agentRequestAuthority("run.marker"))).toEqual({ kind: "licensed", appendix: null });
  });

  it("licenses the first attempt of a restarted reviewer slot with the refusals before it (ADR-0204)", () => {
    const restarted = agentRequestAuthority("run.marker", { program: "standalone-review", slotId: "slot:a:restart-1" });
    expect(reviewRequestMarkerLicense(restarted)).toEqual({ kind: "licensed", appendix: "standalone-restart" });
  });

  it.each([
    ["a Wave reviewer retry", { role: "code-reviewer" as const, program: "wave-gate" as const }, "wave-reviewer-retry"],
    ["a refutation verifier retry", { role: "review-verifier-agent" as const, program: "refutation-panel" as const }, "refutation-retry"],
    ["a standalone reviewer retry", { role: "code-reviewer" as const, program: "standalone-review" as const }, "standalone-retry"],
  ])("licenses %s, naming the run-observed appendix its expansion reads", (_label, overrides, appendix) => {
    expect(reviewRequestMarkerLicense(retry({ ...overrides, requestId: "request:retry:2", runId: "run.marker" })))
      .toEqual({ kind: "licensed", appendix });
  });

  it.each([
    ["a spec-check retry", { role: "spec-check-invoker" as const, program: "wave-gate" as const }, "spec-check-retry"],
    ["a security verifier retry", { role: "security-verifier-agent" as const, program: "security-verification" as const }, "security-verifier-retry"],
  ])("keeps the full text for %s, whose diagnostic a spawn boundary cannot re-read", (_label, overrides, license) => {
    expect(reviewRequestMarkerLicense(retry({ ...overrides, requestId: "request:retry:2", runId: "run.marker" }))).toEqual({
      kind: "unlicensed",
      reason: `request request:retry:2 (attempt 2) carries a ${license} appendix whose diagnostic a spawn boundary cannot re-read`,
    });
  });
});

describe("projectReviewRequestMarkers", () => {
  const parents = fc.constantFrom<Harness | null>("pi", "claude-code", "agy", null);
  const expanderSets = fc.subarray<Harness>(["pi", "claude-code", "agy"]).map((list) => new Set(list));
  const requests = fc.array(fc.record({ requestId: requestIds, task: fc.string({ maxLength: 40 }), attempt: fc.constantFrom(1 as const, 2 as const) })
    .map(({ requestId, task, attempt }) => ({
      authority: { ...catalogAuthority({ role: "spec-check-invoker", program: "wave-gate", requestId, runId: "run.marker" }), attempt },
      task,
      context: { kind: "kept" },
    })), { maxLength: 5 });

  it("swaps a licensed request's task for its marker only under an expanding parent, and changes nothing else", () => {
    fc.assert(fc.property(requests, parents, expanderSets, (batch, parent, expanders) => {
      const projected = projectReviewRequestMarkers(batch, parent, expanders);
      const expanding = parent !== null && expanders.has(parent);
      expect(projected).toHaveLength(batch.length);
      for (const [index, request] of batch.entries()) {
        const out = projected[index]!;
        expect({ ...out, task: request.task }).toEqual(request);
        const licensed = reviewRequestMarkerLicense(request.authority).kind === "licensed";
        expect(out.task).toBe(expanding && licensed ? renderReviewRequestMarker(request.authority.requestId) : request.task);
        // Whatever is printed, the marker reader recovers the request it names.
        if (expanding && licensed) expect(parseReviewRequestMarker(out.task)).toEqual({ kind: "marker", requestId: request.authority.requestId });
      }
    }));
  });

  // Each listed harness's production boundary is driven on a real marker by
  // tests/handlers/review-request-boundaries.test.ts, whose boundary table is
  // total over the listed harnesses.
  it("names only the harnesses whose spawn boundary calls the expansion, so no parent is printed a marker it cannot expand", () => {
    expect([...REVIEW_REQUEST_EXPANDING_HARNESSES].sort()).toEqual(["agy", "claude-code", "pi"]);
  });
});

describe("the lint rule that keeps the marker in one module (inv-12)", () => {
  const rule: unknown = JSON.parse(readFileSync(
    join(__dirname, "../../../.claude/linter/rules/inv-12-one-review-request-marker-parser.json"), "utf8"));
  const pattern = typeof rule === "object" && rule !== null && "pattern" in rule && typeof rule.pattern === "string"
    ? new RegExp(rule.pattern) : null;
  const spellsMarker = (line: string): boolean => pattern !== null && pattern.test(line);

  it.each([
    "const MARKER = /^LOOM_REVIEW_REQUEST: (\\S+)$/;",
    "if (task.startsWith(\"LOOM_REVIEW_REQUEST\")) return;",
    "const line = `LOOM_REVIEW_REQUEST: ${id}`;",
  ])("refuses a module that spells the marker: %s", (line) => {
    expect(spellsMarker(line)).toBe(true);
  });

  it.each([
    " * The façade prints LOOM_REVIEW_REQUEST: <id> under an expanding parent.",
    "// LOOM_REVIEW_REQUEST: read by parseReviewRequestMarker",
    "const parsed = parseReviewRequestMarker(task);",
    "const context = \"LOOM_REVIEW_CONTEXT: standalone\";",
  ])("accepts prose and other markers: %s", (line) => {
    expect(spellsMarker(line)).toBe(false);
  });
});
