import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isOrchestrationRecordPath, ORCHESTRATION_RECORD_ROOTS } from "../../src/core/orchestration-records";
import { changedPathUnion, deriveReviewScope, leaveOutOrchestrationRecords, recordsOnlyRefusal } from "../../src/core/scope-classification";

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

/** A repository path outside every record root. */
const codePath = fc.array(segment, { minLength: 1, maxLength: 3 })
  .map((parts) => `src/${parts.join("/")}`);
const recordPath = fc.tuple(root, tail).map(([recordRoot, rest]) => `${recordRoot}/${rest}`);
const anyPath = fc.oneof(codePath, recordPath);
const changeSet = fc.array(anyPath, { maxLength: 6 });
const changeLists = fc.record({ unstaged: changeSet, staged: changeSet, committed: changeSet });

describe("leaveOutOrchestrationRecords", () => {
  it("lists a record once however many change sets hold it, and keeps it out of every list", () => {
    const partition = leaveOutOrchestrationRecords({
      unstaged: [".claude/plans/old.md", "src/a.ts"],
      staged: [".claude/plans/old.md"],
      committed: [".claude/plans/old.md", ".claude/specs/s/spec.md", "src/a.ts"],
    });
    expect(partition.records).toEqual([".claude/plans/old.md", ".claude/specs/s/spec.md"]);
    expect(partition.lists).toEqual({ unstaged: ["src/a.ts"], staged: [], committed: ["src/a.ts"] });
  });

  it("loses no path: the kept union and the records together are exactly the observed union", () => {
    fc.assert(fc.property(changeLists, (observed) => {
      const partition = leaveOutOrchestrationRecords(observed);
      const rejoined = new Set([...changedPathUnion(partition.lists), ...partition.records]);
      return rejoined.size === new Set(changedPathUnion(observed)).size &&
        changedPathUnion(observed).every((path) => rejoined.has(path));
    }));
  });

  it("is idempotent: partitioning record-free lists leaves nothing more out", () => {
    fc.assert(fc.property(changeLists, (observed) => {
      const once = leaveOutOrchestrationRecords(observed);
      const twice = leaveOutOrchestrationRecords(once.lists);
      return twice.records.length === 0 && JSON.stringify(twice.lists) === JSON.stringify(once.lists);
    }));
  });
});

describe("deriveReviewScope", () => {
  it("reviews the code and reports the records it left out when a change holds both", () => {
    expect(deriveReviewScope(leaveOutOrchestrationRecords({
      unstaged: ["src/x.ts", ".claude/plans/p.md"], staged: [], committed: [],
    }))).toEqual({ kind: "reviewable", paths: ["src/x.ts"], leftOutRecords: [".claude/plans/p.md"] });
  });

  it("refuses a change that holds only records, naming them", () => {
    expect(deriveReviewScope(leaveOutOrchestrationRecords({
      unstaged: [".claude/retros/r.md"], staged: [".claude/plans/p.md"], committed: [],
    }))).toEqual({ kind: "records-only", records: [".claude/plans/p.md", ".claude/retros/r.md"] });
  });

  it("leaves an empty change to the scope parser's own refusal", () => {
    expect(deriveReviewScope(leaveOutOrchestrationRecords({ unstaged: [], staged: [], committed: [] })))
      .toEqual({ kind: "no-change" });
  });

  it("never puts a record in a derived scope, and refuses only when nothing else changed", () => {
    fc.assert(fc.property(changeLists, (observed) => {
      const derived = deriveReviewScope(leaveOutOrchestrationRecords(observed));
      const hasCode = changedPathUnion(observed).some((path) => !isOrchestrationRecordPath(path));
      if (derived.kind === "reviewable") return hasCode && derived.paths.every((path) => !isOrchestrationRecordPath(path));
      return !hasCode;
    }));
  });
});

describe("recordsOnlyRefusal", () => {
  it("names the records and the flag that reviews them", () => {
    const refusal = recordsOnlyRefusal([".claude/plans/p.md", ".claude/specs/s/spec.md"]);
    expect(refusal).toContain(".claude/plans/p.md, .claude/specs/s/spec.md");
    expect(refusal).toContain("ADR-0135");
    expect(refusal).toContain("--files");
    expect(refusal).not.toContain("more");
  });

  it("names the first five records and counts the rest", () => {
    const records = Array.from({ length: 8 }, (_, index) => `.claude/plans/p${index}.md`);
    const refusal = recordsOnlyRefusal([records[0]!, ...records.slice(1)]);
    expect(refusal).toContain(records.slice(0, 5).join(", "));
    expect(refusal).not.toContain(records[5]);
    expect(refusal).toContain("and 3 more");
  });
});
