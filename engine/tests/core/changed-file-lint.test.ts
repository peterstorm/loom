/** Changed-File Lint (ADR-0164): the verdict, its receipt entry, and what it does to a Proof. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CHANGED_FILE_LINT_CLEAN,
  changedFileLintFailureKind,
  changedFileLintOf,
  describeLintFailure,
  lintFindingOf,
  parseChangedFileLint,
  parseChangedFileLintFailureKind,
  renderChangedFileLintBlock,
  type LintFailure,
  type LintFinding,
} from "../../src/core/changed-file-lint";
import { nonEmptyOf, type NonEmpty } from "../../src/core/orchestration-contract/identity";
import { derivePendingTaskProof, evaluateTaskProof, parseProofFailure, showsCompletion } from "../../src/core/proof-obligations";
import { observedEvidence } from "../fixtures/task-lifecycle";

const findingAt = (line: number): LintFinding =>
  lintFindingOf({ path: "src/a.ts", line, rule: "no-nested-ternary", text: "a ? b : c ? d : e", fixHint: "use match" });
const FINDING = findingAt(3);
const SKEW = "The rules ran from /other/checkout";
const failed = (...findings: NonEmpty<LintFinding>): LintFailure => ({ findings, skew: null });

const text = fc.string({ unit: "binary", maxLength: 900 });
const finding: fc.Arbitrary<LintFinding> = fc
  .record({ path: fc.constantFrom("src/a.ts", "tests/b.test.ts"), line: fc.nat(), rule: fc.constantFrom("r", "no-duplicate-block"), text, fixHint: text })
  .map(lintFindingOf);
const findings: fc.Arbitrary<NonEmpty<LintFinding>> = fc
  .tuple(finding, fc.array(finding, { maxLength: 30 }))
  .map(([head, tail]) => nonEmptyOf(head, ...tail));
const skews = fc.option(text.filter((raw) => raw.trim() !== ""), { nil: null });
/** A failed lint as its own constructor builds it. */
const failures: fc.Arbitrary<LintFailure> = fc.tuple(findings, skews).map(([all, skew]) => {
  const lint = changedFileLintOf(all, skew);
  if (lint.kind !== "failing") throw new Error("a finding fails the lint");
  return { findings: lint.findings, skew: lint.skew };
});

