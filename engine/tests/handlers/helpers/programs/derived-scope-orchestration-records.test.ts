/**
 * ADR-0135 end to end: a derived standalone review scope leaves out
 * Orchestration Records, measured against real Git, through the real CLI, and
 * without disturbing a Run that recorded a record in its scope before the rule.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReviewerContextPacket, encodeByteSection } from "../../../../src/core/context-packets";
import { parseOrchestrationRunId, parseRequestId } from "../../../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V2 } from "../../../../src/core/reviewer-contract";
import { prepareFreshStandaloneReview } from "../../../../src/core/standalone-review-preparation";
import { deriveChangedPaths } from "../../../../src/handlers/helpers/programs/changed-paths";
import { parsedAuthority } from "../../../../src/handlers/helpers/programs/registration";
import { standaloneRequestId } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { withEnvOverlaySync } from "../../../fixtures/env-overlay";
import { git, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { standaloneFixtureRegistration } from "../../../fixtures/standalone-reviewer-protocol";

const CLI = resolve(__dirname, "../../../../src/cli.ts");
const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] as const;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(): string {
  const root = canonicalTempDir("loom-derived-scope-");
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  return root;
}

function commit(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, [...IDENTITY, "commit", "-q", "-m", message]);
}

/** `deriveChangedPaths` resolves its repository from the process cwd, as the CLI does; the project dir is unset so Git answers. */
function derivedIn(root: string) {
  const previous = process.cwd();
  process.chdir(root);
  try {
    return withEnvOverlaySync({ CLAUDE_PROJECT_DIR: undefined }, () => deriveChangedPaths());
  } finally {
    process.chdir(previous);
  }
}

describe("deriveChangedPaths leaves Orchestration Records out of the derived scope (ADR-0135)", () => {
  it("drops committed, staged and untracked records from the recorded lists and reports them, keeping them for explicit scopes", () => {
    const root = repository();
    write(root, "src/kept.ts", "export const kept = 1;\n");
    write(root, ".claude/plans/old.md", "# Old plan\n");
    commit(root, "base");
    git(root, ["checkout", "-q", "-b", "feature"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    write(root, ".claude/specs/feature/spec.md", "# Spec\n");
    write(root, ".claude/plans/old.md", "# Old plan, revised\n");
    commit(root, "feature work");
    write(root, ".claude/retros/wave-1.md", "# Retro\n");
    git(root, ["add", ".claude/retros/wave-1.md"]);
    write(root, ".claude/plans/new.md", "# New plan\n");
    write(root, "src/new.ts", "export const fresh = 1;\n");
    write(root, ".claude/linter/rules/inv-1.json", "{}\n");
    mkdirSync(join(root, ".claude/reviews/review-and-fix-runs/run.1"), { recursive: true });
    write(root, ".claude/reviews/review-and-fix-runs/run.1/result.json", "{}\n");

    const changed = derivedIn(root);

    expect(changed.authority.committed).toEqual(["src/kept.ts"]);
    expect(changed.authority.staged).toEqual([]);
    expect(changed.authority.unstaged).toEqual([".claude/linter/rules/inv-1.json", "src/new.ts"]);
    expect(changed.orchestrationRecords).toEqual([
      ".claude/plans/new.md",
      ".claude/plans/old.md",
      ".claude/retros/wave-1.md",
      ".claude/specs/feature/spec.md",
    ]);
    // Explicit scopes still measure and classify a record like any other path.
    expect(changed.untracked).toContain(".claude/plans/new.md");
    expect(changed.created.has(".claude/specs/feature/spec.md")).toBe(true);
    // Engine evidence stays out of every list, as before.
    const everywhere = [...changed.authority.unstaged, ...changed.authority.staged, ...changed.authority.committed,
      ...changed.untracked, ...changed.created, ...changed.orchestrationRecords];
    expect(everywhere.some((path) => path.startsWith(".claude/reviews/"))).toBe(false);
  });

  it("lists a record once however many change sets hold it, including a tracked record edited but not staged", () => {
    const root = repository();
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, ".claude/plans/old.md", "# Old plan\n");
    write(root, ".claude/specs/s/spec.md", "# Spec\n");
    commit(root, "base");
    git(root, ["checkout", "-q", "-b", "feature"]);
    write(root, ".claude/plans/old.md", "# Old plan, committed edit\n");
    commit(root, "feature work");
    write(root, ".claude/plans/old.md", "# Old plan, staged edit\n");
    git(root, ["add", ".claude/plans/old.md"]);
    write(root, ".claude/plans/old.md", "# Old plan, unstaged edit\n");
    // A tracked record edited in the worktree only: the tracked-unstaged leg.
    write(root, ".claude/specs/s/spec.md", "# Spec, unstaged edit\n");

    const changed = derivedIn(root);

    expect(changed.orchestrationRecords).toEqual([".claude/plans/old.md", ".claude/specs/s/spec.md"]);
    expect(changed.authority).toMatchObject({ unstaged: [], staged: [], committed: [] });
  });
});

describe("start standalone-review over a derived scope", () => {
  const start = (root: string, files: readonly string[] | null) => spawnSync("bun", [
    CLI, "helper", "orchestration", "start", "standalone-review", "--runs-root", ".claude/reviews/runs", "--run", "run.records",
  ], {
    cwd: root,
    encoding: "utf-8",
    input: JSON.stringify({ kind: "comments", files, dryRun: false }),
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "CLAUDE_PROJECT_DIR")),
  });

  it("refuses a derived scope by naming the records and the flag that reviews them", () => {
    const root = repository();
    write(root, "README.md", "# Project\n");
    commit(root, "base");
    write(root, ".claude/plans/p.md", "# Plan\n");
    mkdirSync(join(root, ".claude/reviews/runs"), { recursive: true });

    const result = start(root, null);

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      "every changed path is an Orchestration Record, which a derived review scope leaves out (ADR-0135): .claude/plans/p.md. " +
      "Name the records with --files to review them");
  });

  it("reviews only the code of a change that holds code and records, and says which records it left out", () => {
    const root = repository();
    write(root, "README.md", "# Project\n");
    commit(root, "base");
    write(root, "src/x.ts", "export const x = 1;\n");
    write(root, ".claude/plans/p.md", "# Plan\n");
    mkdirSync(join(root, ".claude/reviews/runs"), { recursive: true });

    const result = start(root, null);

    expect(result.status, result.stderr).toBe(0);
    const registered: unknown = JSON.parse(readFileSync(join(root, ".claude/reviews/runs/run.records/program.json"), "utf-8"));
    expect(registered).toMatchObject({ authority: { scope: ["src/x.ts"] } });
    const notice = result.stderr.split("\n").find((line) => line.includes("standalone-review-records-left-out"));
    expect(notice === undefined ? null : JSON.parse(notice)).toEqual({
      kind: "standalone-review-records-left-out", runId: "run.records", records: [".claude/plans/p.md"], review: "name them with --files",
    });
  });

  it("starts an explicit scope that names a record, with no left-out notice", () => {
    const root = repository();
    write(root, "README.md", "# Project\n");
    commit(root, "base");
    write(root, ".claude/plans/p.md", "# Plan\n");
    mkdirSync(join(root, ".claude/reviews/runs"), { recursive: true });

    const result = start(root, [".claude/plans/p.md"]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("\"kind\": \"spawn-batch\"");
    expect(result.stderr).not.toContain("standalone-review-records-left-out");
  });
});

