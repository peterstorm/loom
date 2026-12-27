/** Uniting what several rules need of the repository into one need (loom#349). */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { NOTHING_NEEDED, unitedNeed, type RepositoryNeed } from "../../src/core/repository-view";

const PATHS = ["a.ts", "b.ts", "c.md", "d.json"];
type Asked = Readonly<{ reads: readonly string[]; presence: readonly string[] }> | null;

const needOf = (asked: Asked): RepositoryNeed =>
  (asked === null ? NOTHING_NEEDED : { kind: "files", reads: (path) => asked.reads.includes(path), presence: asked.presence });

describe("unitedNeed", () => {
  it("needs nothing when no rule does", () => {
    expect(unitedNeed([])).toBe(NOTHING_NEEDED);
    expect(unitedNeed([NOTHING_NEEDED, NOTHING_NEEDED])).toBe(NOTHING_NEEDED);
  });

  it("names a path exactly when one of the rules does", () => {
    const asked = fc.option(fc.record({ reads: fc.subarray(PATHS), presence: fc.subarray(PATHS) }));
    fc.assert(fc.property(fc.array(asked, { maxLength: 4 }), fc.constantFrom(...PATHS), (rules, path) => {
      const united = unitedNeed(rules.map(needOf));
      expect(united.kind === "files" && united.reads(path)).toBe(rules.some((rule) => rule?.reads.includes(path)));
      expect(united.kind === "files" && united.presence.includes(path)).toBe(rules.some((rule) => rule?.presence.includes(path)));
    }));
  });

  it("still lists the repository for a rule that needs only its listing", () => {
    expect(unitedNeed([NOTHING_NEEDED, needOf({ reads: [], presence: [] })]).kind).toBe("files");
  });
});
