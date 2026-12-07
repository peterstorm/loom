/**
 * The anchor of an advisory decision (ADR-0090, ADR-0131): the reviewed
 * region a decision covers, which holds while that region does, and the
 * version 1 whole-file digest.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { anchorDigest, anchorHolds, decisionAnchorHolds, dispositionAnchor } from "../../src/core/advisory-anchor";
import { artifacts, disposition, fixed, LEGACY } from "../fixtures/advisory-disposition";
import { storedDisposition } from "../fixtures/stored-disposition";
import { expectBrandMintedOnlyBy } from "../fixtures/brand-minting";

describe("dispositionAnchor and anchorHolds: the region a decision was made over", () => {
  const LINES = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8";
  const at = (line: number | null, file: string | null = "src/t1.ts") => ({ file, line });

  it("anchors a Finding's line and two lines either side, held while that region appears anywhere in its file", () => {
    const anchor = dispositionAnchor(at(4), artifacts({ "src/t1.ts": LINES }));
    expect(anchor).toMatchObject({ kind: "lines", file: "src/t1.ts", lineCount: 5 });
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": `${LINES}\nappended` }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": `inserted\n${LINES}` }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": LINES.replace("l8", "L8") }))).toBe(true);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": LINES.replace("l4", "L4") }))).toBe(false);
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": null }))).toBe(false);
    expect(dispositionAnchor(at(1), artifacts({ "src/t1.ts": LINES }))).toMatchObject({ lineCount: 3 });
  });

  it("anchors the whole file when the Finding names no line in it, and the reviewed set when it names no reviewed file", () => {
    const base = artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "b" });
    expect(dispositionAnchor(at(null), base)).toEqual({ kind: "file", file: "src/t1.ts", digest: anchorDigest("src/t1.ts", base) });
    expect(dispositionAnchor(at(9), base)).toMatchObject({ kind: "file" });
    expect(dispositionAnchor(at(1, "README.md"), base)).toEqual({ kind: "task", digest: anchorDigest(null, base) });
    expect(anchorHolds(dispositionAnchor(at(null), base), artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(true);
    expect(anchorHolds(dispositionAnchor(at(null, null), base), artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(false);
  });

  it("anchors the whole file when the Finding's window recurs in it, so an edit to the region itself lapses it", () => {
    const lines = ["}", "", "}", "", "}", "", "}", "", "}", "", "const x = 1;"];
    const anchor = dispositionAnchor(at(3), artifacts({ "src/t1.ts": lines.join("\n") }));
    expect(anchor).toMatchObject({ kind: "file", file: "src/t1.ts" });
    // Line 3 edited: its old window still occurs at lines 5-9, so a lines anchor would have held.
    const edited = lines.map((line, index) => (index === 2 ? "};" : line)).join("\n");
    expect(anchorHolds(anchor, artifacts({ "src/t1.ts": edited }))).toBe(false);
    expect(dispositionAnchor(at(11), artifacts({ "src/t1.ts": lines.join("\n") }))).toMatchObject({ kind: "lines", lineCount: 3 });
  });

  it("always holds over the bytes it was taken from (property)", () => {
    fc.assert(fc.property(fc.array(fc.string({ maxLength: 6 }), { minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 14 }),
      (lines, line) => {
        const bytes = artifacts({ "src/t1.ts": lines.join("\n") });
        expect(anchorHolds(dispositionAnchor(at(line), bytes), bytes)).toBe(true);
      }));
  });
});

describe("anchorDigest: the version 1 anchor", () => {
  const base = artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "b" });
  it("follows the advisory's own reviewed file, else the whole reviewed set, and tells absent from present", () => {
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": "a", "src/t1.test.ts": "B" }))).toBe(anchorDigest("src/t1.ts", base));
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": "A", "src/t1.test.ts": "b" }))).not.toBe(anchorDigest("src/t1.ts", base));
    expect(anchorDigest(null, base)).toBe(anchorDigest("README.md", base));
    expect(anchorDigest("src/t1.ts", artifacts({ "src/t1.ts": null, "src/t1.test.ts": "b" }))).not.toBe(anchorDigest("src/t1.ts", base));
  });
});

describe("AnchorDigest", () => {
  it("is minted only by core/advisory-anchor", () => {
    expectBrandMintedOnlyBy("AnchorDigest", "src/core/advisory-anchor.ts");
  });
});

describe("decisionAnchorHolds: one rule for whether a decision still covers the reviewed bytes, whatever its version", () => {
  const reviewed = artifacts({ "src/t1.ts": "l1\nl2\nl3\nl4\nl5\nl6", "src/t1.test.ts": "t" });
  const edited = artifacts({ "src/t1.ts": "l1\nl2\nl3\nL4\nl5\nl6", "src/t1.test.ts": "t" });

  it("holds a version 1 record while the advisory's file digest is unchanged (ADR-0090)", () => {
    const legacy = storedDisposition({ ...LEGACY, anchor: anchorDigest("src/t1.ts", reviewed) });
    expect(decisionAnchorHolds(legacy, "src/t1.ts", reviewed)).toBe(true);
    expect(decisionAnchorHolds(legacy, "src/t1.ts", edited)).toBe(false);
    // A version 1 record named no file of the Task: its anchor was the Task's whole reviewed set.
    expect(decisionAnchorHolds(legacy, null, reviewed)).toBe(false);
  });

  it("holds a current record while its anchor holds, and never a record with no anchor", () => {
    const anchor = dispositionAnchor({ file: "src/t1.ts", line: 4 }, reviewed);
    const deferred = disposition({ anchor });
    expect(decisionAnchorHolds(deferred, "src/t1.ts", reviewed)).toBe(true);
    expect(decisionAnchorHolds(deferred, "src/t1.ts", edited)).toBe(false);
    expect(decisionAnchorHolds(fixed(), "src/t1.ts", reviewed)).toBe(false);
  });
});
