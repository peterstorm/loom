import { describe, expect, it } from "vitest";
import { withAnswerFormat } from "../../src/core/answer-formats";
import { selectPiSpawnMode, type PiSpawnMode } from "../../src/core/pi-spawn-input";
import { expandAnswerFormats } from "../../../pi/answer-format-expansion";

const modeOf = (input: unknown): PiSpawnMode => {
  const mode = selectPiSpawnMode(input);
  if (mode === null) throw new Error("the batch selects no mode");
  return mode;
};

describe("expandAnswerFormats", () => {
  it("rewrites only the items whose prompt states no format yet, at their own address: a judge's request states its own", () => {
    const mode = modeOf({ tasks: [
      { agent: "code-reviewer", task: "Review." },
      { agent: "security-critic-agent", task: "Judge." },
      { agent: "arch-judge-agent", task: "Rank." },
      { agent: "security-hunter-agent", task: "Hunt." },
    ] });
    expect(expandAnswerFormats(mode)).toEqual({ ok: true, rewrites: [
      { address: { mode: "parallel", index: 1 }, task: withAnswerFormat("security-critic-agent", "Judge.") },
      { address: { mode: "parallel", index: 3 }, task: withAnswerFormat("security-hunter-agent", "Hunt.") },
    ] });
  });

  it("leaves a task that already states its format alone", () => {
    const task = withAnswerFormat("decompose-agent", "Decompose.");
    expect(expandAnswerFormats(modeOf({ agent: "decompose-agent", task }))).toEqual({ ok: true, rewrites: [] });
  });

  it("skips an item with no text to extend: the admission refuses it", () => {
    expect(expandAnswerFormats(modeOf({ tasks: [null, { agent: "security-critic-agent" }] }))).toEqual({ ok: true, rewrites: [] });
  });
});
