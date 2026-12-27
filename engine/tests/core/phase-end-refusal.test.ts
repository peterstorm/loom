import { describe, expect, it } from "vitest";
import {
  PHASE_END_MAX_BLOCKS,
  decideRefusedPhaseEnd,
  parsePhaseRefusalNote,
  renderPhaseRefusals,
  type PhaseRefusalNote,
} from "../../src/core/phase-end-refusal";

const issued = (blocks: number) => ({ kind: "holdable", issued: { kind: "count", blocks } }) as const;

describe("decideRefusedPhaseEnd", () => {
  it("holds the agent open with the diagnostic, up to the cap, then settles", () => {
    for (let blocks = 0; blocks < PHASE_END_MAX_BLOCKS; blocks++) {
      expect(decideRefusedPhaseEnd("INV-1: no tier", issued(blocks))).toEqual({
        kind: "hold-open",
        blocks: blocks + 1,
        message: expect.stringMatching(new RegExp(`^INV-1: no tier\\n\\n.*block ${blocks + 1} of ${PHASE_END_MAX_BLOCKS}`, "u")),
      });
    }
    expect(decideRefusedPhaseEnd("INV-1: no tier", issued(PHASE_END_MAX_BLOCKS)))
      .toEqual({ kind: "settle", why: "the agent was held open 3 times over it" });
  });

  it("settles, saying why, when a block cannot reach the agent or cannot be counted", () => {
    expect(decideRefusedPhaseEnd("d", { kind: "unholdable", why: "it already handed back" }))
      .toEqual({ kind: "settle", why: "it already handed back" });
    expect(decideRefusedPhaseEnd("d", { kind: "holdable", issued: { kind: "unreadable", reason: "EACCES" } }))
      .toEqual({ kind: "settle", why: "the count of its earlier blocks cannot be read: EACCES" });
  });
});

describe("the phase refusal note", () => {
  const note: PhaseRefusalNote = { kind: "phase-refused", phase: "architecture", message: "plan p.md is refused:\n- INV-1: no tier" };

  it("survives its sidecar", () => {
    expect(parsePhaseRefusalNote(JSON.parse(JSON.stringify(note)))).toEqual(note);
  });

  it.each([
    ["no object", null],
    ["text", "phase-refused"],
    ["another kind", { ...note, kind: "stop-check" }],
    ["an unknown phase", { ...note, phase: "design" }],
    ["a blank message", { ...note, message: " " }],
    ["no message", { ...note, message: undefined }],
  ])("is null for %s", (_name, raw) => {
    expect(parsePhaseRefusalNote(raw)).toBeNull();
  });

  it("renders each refusal under its phase and names the remedy; nothing for none", () => {
    expect(renderPhaseRefusals([])).toBeNull();
    const rendered = renderPhaseRefusals([note]);
    expect(rendered).toContain("- architecture: plan p.md is refused:\n  - INV-1: no tier");
    expect(rendered).toContain("Re-spawn its agent");
  });
});