describe("a Run recorded before ADR-0135 keeps its derived scope", () => {
  it("re-derives a record that its recorded changed-path lists hold", () => {
    const runId = value(parseOrchestrationRunId("run.recorded-before-0135"));
    const scope = [".claude/plans/p.md", "src/a.ts"];
    const packets = ([1, 2] as const).map((attempt) => value(buildReviewerContextPacket({
      requestId: value(parseRequestId(standaloneRequestId(runId, "type-design-analyzer", attempt))),
      role: "type-design-analyzer", requiredSkill: "none",
      fixedContext: [value(encodeByteSection("standalone-review-authority", JSON.stringify({ runId, scope, attempt })))],
      variableContext: [],
    }, REVIEWER_PROTOCOL_V2)));
    const prepared = value(prepareFreshStandaloneReview({
      runId,
      changedPaths: { unstaged: scope, staged: [], committed: [], base_revision: null, head_revision: "a".repeat(40) },
      // A one-reviewer roster: the claim under test is the scope, not reviewer selection.
      reviewMetadata: { requested_kinds: ["types"], docs_only: false, source_or_test_changed: false, types_changed: false,
        comments_changed: false, additions: 2, file_count: 2, new_structure: false, languages: ["md", "ts"] },
      scopeSafety: scope.map((path) => ({ path, status: "safe" })),
      reviewerContexts: [{ attempts: [packets[0]!.digest, packets[1]!.digest] }],
    }));

    const { registered: reparsed } = value(parsedAuthority(standaloneFixtureRegistration(prepared.authority)));

    expect(reparsed.scopeSource).toBe("changed-path-union");
    expect(reparsed.scope).toEqual(scope);
  });
});
