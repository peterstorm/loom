import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isOrchestrationRecordPath, ORCHESTRATION_RECORD_ROOTS } from "../../src/core/orchestration-records";
import { recordsOnlyDerivedScopeRefusal } from "../../src/core/scope-classification";

/** One POSIX path segment: no slash, never empty. */
const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/).filter((part) => part !== "." && part !== "..");
const tail = fc.array(segment, { minLength: 1, maxLength: 4 }).map((parts) => parts.join("/"));
const root = fc.constantFrom(...ORCHESTRATION_RECORD_ROOTS);

describe("isOrchestrationRecordPath", () => {
  it.each([
    ".claude/specs",
    ".claude/specs/2026-12-02-alert-bridge-stateless-noc/spec.md",
    ".claude/specs/feature/panel-runs/run.1/digest.json",
    ".claude/plans/2026-12-07-pr-remediation.md",
    ".claude/retros/2026-12-07-wave-3.md",
  ])("%s is an Orchestration Record", (path) => {
    expect(isOrchestrationRecordPath(path)).toBe(true);
  });

  it.each([
    // Project content under the harness directory stays reviewable.
    ".claude/linter/rules/inv-1.json",
    ".claude/settings.json",
    ".claude/backlog/2026-11-30-deferred.md",
    // Engine evidence is a different class, excluded by reviewablePath instead.
    ".claude/reviews/review-and-fix-runs/run.1/result.json",
    // Segment boundaries: a longer or shorter name is another directory.
    ".claude/plansX/a.md",
    ".claude/plan/a.md",
    ".claude/specs-old/a.md",
    // Records are anchored at the repository root.
    "docs/.claude/plans/a.md",
    "src/plans/a.ts",
    // Pi writes its specs and plans under .claude too; .pi holds none.
    ".pi/plans/a.md",
  ])("%s is not an Orchestration Record", (path) => {
    expect(isOrchestrationRecordPath(path)).toBe(false);
  });

  it("holds every path beneath a root", () => {
    fc.assert(fc.property(root, tail, (recordRoot, rest) => isOrchestrationRecordPath(`${recordRoot}/${rest}`)));
  });

  it("is anchored at the repository root: nesting a record under any directory makes it project content", () => {
    fc.assert(fc.property(segment, root, tail, (parent, recordRoot, rest) =>
      !isOrchestrationRecordPath(`${parent}/${recordRoot}/${rest}`)));
  });

  it("matches whole segments: extending a root's last segment leaves the record class", () => {
    fc.assert(fc.property(root, segment, tail, (recordRoot, suffix, rest) =>
      !isOrchestrationRecordPath(`${recordRoot}${suffix}/${rest}`)));
  });
});

describe("recordsOnlyDerivedScopeRefusal", () => {
  it("allows a derived scope that still reviews something, whatever it left out", () => {
    expect(recordsOnlyDerivedScopeRefusal(["src/a.ts"], [".claude/plans/p.md"])).toBeNull();
  });

  it("leaves an empty change to the scope parser's own refusal", () => {
    expect(recordsOnlyDerivedScopeRefusal([], [])).toBeNull();
  });

  it("refuses a derived scope emptied by records, naming them and the flag that reviews them", () => {
    const refusal = recordsOnlyDerivedScopeRefusal([], [".claude/plans/p.md", ".claude/specs/s/spec.md"]);
    expect(refusal).toContain(".claude/plans/p.md, .claude/specs/s/spec.md");
    expect(refusal).toContain("ADR-0135");
    expect(refusal).toContain("--files");
    expect(refusal).not.toContain("more");
  });

  it("names the first five records and counts the rest", () => {
    const records = Array.from({ length: 8 }, (_, index) => `.claude/plans/p${index}.md`);
    const refusal = recordsOnlyDerivedScopeRefusal([], records);
    expect(refusal).toContain(records.slice(0, 5).join(", "));
    expect(refusal).not.toContain(records[5]);
    expect(refusal).toContain("and 3 more");
  });
});
