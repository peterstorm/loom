/** Asking the repository two questions together: one need, one view, both answers (loom#349). */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { askedTogether, NOTHING_NEEDED, NOTHING_SEEN, type RepositoryQuestion, type RepositoryView } from "../../src/core/repository-view";

const PATHS = ["a.ts", "b.ts", "c.md", "d.json"];
type Asked = Readonly<{ reads: readonly string[]; presence: readonly string[] }> | null;

/** A question that needs what `asked` names, nothing when null, and answers with the view it was given. */
const questionOf = (asked: Asked): RepositoryQuestion<RepositoryView> => ({
  need: asked === null ? NOTHING_NEEDED : { kind: "files", reads: (path) => asked.reads.includes(path), presence: asked.presence },
  answer: (view) => view,
});

describe("askedTogether", () => {
  it("needs a path exactly when one of the questions does, and the repository when one of them needs it", () => {
    const asked = fc.option(fc.record({ reads: fc.subarray(PATHS), presence: fc.subarray(PATHS) }));
    fc.assert(fc.property(asked, asked, fc.constantFrom(...PATHS), (one, other, path) => {
      const { need } = askedTogether(questionOf(one), questionOf(other));
      const either = (names: (rule: NonNullable<Asked>) => readonly string[]): boolean =>
        [one, other].some((rule) => rule !== null && names(rule).includes(path));
      expect(need.kind).toBe(one === null && other === null ? "nothing" : "files");
      expect(need.kind === "files" && need.reads(path)).toBe(either(({ reads }) => reads));
      expect(need.kind === "files" && need.presence.includes(path)).toBe(either(({ presence }) => presence));
    }));
  });

  it("answers both from the one view, in order", () => {
    const size = { need: NOTHING_NEEDED, answer: ({ files }: RepositoryView) => files.length };
    const [seen, count] = askedTogether(questionOf(null), size).answer(NOTHING_SEEN);
    expect(seen).toBe(NOTHING_SEEN);
    expect(count).toBe(0);
  });
});
