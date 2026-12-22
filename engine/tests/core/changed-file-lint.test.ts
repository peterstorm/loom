/** Changed-File Lint (ADR-0164): the verdict, its receipt entry, and what it does to a Proof. */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CHANGED_FILE_LINT_CLEAN,
  changedFileLintFailureKind,
  changedFileLintOf,
  parseChangedFileLint,
  parseChangedFileLintFailureKind,
  renderChangedFileLintBlock,
  type LintFinding,
} from "../../src/core/changed-file-lint";
import { nonEmptyOf, type NonEmpty } from "../../src/core/orchestration-contract/identity";
import { evaluateTaskProof, parseProofFailure } from "../../src/core/proof-obligations";
import { observedEvidence } from "../fixtures/task-lifecycle";

const FINDING = "src/a.ts:3 [no-nested-ternary] a ? b : c ? d : e — use match";
const finding = fc.string({ minLength: 1, maxLength: 200 }).filter((text) => text.trim() !== "");
const findings: fc.Arbitrary<NonEmpty<LintFinding>> = fc
  .tuple(finding, fc.array(finding, { maxLength: 30 }))
  .map(([head, tail]) => nonEmptyOf(head, ...tail));

describe("the verdict", () => {
  it("is clean exactly when there is no finding", () => {
    expect(changedFileLintOf([])).toBe(CHANGED_FILE_LINT_CLEAN);
    expect(changedFileLintOf([FINDING])).toEqual({ kind: "failing", findings: [FINDING] });
  });

  it("round-trips the wire", () => {
    fc.assert(fc.property(fc.array(finding, { maxLength: 5 }), (all) => {
      const lint = changedFileLintOf(all);
      expect(parseChangedFileLint(JSON.parse(JSON.stringify(lint)))).toEqual({ ok: true, value: lint });
    }));
  });

  it.each([
    ["absent", undefined],
    ["failing with nothing found", { kind: "failing", findings: [] }],
    ["failing with a blank finding", { kind: "failing", findings: [" "] }],
    ["clean with findings", { kind: "clean", findings: [FINDING] }],
    ["an unknown kind", { kind: "skipped" }],
  ])("refuses one that is %s", (_name, raw) => {
    expect(parseChangedFileLint(raw).ok).toBe(false);
  });
});

describe("the receipt entry", () => {
  it("fits the bound and accounts for every finding", () => {
    fc.assert(fc.property(findings, fc.integer({ min: 80, max: 4_096 }), (all, bound) => {
      const kind = changedFileLintFailureKind(all, bound);
      expect(kind.length).toBeLessThanOrEqual(bound);
      const parsed = parseChangedFileLintFailureKind(kind);
      if (!parsed.ok) throw new Error(parsed.errors.join());
      expect(parsed.value.shown).toEqual(all.slice(0, parsed.value.shown.length));
      expect(parsed.value.shown.length + parsed.value.omitted).toBe(all.length);
    }));
  });

  it("keeps every finding when they fit", () => {
    expect(parseChangedFileLintFailureKind(changedFileLintFailureKind([FINDING], 4_096)))
      .toEqual({ ok: true, value: { shown: [FINDING], omitted: 0 } });
  });

  it.each([
    "proof:task-not-completed",
    "proof:changed-files-fail-lint ",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[]}",
    "proof:changed-files-fail-lint {\"omitted\":-1,\"shown\":[\"x\"]}",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[\"x\"],\"more\":1}",
    "proof:changed-files-fail-lint {\"omitted\":0,\"shown\":[1]}",
  ])("refuses %s", (kind) => {
    expect(parseChangedFileLintFailureKind(kind).ok).toBe(false);
  });
});

describe("the task-completed obligation", () => {
  const completion = (taskCompleted: boolean, all: readonly LintFinding[]) => {
    const proof = evaluateTaskProof(
      { newTestsRequired: false, declaredArtifacts: [], declaredArtifactExpectation: "changed" },
      observedEvidence({ taskCompleted, filesModified: [], changedFileLint: changedFileLintOf(all) }),
    );
    return proof.results.find(({ obligation }) => obligation.kind === "task-completed");
  };

  it("fails with the findings when a changed file fails lint", () => {
    const failed = completion(true, [FINDING]);
    expect(failed).toMatchObject({ state: "failed", failure: { kind: "changed-files-fail-lint", findings: [FINDING] } });
    expect(parseProofFailure({ kind: "changed-files-fail-lint", findings: [FINDING] })).toMatchObject({ ok: true });
    expect(parseProofFailure({ kind: "changed-files-fail-lint", findings: [] }).ok).toBe(false);
  });

  it("is satisfied by a completed attempt whose files are clean", () => {
    expect(completion(true, [])).toMatchObject({ state: "satisfied" });
  });

  it("names the missing completion before any finding", () => {
    expect(completion(false, [FINDING])).toMatchObject({ failure: { kind: "task-not-completed" } });
  });
});

describe("the stop block", () => {
  it("lists the findings and counts the ones it leaves out", () => {
    const many = nonEmptyOf(FINDING, ...Array.from({ length: 41 }, (_, index) => `src/b.ts:${index + 1} [r] x — y`));
    const block = renderChangedFileLintBlock(many, 1);
    expect(block).toContain(FINDING);
    expect(block).toContain("- and 2 more");
    expect(block).toContain("hold your stop 1 more time(s)");
    expect(renderChangedFileLintBlock([FINDING], 0)).toContain("the settlement still refuses");
    expect(renderChangedFileLintBlock([FINDING], 0)).not.toContain("more\n");
  });
});
