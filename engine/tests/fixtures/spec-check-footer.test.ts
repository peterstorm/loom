/**
 * The shared footer fixture writes what the spec-check parser accepts: every
 * count reconciles with its lines, and the verdict follows the CRITICAL lines
 * unless the suite names one.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseSpecCheckOutput } from "../../src/core/spec-check";
import { isNoFindingSentinel } from "../../src/utils/no-finding-sentinel";
import { specCheckFooter } from "./spec-check-footer";

// A claim the parser reads as "no finding" (`na`, `none`) is not a finding, so it is not generated as one.
const claim = fc.stringMatching(/^[a-z][a-z0-9 ]{0,30}[a-z0-9]$/).filter((text) => !isNoFindingSentinel(text));

describe("specCheckFooter", () => {
  it("parses back to exactly the findings, counts, Wave and verdict it was given", () => {
    fc.assert(fc.property(
      fc.array(claim, { maxLength: 3 }), fc.array(claim, { maxLength: 3 }), fc.array(claim, { maxLength: 3 }),
      fc.integer({ min: 1, max: 99 }),
      (critical, high, medium, wave) => {
        expect(parseSpecCheckOutput(specCheckFooter({ wave, critical, high, medium }))).toMatchObject({
          critical, high, medium,
          criticalCount: critical.length, highCount: high.length, mediumCount: medium.length,
          verdict: critical.length > 0 ? "BLOCKED" : "PASSED", wave, duplicateMarkers: [], overrideReason: null,
        });
      },
    ));
  });

  it("writes a passing Wave 1 footer by default, and the override and verdict it is given", () => {
    expect(parseSpecCheckOutput(specCheckFooter())).toMatchObject({ verdict: "PASSED", wave: 1, criticalCount: 0 });
    expect(parseSpecCheckOutput(specCheckFooter({ override: "operator observed it", verdict: "BLOCKED", wave: null })))
      .toMatchObject({ overrideReason: "operator observed it", verdict: "BLOCKED", wave: null });
  });
});
