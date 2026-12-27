import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { isAbsolute, resolve } from "node:path";
import { PLAN_ARTIFACT_ROOT, SPEC_ARTIFACT_ROOT } from "../../src/core/orchestration-records";
import {
  parsePhaseArtifact,
  parseSpecArtifactDirectory,
  phaseArtifactUpdates,
  projectRelativePath,
  projectRootForStateFile,
  resolvesWithin,
} from "../../src/core/phase-artifact-paths";

/**
 * The rule both harnesses record `spec_file`/`plan_file` by. It used to be
 * spelled twice, inline, as `String.includes(".claude/specs/")` — a test that a
 * traversal path passes while resolving outside the tree. These cases pin the
 * resolved reading, with no filesystem involved: nothing here asks whether a
 * path exists, which is exactly why the rule can be tested at all.
 */

/** The seam requires an explicit boundary; no production caller defaults it. */
const BOUNDARY = "/worktree-b";

/** The classification alone, for the cases that pin only which kind a path is. */
const kindOf = (filePath: string, specDir: string, baseDir: string) =>
  parsePhaseArtifact(filePath, specDir, baseDir)?.kind ?? null;

describe("parsePhaseArtifact", () => {
  it("accepts a spec and a plan inside their own directories", () => {
    expect(kindOf(".claude/specs/2026-08-16-thing/spec.md", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBe("spec");
    expect(kindOf(".claude/plans/2026-08-16-thing.md", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBe("plan");
  });

  it("refuses a traversal path that merely CONTAINS the directory name", () => {
    // The substring form both harnesses used returned true for this.
    const escape = ".claude/specs/../../../../tmp/evil/spec.md";
    expect(escape.includes(".claude/specs/")).toBe(true);
    expect(kindOf(escape, SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();

    const planEscape = ".claude/plans/../../../../tmp/evil/plan.md";
    expect(planEscape.includes(".claude/plans/")).toBe(true);
    expect(kindOf(planEscape, SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
  });

  it("scopes a spec to the run's own spec_dir when it has one", () => {
    const specDir = ".claude/specs/2026-08-16-mine";
    expect(kindOf(`${specDir}/spec.md`, specDir, BOUNDARY)).toBe("spec");
    // A sibling run's spec is a real spec.md in the shared root, and must not
    // be adopted by a run scoped elsewhere.
    expect(kindOf(".claude/specs/2026-08-16-theirs/spec.md", specDir, BOUNDARY)).toBeNull();
  });

  it("judges the filename by segment, not by suffix", () => {
    // `endsWith("/spec.md")` accepted this; `basename` does not.
    expect(kindOf(".claude/specs/run/notspec.md", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
    // `endsWith(".md")` accepts a final segment that is literally `.md`.
    expect(kindOf(".claude/plans/.md", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
  });

  it("refuses the directories themselves and the empty path", () => {
    expect(kindOf(SPEC_ARTIFACT_ROOT, SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
    expect(kindOf(PLAN_ARTIFACT_ROOT, SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
    expect(kindOf("", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
  });

  it("never classifies a path that escapes its directory, for any tail", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom("..", "a", "b", "sub"), { minLength: 1, maxLength: 6 }),
      (segments) => {
        const candidate = [SPEC_ARTIFACT_ROOT, ...segments, "spec.md"].join("/");
        const classified = kindOf(candidate, SPEC_ARTIFACT_ROOT, BOUNDARY);
        return classified === null || resolvesWithin(candidate, SPEC_ARTIFACT_ROOT, BOUNDARY);
      },
    ));
  });

  it("stores an absolute write inside the boundary as its project-relative path", () => {
    // An architecture agent that names its plan by absolute path must not bind
    // the run to this checkout's location (ADR-0107).
    expect(parsePhaseArtifact("/worktree-b/.claude/plans/2026-11-26-thing.md", SPEC_ARTIFACT_ROOT, BOUNDARY))
      .toEqual({ kind: "plan", path: ".claude/plans/2026-11-26-thing.md" });
    expect(parsePhaseArtifact("/worktree-b/.claude/specs/run/spec.md", SPEC_ARTIFACT_ROOT, BOUNDARY))
      .toEqual({ kind: "spec", path: ".claude/specs/run/spec.md" });
  });

  it("normalizes a relative spelling to its canonical path", () => {
    expect(parsePhaseArtifact("./.claude/plans/sub/../thing.md", SPEC_ARTIFACT_ROOT, BOUNDARY))
      .toEqual({ kind: "plan", path: ".claude/plans/thing.md" });
  });

  it("refuses an absolute write under another checkout", () => {
    expect(parsePhaseArtifact("/checkout-a/.claude/plans/thing.md", SPEC_ARTIFACT_ROOT, BOUNDARY)).toBeNull();
  });

  it("parses every accepted spelling to a relative path naming the same file", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom("..", ".", "a", "b", "sub"), { maxLength: 5 }),
      fc.boolean(),
      (segments, absolute) => {
        const tail = [PLAN_ARTIFACT_ROOT, ...segments, "plan.md"].join("/");
        const written = absolute ? `${BOUNDARY}/${tail}` : tail;
        const parsed = parsePhaseArtifact(written, SPEC_ARTIFACT_ROOT, BOUNDARY);
        if (parsed === null) return !resolvesWithin(written, PLAN_ARTIFACT_ROOT, BOUNDARY);
        return !isAbsolute(parsed.path) && !parsed.path.split("/").includes("..") &&
          resolve(BOUNDARY, parsed.path) === resolve(BOUNDARY, written);
      },
    ));
  });
});

describe("projectRelativePath", () => {
  it("is null for the root itself, an escape, a sibling root and the empty path", () => {
    expect(projectRelativePath(BOUNDARY, BOUNDARY)).toBeNull();
    expect(projectRelativePath("../elsewhere/x.md", BOUNDARY)).toBeNull();
    expect(projectRelativePath("/worktree-bb/x.md", BOUNDARY)).toBeNull();
    expect(projectRelativePath("", BOUNDARY)).toBeNull();
  });

  it("is idempotent: a project-relative path parses to itself", () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom("a", "b", ".claude", "plans", "x.md"), { minLength: 1, maxLength: 5 }),
      (segments) => {
        const once = projectRelativePath(segments.join("/"), BOUNDARY);
        return once !== null && projectRelativePath(once, BOUNDARY) === once;
      },
    ));
  });
});

describe("projectRootForStateFile", () => {
  it("uses explicit project authority for a noncanonical nested State File", () => {
    expect(projectRootForStateFile("/repo/custom/state.json", "/repo")).toBe("/repo");
  });

  it("rejects a State File outside the explicit project boundary", () => {
    expect(() => projectRootForStateFile("/elsewhere/state.json", "/repo")).toThrow("outside observed project root");
  });

  it("derives the root for both canonical two-level locations", () => {
    expect(projectRootForStateFile("/repo/.claude/state/active_task_graph.json")).toBe("/repo");
    expect(projectRootForStateFile("/repo/.pi/state/active_task_graph.json")).toBe("/repo");
  });

  it("derives the root for the legacy walk-up shape", () => {
    expect(projectRootForStateFile("/repo/active_task_graph.json")).toBe("/repo");
  });

  it("refuses an undocumented one-deep `state/` pointer instead of deriving the parent of the root", () => {
    // The old fallback returned /parent-of-repo for this shape — one level too
    // high against its own documented contract ("the directory containing
    // .claude/"). An accepted pointer at an undocumented location must be
    // refused, not heuristically re-rooted.
    expect(() => projectRootForStateFile("/repo/state/active_task_graph.json"))
      .toThrow("not at a documented canonical location");
    expect(() => projectRootForStateFile("/repo/nested/state/active_task_graph.json"))
      .toThrow("not at a documented canonical location");
  });
});

describe("parseSpecArtifactDirectory", () => {
  it("mints only the default root or a nested run directory", () => {
    expect(parseSpecArtifactDirectory(null)).toMatchObject({ ok: true, value: SPEC_ARTIFACT_ROOT });
    expect(parseSpecArtifactDirectory(".claude/specs/run"))
      .toMatchObject({ ok: true, value: ".claude/specs/run" });
  });

  it.each([
    ["absolute path even beneath the ambient project", `${process.cwd()}/.claude/specs/run`],
    ["absolute escape", "/tmp/foreign-specs"],
    ["relative escape", ".claude/specs/../../foreign-specs"],
    ["sibling prefix", ".claude/specs-foreign/run"],
  ])("rejects %s before it can address the filesystem", (_label, path) => {
    expect(parseSpecArtifactDirectory(path)).toMatchObject({
      ok: false,
      message: expect.stringContaining("outside .claude/specs"),
    });
  });
});

describe("resolvesWithin", () => {
  it("resolves relative authority against the supplied project root, never ambient cwd", () => {
    expect(resolvesWithin(".claude/specs/run/spec.md", ".claude/specs/run", "/worktree-b")).toBe(true);
    expect(resolvesWithin("/checkout-a/.claude/specs/run/spec.md", ".claude/specs/run", "/worktree-b")).toBe(false);
    expect(resolvesWithin("/worktree-b/.claude/specs/run/spec.md", ".claude/specs/run", "/worktree-b")).toBe(true);
  });
});

describe("phaseArtifactUpdates", () => {
  it("returns only the fields the writes justify", () => {
    expect(phaseArtifactUpdates([], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({});
    expect(phaseArtifactUpdates(["README.md", "engine/src/x.ts"], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({});
    expect(phaseArtifactUpdates([".claude/plans/p.md"], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({ plan_file: ".claude/plans/p.md" });
  });

  it("lets the last spec write win, whatever was written after it", () => {
    expect(phaseArtifactUpdates([
      ".claude/specs/run/deeper/spec.md",
      ".claude/specs/run/spec.md",
      ".claude/plans/p.md",
    ], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({ spec_file: ".claude/specs/run/spec.md", plan_file: ".claude/plans/p.md" });
  });

  it("records no plan when several were written, and one plan written twice (loom#329 B12)", () => {
    expect(phaseArtifactUpdates([".claude/plans/first.md", ".claude/plans/second.md"], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({});
    expect(phaseArtifactUpdates([".claude/plans/p.md", "/worktree-b/.claude/plans/p.md"], SPEC_ARTIFACT_ROOT, BOUNDARY))
      .toEqual({ plan_file: ".claude/plans/p.md" });
  });

  it("records an absolute write by its project-relative path", () => {
    expect(phaseArtifactUpdates(["/worktree-b/.claude/plans/p.md"], SPEC_ARTIFACT_ROOT, BOUNDARY))
      .toEqual({ plan_file: ".claude/plans/p.md" });
  });

  it("drops a traversal write entirely rather than recording it", () => {
    expect(phaseArtifactUpdates([".claude/specs/../../../tmp/evil/spec.md"], SPEC_ARTIFACT_ROOT, BOUNDARY)).toEqual({});
  });
});