describe("a finding", () => {
  it("is one line that names its place and keeps its fix when the source line is long", () => {
    const long = lintFindingOf({ path: "src/a.ts", line: 9, rule: "r", text: `x${"y".repeat(5_000)}\n  z`, fixHint: "split it" });
    expect(long).toMatch(/^src\/a\.ts:9 \[r\] xy+… — split it$/u);
  });

  it("is never blank, never two lines and always bounded", () => {
    fc.assert(fc.property(finding, (one) => {
      expect(one).toMatch(/^\S+:\d+ \[/u);
      expect(one).not.toMatch(/[\r\n]/u);
      expect(one.length).toBeLessThanOrEqual(600);
    }));
  });
});

describe("the verdict", () => {
  it("is clean exactly when there is no finding", () => {
    expect(changedFileLintOf([], SKEW)).toBe(CHANGED_FILE_LINT_CLEAN);
    expect(changedFileLintOf([FINDING], SKEW)).toEqual({ kind: "failing", findings: [FINDING], skew: SKEW });
  });

  it("round-trips the wire", () => {
    fc.assert(fc.property(fc.array(finding, { maxLength: 5 }), skews, (all, skew) => {
      const lint = changedFileLintOf(all, skew);
      expect(parseChangedFileLint(JSON.parse(JSON.stringify(lint)))).toEqual({ ok: true, value: lint });
    }));
  });

  it.each([
    ["absent", undefined],
    ["failing with nothing found", { kind: "failing", findings: [], skew: null }],
    ["failing with a blank finding", { kind: "failing", findings: [" "], skew: null }],
    ["failing with a finding of two lines", { kind: "failing", findings: ["a\nb"], skew: null }],
    ["failing with findings that are no list", { kind: "failing", findings: FINDING, skew: null }],
    ["failing with a blank skew", { kind: "failing", findings: [FINDING], skew: " " }],
    ["failing without its skew", { kind: "failing", findings: [FINDING] }],
    ["clean with findings", { kind: "clean", findings: [FINDING] }],
    ["an unknown kind", { kind: "skipped" }],
  ])("refuses one that is %s", (_name, raw) => {
    expect(parseChangedFileLint(raw).ok).toBe(false);
  });
});

describe("the receipt entry", () => {
  it("fits the bound and accounts for every finding", () => {
    fc.assert(fc.property(failures, fc.integer({ min: 3_800, max: 8_000 }), (failure, bound) => {
      const all = failure.findings;
      const kind = changedFileLintFailureKind(failure, bound);
      expect(kind.length).toBeLessThanOrEqual(bound);
      const parsed = parseChangedFileLintFailureKind(kind);
      if (!parsed.ok) throw new Error(parsed.errors.join());
      expect(parsed.value.shown).toEqual(all.slice(0, parsed.value.shown.length));
      expect(parsed.value.shown.length + parsed.value.omitted).toBe(all.length);
      expect(parsed.value.skew).toBe(failure.skew);
    }));
  });

  it("keeps as many findings as fit and leaves out only the rest", () => {
    const [first, ...rest] = Array.from({ length: 40 }, (_, line) => findingAt(line));
    if (first === undefined) throw new Error("the fixture has findings");
    const failure = failed(first, ...rest);
    const whole = changedFileLintFailureKind(failure, 100_000).length;
    const shownWithin = (bound: number) => {
      const kind = changedFileLintFailureKind(failure, bound);
      expect(kind.length).toBeLessThanOrEqual(bound);
      const parsed = parseChangedFileLintFailureKind(kind);
      if (!parsed.ok) throw new Error(parsed.errors.join());
      return parsed.value.shown.length;
    };
    expect(shownWithin(whole)).toBe(40);
    expect(shownWithin(whole - 1)).toBe(39);
    expect(shownWithin(Math.floor(whole / 2))).toBeGreaterThan(15);
  });

  it("keeps every finding when they fit", () => {
    expect(parseChangedFileLintFailureKind(changedFileLintFailureKind({ findings: [FINDING], skew: SKEW }, 4_096)))
      .toEqual({ ok: true, value: { shown: [FINDING], omitted: 0, skew: SKEW } });
  });

  it.each([
    "proof:task-not-completed",
    "proof:changed-files-fail-lint ",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[],\"skew\":null}",
    "proof:changed-files-fail-lint {\"omitted\":-1,\"shown\":[\"x\"],\"skew\":null}",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[\"x\"],\"skew\":null,\"more\":1}",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[\"x\"],\"skew\":7}",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[1],\"skew\":null}",
  ])("refuses %s", (kind) => {
    expect(parseChangedFileLintFailureKind(kind).ok).toBe(false);
  });
});

describe("the task-completed obligation", () => {
  const completion = (taskCompleted: boolean, all: readonly LintFinding[]) => {
    const proof = evaluateTaskProof(
      { newTestsRequired: false, declaredArtifacts: [], declaredArtifactExpectation: "changed" },
      observedEvidence({ taskCompleted, filesModified: [], changedFileLint: changedFileLintOf(all, null) }),
    );
    return proof.results.find(({ obligation }) => obligation.kind === "task-completed");
  };

  it("fails with the findings when a changed file fails lint", () => {
    expect(completion(true, [FINDING])).toMatchObject({ state: "failed", failure: { kind: "changed-files-fail-lint", findings: [FINDING] } });
    expect(parseProofFailure({ kind: "changed-files-fail-lint", findings: [FINDING], skew: SKEW })).toMatchObject({ ok: true });
    expect(parseProofFailure({ kind: "changed-files-fail-lint", findings: [], skew: null }).ok).toBe(false);
  });

  it("is satisfied by a completed attempt whose files are clean", () => {
    expect(completion(true, [])).toMatchObject({ state: "satisfied" });
  });

  it("names the missing completion before any finding", () => {
    expect(completion(false, [FINDING])).toMatchObject({ failure: { kind: "task-not-completed" } });
  });

  it("reads back as completed exactly when the attempt completed, whatever the lint said", () => {
    for (const all of [[], [FINDING]]) {
      for (const taskCompleted of [true, false]) {
        const result = completion(taskCompleted, all);
        if (result === undefined) throw new Error("every Proof owes task-completed");
        expect(showsCompletion([result])).toBe(taskCompleted);
      }
    }
    const pending = derivePendingTaskProof({ newTestsRequired: false, declaredArtifacts: ["src/a.ts"], declaredArtifactExpectation: "changed" });
    expect(showsCompletion(pending.results)).toBe(false);
    const other = evaluateTaskProof(
      { newTestsRequired: false, declaredArtifacts: ["src/a.ts"], declaredArtifactExpectation: "changed" },
      observedEvidence({ taskCompleted: false, filesModified: ["src/a.ts"] }),
    );
    expect(other.results.some(({ state }) => state === "satisfied")).toBe(true);
    expect(showsCompletion(other.results)).toBe(false);
  });
});

describe("the stop block", () => {
  it("lists the findings and counts the ones it leaves out", () => {
    const many = failed(FINDING, ...Array.from({ length: 41 }, (_, index) => findingAt(index + 10)));
    const block = renderChangedFileLintBlock(many, 1);
    expect(block).toContain(FINDING);
    expect(block).toContain("- and 2 more");
    expect(block).toContain("hold your stop 1 more time(s)");
    expect(renderChangedFileLintBlock(failed(FINDING), 0)).toContain("the settlement still refuses");
    expect(renderChangedFileLintBlock(failed(FINDING), 0)).not.toContain("more\n");
    expect(describeLintFailure(many)).toBe(`42 finding(s), first ${FINDING}`);
  });

  it("says why the rules may differ before it lists any finding, and only when they do", () => {
    const block = renderChangedFileLintBlock({ findings: [FINDING], skew: SKEW }, 1);
    expect(block.indexOf(SKEW)).toBeGreaterThan(0);
    expect(block.indexOf(SKEW)).toBeLessThan(block.indexOf(FINDING));
    expect(renderChangedFileLintBlock(failed(FINDING), 1)).not.toContain("⚠");
  });
});
