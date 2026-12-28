import { describe, expect, it } from "vitest";
import { parseSpecCheckOutput } from "../../../src/core/spec-check";
import { frameText, specCheckRetryAppendixFrame, WAVE_RETRY_PREAMBLE } from "../../../src/core/reviewer-retry";

describe("specCheckRetryAppendixFrame", () => {
  it("names the exact attempt-1 complaint", () => {
    // Production regression: Wave 8's spec-check placed findings above
    // SPEC_CHECK_WAVE twice; the retry carried no reason, so the final attempt
    // repeated the defect and the gate exhausted.
    const reason = "SPEC_CHECK_HIGH_COUNT (1) does not match HIGH: findings (0); counts must match the findings - re-run /wave-gate";
    const text = frameText(specCheckRetryAppendixFrame(), reason);
    expect(text).toBe(`${WAVE_RETRY_PREAMBLE}${JSON.stringify(reason)}`);
  });

  it("bounds an oversized complaint to the shared retry byte budget", () => {
    const text = frameText(specCheckRetryAppendixFrame(), "x".repeat(10_000));
    expect(text.slice(WAVE_RETRY_PREAMBLE.length)).toBe(JSON.stringify("x".repeat(2048)));
  });

  it("describes a footer the parser accepts, and the rejected shape it does not", () => {
    const compliant = parseSpecCheckOutput([
      "SPEC_CHECK_WAVE: 8",
      "HIGH: the pilot recorded 0 observations",
      "SPEC_CHECK_CRITICAL_COUNT: 0",
      "SPEC_CHECK_HIGH_COUNT: 1",
      "SPEC_CHECK_MEDIUM_COUNT: 0",
      "SPEC_CHECK_VERDICT: PASSED",
    ].join("\n"));
    expect(compliant).toMatchObject({ high: ["the pilot recorded 0 observations"], highCount: 1 });
    const rejected = parseSpecCheckOutput([
      "HIGH: the pilot recorded 0 observations",
      "SPEC_CHECK_WAVE: 8",
      "SPEC_CHECK_CRITICAL_COUNT: 0",
      "SPEC_CHECK_HIGH_COUNT: 1",
      "SPEC_CHECK_MEDIUM_COUNT: 0",
      "SPEC_CHECK_VERDICT: PASSED",
    ].join("\n"));
    expect(rejected).toMatchObject({ high: [], highCount: 1 });
  });
});
