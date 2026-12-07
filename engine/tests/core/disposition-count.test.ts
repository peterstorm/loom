/**
 * A Review Run's `dispositions_seen` (ADR-0131): a positive count, absent when
 * the run was installed over no record, and minted in one module.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dispositionCountOf, parseDispositionCount } from "../../src/core/disposition-count";
import { LEGACY_RECORD, fixed } from "../fixtures/advisory-disposition";
import { expectBrandMintedOnlyBy } from "../fixtures/brand-minting";

describe("DispositionCount", () => {
  it("is every positive safe integer, and nothing else", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (count) => {
      expect(parseDispositionCount(count)).toBe(count);
    }));
    for (const raw of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2", null, undefined]) expect(parseDispositionCount(raw), String(raw)).toBeNull();
  });

  it("counts the records a run is installed over, and is absent over none", () => {
    expect(dispositionCountOf(undefined)).toBeNull();
    expect(dispositionCountOf([])).toBeNull();
    expect(dispositionCountOf([LEGACY_RECORD, fixed()])).toBe(2);
  });

  it("is minted only by core/disposition-count", () => {
    expectBrandMintedOnlyBy("DispositionCount", "src/core/disposition-count.ts");
  });
});
