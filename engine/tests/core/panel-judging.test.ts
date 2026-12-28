/** The pure half of the architecture-panel program: its registration, its slots and what a judge's answer admits. */
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  decidePanelJudgeSlot,
  movedPanelFiles,
  panelJudgeSlots,
  parsePanelJudgingStart,
  parseRegisteredPanelJudgingProgram,
  registerPanelJudging,
  serializePanelVerdicts,
  type PanelFile,
} from "../../src/core/panel-judging";
import { candidateFilename, parseJudgeVerdict, serializeJudgeVerdict } from "../../src/core/panel-contract";
import { mintedCriterion } from "../fixtures/architecture-criterion";
import { value } from "../fixtures/parse-result";
import { judgeVerdict, PANEL_CRITERIA } from "../fixtures/panel-run";

const CRITERIA = PANEL_CRITERIA.map(mintedCriterion);
const CANDIDATES = [candidateFilename("simplicity-first"), candidateFilename("type-driven-fp")];
const INPUT = { schemaVersion: 1, manifest: "panel-runs/run-1/manifest.json", designers: 2 } as const;
const digest = fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: 64, maxLength: 64 });
const files: fc.Arbitrary<readonly PanelFile[]> = fc.uniqueArray(fc.record({ path: fc.string({ minLength: 1 }), digest }),
  { minLength: 1, selector: ({ path }) => path });

describe("the start input and the registration", () => {
  it("round-trips through storage", () => {
    fc.assert(fc.property(files, (observed) => {
      const registered = value(registerPanelJudging("run-1", INPUT, observed));
      expect(parseRegisteredPanelJudgingProgram(JSON.parse(JSON.stringify(registered)))).toEqual({ ok: true, value: registered });
    }));
  });

  it("refuses an unknown field, a missing one and a run that is no run id", () => {
    expect(parsePanelJudgingStart({ ...INPUT, criterion: "simplicity" }).ok).toBe(false);
    expect(parsePanelJudgingStart({ schemaVersion: 1, designers: 2 })).toMatchObject({ ok: false, error: expect.stringContaining("manifest") });
    expect(registerPanelJudging("../run", INPUT, [{ path: "manifest.json", digest: "a".repeat(64) }]).ok).toBe(false);
  });
});

describe("movedPanelFiles", () => {
  it("is null for the same files in any order, and names a file that changed, went or came", () => {
    fc.assert(fc.property(files, digest, (issued, other) => {
      expect(movedPanelFiles(issued, [...issued].reverse())).toBeNull();
      const [first, ...rest] = issued;
      fc.pre(first!.digest !== other);
      for (const moved of [
        movedPanelFiles(issued, [{ ...first!, digest: other }, ...rest]),
        movedPanelFiles(issued, rest),
        movedPanelFiles(rest, issued),
      ]) expect(moved).toBe(`the panel run changed since its judges were issued: ${first!.path}`);
    }));
  });
});

describe("panelJudgeSlots", () => {
  const observed = [{ path: "manifest.json", digest: "a".repeat(64) }];
  it("gives each criterion a slot in order, whose id changes with the run and with every file", () => {
    const slots = panelJudgeSlots({ runId: "run-1", files: observed }, CRITERIA);
    expect(slots.map(({ criterion }) => criterion)).toEqual(CRITERIA);
    const ids = [
      ...slots,
      ...panelJudgeSlots({ runId: "run-2", files: observed }, CRITERIA),
      ...panelJudgeSlots({ runId: "run-1", files: [{ path: "manifest.json", digest: "b".repeat(64) }] }, CRITERIA),
    ].map(({ slotId }) => slotId);
    expect(new Set(ids).size).toBe(9);
    expect(panelJudgeSlots({ runId: "run-1", files: observed }, CRITERIA)).toEqual(slots);
  });
});

describe("what a judge's answer admits", () => {
  const [slot] = panelJudgeSlots({ runId: "run-1", files: [] }, CRITERIA);
  const decide = (answer: unknown) => decidePanelJudgeSlot(CANDIDATES)(slot!,
    { kind: "captured", text: typeof answer === "string" ? answer : JSON.stringify(answer), digest: "d" }, { kind: "absent" });

  it("admits a whole verdict on its own criterion", () => {
    expect(decide(judgeVerdict("simplicity"))).toMatchObject({ kind: "admitted", attempt: 1, answer: { criterion: "simplicity" } });
  });

  it("owes a retry that says why for another criterion, a skipped candidate and no JSON", () => {
    for (const [answer, why] of [
      [judgeVerdict("pure functional core"), "criterion"],
      [judgeVerdict("simplicity", CANDIDATES.slice(1)), CANDIDATES[0]],
      ["I like the first one best.", "JSON"],
    ] as const) {
      const decision = decide(answer);
      expect(decision).toMatchObject({ kind: "awaiting", attempt: 2 });
      expect(decision.kind === "awaiting" ? decision.diagnostic : null).toContain(why);
    }
  });

  it("serializes the verdicts as the JSON array the finalizer is given", () => {
    const verdicts = CRITERIA.map((criterion) => {
      const parsed = parseJudgeVerdict(JSON.stringify(judgeVerdict(criterion)), criterion, CANDIDATES);
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      return parsed.value;
    });
    expect(JSON.parse(serializePanelVerdicts(verdicts))).toEqual(verdicts.map((verdict) => JSON.parse(serializeJudgeVerdict(verdict))));
    expect(serializePanelVerdicts(verdicts)).not.toMatch(/\{[A-Za-z_]\w*\}/);
  });
});
