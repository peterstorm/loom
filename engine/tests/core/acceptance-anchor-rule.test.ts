/**
 * The Acceptance Anchor Rule (loom#320): which of its file's declared anchors
 * a testcase name decides. One rule, read by the Wave Gate, the affected stop
 * check and the contract Task's brief.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_FORM,
  ANCHOR_MENTION_SOURCE,
  ANCHOR_RULE_BRIEF,
  COVERABLE_ANCHOR,
  decidesAnchor,
  isUnanchored,
  testcaseAnchors,
  unanchoredReason,
} from "../../src/core/acceptance-contract";

const FILE_ANCHORS = ["FR-003", "AS-003"] as const;

describe("testcaseAnchors", () => {
  it("decides a declared anchor written as the id immediately followed by a colon, anywhere in the name", () => {
    expect(testcaseAnchors("AS-003: one call wins", FILE_ANCHORS)).toEqual(["AS-003"]);
    expect(testcaseAnchors("payload > AS-003: one call wins", FILE_ANCHORS)).toEqual(["AS-003"]);
  });

  it("decides nothing when the colon is not immediately after the id", () => {
    expect(testcaseAnchors("FR-003, SC-010: one call wins", FILE_ANCHORS)).toEqual([]);
    expect(testcaseAnchors("AS-003 : one call wins", FILE_ANCHORS)).toEqual([]);
    expect(testcaseAnchors("AS-003 one call wins", FILE_ANCHORS)).toEqual([]);
  });

  it("decides nothing for a real Requirement its file does not declare", () => {
    expect(testcaseAnchors("FR-046: one call wins", FILE_ANCHORS)).toEqual([]);
  });

  it("ignores ids outside the coverable grammar (SC-, NFR-), and an id glued to a longer word", () => {
    expect(testcaseAnchors("SC-010: one call wins", ["SC-010"])).toEqual([]);
    expect(testcaseAnchors("NFR-024: fast", ["NFR-024"])).toEqual([]);
    expect(testcaseAnchors("XAS-003: glued", FILE_ANCHORS)).toEqual([]);
  });

  it("matches the declared id exactly: a longer or shorter digit run is another id", () => {
    expect(testcaseAnchors("AS-0031: x", ["AS-003"])).toEqual([]);
    expect(testcaseAnchors("AS-03: x", ["AS-003"])).toEqual([]);
  });

  it("gives the same answer on every call: no global RegExp state carries between names", () => {
    const name = "payload > AS-003: one call wins";
    expect([1, 2, 3].map(() => testcaseAnchors(name, FILE_ANCHORS))).toEqual([["AS-003"], ["AS-003"], ["AS-003"]]);
  });

  it("isUnanchored and decidesAnchor are the rule's two predicates over a name", () => {
    expect(isUnanchored("payload > AS-003: wins", FILE_ANCHORS)).toBe(false);
    expect(isUnanchored("payload > SC-010: wins", FILE_ANCHORS)).toBe(true);
    expect(decidesAnchor("payload > AS-003: FR-003: wins", "FR-003")).toBe(true);
    expect(decidesAnchor("payload > FR-003, AS-003: wins", "FR-003")).toBe(false);
  });

  it("decides every declared anchor a name holds, in name order, each once", () => {
    expect(testcaseAnchors("AS-003: FR-003: AS-003: both", FILE_ANCHORS)).toEqual(["AS-003", "FR-003"]);
    expect(testcaseAnchors("FR-046: AS-003: one known, one foreign", FILE_ANCHORS)).toEqual(["AS-003"]);
  });

  it("property: a name holding a declared anchor's `<id>:` decides it, and a name with no colon decides nothing", () => {
    const anchor = fc.tuple(fc.constantFrom("FR", "AS"), fc.integer({ min: 0, max: 999 })).map(([kind, n]) => `${kind}-${String(n).padStart(3, "0")}`);
    const text = fc.string().filter((s) => !s.includes(":"));
    fc.assert(fc.property(anchor, text, text, (id, before, after) => {
      expect(COVERABLE_ANCHOR.test(id)).toBe(true);
      expect(testcaseAnchors(`${before} ${id}: ${after}`, [id])).toEqual([id]);
      expect(testcaseAnchors(`${before} ${id} ${after}`, [id])).toEqual([]);
    }));
  });
});

describe("the rule's text", () => {
  it("states the form, the exact pattern the gate matches, and the alert-bridge mislabels", () => {
    expect(ANCHOR_RULE_BRIEF).toContain(`\`${ANCHOR_FORM}\``);
    expect(ANCHOR_RULE_BRIEF).toContain(`\`/${ANCHOR_MENTION_SOURCE}/\``);
    expect(ANCHOR_MENTION_SOURCE).toBe("\\b((?:FR|AS)-\\d+):");
    expect(ANCHOR_RULE_BRIEF).toContain("`FR-052, SC-010: …` anchors nothing");
  });

  it("names the file's declared anchors and an example in the required form", () => {
    expect(unanchoredReason(["AS-003", "AS-004"])).toBe(
      "names none of its file's declared anchors (AS-003, AS-004): the name must hold one of them immediately followed by a colon, " +
      "'<ANCHOR>: …' (e.g. 'AS-003: …')");
  });
});
