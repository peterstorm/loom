/**
 * `inspect --convergence` end to end (loom#412): two real Standalone Review
 * Runs of one file, with a real fix commit between them, read back as Fix
 * Rounds. Real Git blames each advisory's line. Reviewers are scripted through
 * the engine's own capture seam.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { readFixRoundConvergence } from "../../../../src/handlers/helpers/programs/fix-round-evidence";
import { parseRegistration } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { orchestrationHandler } from "../../../../src/handlers/helpers/orchestration";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { spawnGit, type GitSpawn } from "../../../../src/utils/git-execution-policy";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, ignoredRunsRoot, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";
import { publishedSuccessorForRemediation, successorRemediationRepository } from "../../../fixtures/standalone-successor-remediation";

const PLAN = ".claude/plans/feature.md";
const RETIRED = ".claude/plans/retired.md";
const FEATURE = "# Feature plan\n\n## Types\n\n`Order = draft | submitted`\n\nA pure core.\n";
const FIXED = "# Feature plan\n\n## Types\n\n`Order = draft | submitted | failed`\n\nA pure core.\n\n## Failure\n\nA failed payment is a state.\n";

type Requests = readonly Readonly<{ authority: AgentRequestAuthority; task: string }>[];
type Advisory = Readonly<{ file?: string; line: number; claim: string }>;

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(extra: Readonly<Record<string, string>> = {}): string {
  const root = canonicalTempDir("loom-fix-rounds-");
  roots.push(root);
  ignoredRunsRoot(root);
  return committedRepository(root, { "README.md": "# Fixture\n", [PLAN]: FEATURE, ...extra }, "feature");
}

const commitAll = (root: string, message: string) =>
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", message]);

const head = (root: string): string => gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();

/** A plan-design review of the plan, or a comment review of `files`. */
type RoundScope = Readonly<{ kind: "plan-design"; files: readonly [typeof PLAN] }> | Readonly<{ kind: "comments"; files: readonly string[] }>;
const PLAN_REVIEW: RoundScope = { kind: "plan-design", files: [PLAN] };

/** One completed review of `scope` whose first reviewer reports `advisories`. */
async function reviewRound(root: string, run: string, advisories: readonly Advisory[], scope: RoundScope = PLAN_REVIEW): Promise<void> {
  const handle = value(createRunDirectory(join(root, "runs"), run));
  const started = await inDirectory(root, () => startStandaloneFacade(handle, { kind: scope.kind, files: [...scope.files], dryRun: false }));
  if (!started.ok) throw new Error(started.message);
  const findings = advisories.map(({ file = PLAN, line, claim }) => ({ severity: "advisory", file, line, claim, reason: "Scripted for the round." }));
  for (const [index, { authority }] of (started.action as { requests: Requests }).requests.entries()) {
    const payload = { schemaVersion: 2, kind: "standalone-review", findings: index === 0 ? findings : [] };
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(JSON.stringify(payload))]));
  }
  const done = await inDirectory(root, () => resumeStandaloneFacade(handle, value(parseRegistration(value(handle.readProgramRegistration())))));
  expect(done).toMatchObject({ ok: true, action: { kind: "done" } });
}

/** Round 1 on the feature; a fix commit rewrites line 5 and adds lines 8-11; round 2 on the fix. */
async function twoRounds(): Promise<Readonly<{ root: string; feature: string; fix: string }>> {
  const root = repository();
  const feature = head(root);
  await reviewRound(root, "review-1", [{ line: 5, claim: "Order has no failed state" }, { line: 7, claim: "Name the core" }]);
  write(root, PLAN, FIXED);
  commitAll(root, "fix round 1");
  await reviewRound(root, "review-2", [
    { line: 5, claim: "failed needs a reason" },
    { line: 11, claim: "Say which payment states fail" },
    { line: 3, claim: "Types could be a table" },
    { line: 40, claim: "A line past the end" },
  ]);
  return { root, feature, fix: head(root) };
}

const convergence = (root: string, rounds: readonly [string, ...string[]], port: GitSpawn = spawnGit) =>
  inDirectory(root, () => readFixRoundConvergence(join(root, "runs"), rounds, { git: port, root }));

/** Git as it is, except that `subcommand` fails with Git's own usage error. */
const failing = (subcommand: string): GitSpawn => (args, options) =>
  spawnGit(args[0] === subcommand ? [subcommand, "--no-such-option"] : args, options);

describe.sequential("Fix Round convergence over real reviews and real Git", { timeout: 60_000 }, () => {
  it("attributes round 2's advisories to the fix commit or the feature, and stops at the noise floor", async () => {
    const { root, feature, fix } = await twoRounds();
    const report = value(await convergence(root, ["review-1", "review-2"]));
    expect(report.rounds).toEqual([
      { kind: "first", round: 1, runId: "review-1", headRevision: feature, survivingCriticals: 0, advisories: 2 },
      { kind: "later", round: 2, runId: "review-2", headRevision: fix, survivingCriticals: 0, advisories: 4, trend: "rising",
        attribution: { selfInflicted: 2, earlier: 1, untraceable: 1 }, selfInflictedShare: { selfInflicted: 2, traceable: 3, percent: 67 } },
    ]);
    expect(report.recommendation).toEqual({ kind: "stop-noise-floor", reasons: ["advisories-not-falling", "mostly-self-inflicted"] });
    expect(report.advisoryDefault).toBe("deferred");
  });

  it("reports one round alone as a first round to triage on merit", async () => {
    const { root } = await twoRounds();
    const report = value(await convergence(root, ["review-2"]));
    expect(report.rounds).toEqual([expect.objectContaining({ kind: "first", runId: "review-2", advisories: 4 })]);
    expect(report.recommendation).toEqual({ kind: "continue", reason: "first-round" });
    expect(report.advisoryDefault).toBe("triage-on-merit");
  });

  it("refuses rounds named out of order, and a round named twice", async () => {
    const { root, feature, fix } = await twoRounds();
    expect(await convergence(root, ["review-2", "review-1"])).toEqual({ ok: false, message:
      `Fix Round review-1 reviewed ${feature}, which does not descend from ${fix}, the head Fix Round review-2 reviewed: name the rounds of one branch, oldest first` });
    expect(await convergence(root, ["review-1", "review-1"])).toEqual({ ok: false, message: "Fix Round review-1 is named twice; name each round once, oldest first" });
  });

  it("refuses a round that is not a completed review", async () => {
    const { root } = await twoRounds();
    const refused = await convergence(root, ["review-1", "missing"]);
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("Fix Round missing:") });
  });

  it("traces nothing on a file the review read uncommitted or one absent at its head, and says the share went unmeasured", async () => {
    const root = repository({ [RETIRED]: "# Retired plan\n\nNo longer used.\n" });
    await reviewRound(root, "review-1", [{ line: 5, claim: "One" }, { line: 6, claim: "Two" }, { line: 7, claim: "Three" }], { kind: "comments", files: [PLAN, RETIRED] });
    git(root, ["rm", "-q", RETIRED]);
    commitAll(root, "retire a plan");
    write(root, PLAN, FIXED);
    git(root, ["add", PLAN]);
    await reviewRound(root, "review-2", [{ line: 5, claim: "Staged, never committed" }, { file: RETIRED, line: 1, claim: "Gone at the head" }], { kind: "comments", files: [PLAN, RETIRED] });
    const report = value(await convergence(root, ["review-1", "review-2"]));
    expect(report.rounds[1]).toMatchObject({ advisories: 2, trend: "falling",
      attribution: { selfInflicted: 0, earlier: 0, untraceable: 2 }, selfInflictedShare: null });
    expect(report.recommendation).toEqual({ kind: "continue", reason: "falling-untraced" });
    expect(report.advisoryDefault).toBe("deferred");
  });

  it("counts a line merged in from a side branch as earlier, and a line written on the merge itself as self-inflicted", async () => {
    const root = repository();
    await reviewRound(root, "review-1", [{ line: 5, claim: "One" }, { line: 7, claim: "Two" }, { line: 1, claim: "Three" }]);
    git(root, ["checkout", "-q", "-b", "side"]);
    write(root, PLAN, FEATURE.replace("A pure core.", "A pure core, from the side."));
    commitAll(root, "side change");
    git(root, ["checkout", "-q", "-"]);
    git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "-q", "--no-ff", "--no-commit", "side"]);
    write(root, PLAN, `${FEATURE.replace("A pure core.", "A pure core, from the side.")}Written on the merge.\n`);
    git(root, ["add", PLAN]);
    commitAll(root, "merge side");
    await reviewRound(root, "review-2", [{ line: 7, claim: "From the side branch" }, { line: 8, claim: "From the merge" }]);
    const report = value(await convergence(root, ["review-1", "review-2"]));
    // The side commit is reachable from the merge but not on its first-parent path.
    expect(report.rounds[1]).toMatchObject({ advisories: 2, attribution: { selfInflicted: 1, earlier: 1, untraceable: 0 } });
  });

  it.each([
    ["a submodule", (sha: string) => `160000 commit ${sha}\t${PLAN}\0`, "holds a commit, not a file, at .claude/plans/feature.md"],
    ["a directory", (sha: string) => `040000 tree ${sha}\t${PLAN}\0`, "holds a tree, not a file, at .claude/plans/feature.md"],
    ["an entry of no known shape", () => "not an ls-tree entry\0", "printed an unexpected entry: not an ls-tree entry"],
  ])("refuses the report when the head holds %s where the review read a file", async (_shape, entry, named) => {
    // A review refuses a scope path its head holds as no file, so real Git cannot reach this; the port is replaced with a plain fake.
    const { root, fix } = await twoRounds();
    const listing: GitSpawn = (args, options) => args[0] === "ls-tree"
      ? { kind: "exited", status: 0, stdout: Buffer.from(entry(fix)), stderr: Buffer.alloc(0) }
      : spawnGit(args, options);
    expect(await convergence(root, ["review-1", "review-2"], listing)).toMatchObject({ ok: false, message: expect.stringContaining(named) });
  });

  it.each([
    ["merge-base", "git merge-base --is-ancestor"],
    ["rev-list", "git rev-list --first-parent"],
    ["ls-tree", "git ls-tree"],
    ["cat-file", "git cat-file blob"],
    ["blame", "git blame"],
  ])("refuses the report when git %s fails, naming the command", async (subcommand, named) => {
    const { root } = await twoRounds();
    const refused = await convergence(root, ["review-1", "review-2"], failing(subcommand));
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining(named) });
  });

  it("the CLI prints the report for rounds named by id or by full path, and returns a refusal as an error", async () => {
    const { root } = await twoRounds();
    const handler = orchestrationHandler(() => { throw new Error("inspection emits nothing"); });
    const printed: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { printed.push(String(chunk)); return true; });
    const runs = join(root, "runs");
    const allowed = await inDirectory(root, () => handler("", ["inspect", "--convergence", "--runs-root", runs, "--round", join(runs, "review-1"), "--round", "review-2"]));
    expect(allowed).toEqual({ kind: "allow" });
    const report: unknown = JSON.parse(printed.join(""));
    expect(report).toMatchObject({ kind: "fix-round-convergence", rounds: [{ runId: "review-1" }, { runId: "review-2" }],
      recommendation: { kind: "stop-noise-floor" }, advisoryDefault: "deferred" });
    printed.length = 0;
    const refused = await inDirectory(root, () => handler("", ["inspect", "--convergence", "--runs-root", runs, "--round", "review-1", "--round", "missing"]));
    expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining("Fix Round missing:") });
    expect(printed).toEqual([]);
  });

  it("the CLI takes --runs-root and ordered --round flags and combines with no other inspection", async () => {
    const handler = orchestrationHandler(() => { throw new Error("inspection emits nothing"); });
    expect(await handler("", ["inspect", "--convergence", "--runs-root", "runs"])).toEqual({ kind: "error",
      message: "convergence inspection requires --runs-root and at least one --round, oldest first" });
    for (const other of [["--run", "review-1"], ["--lineage"], ["--replay"], ["--json"]]) {
      expect(await handler("", ["inspect", "--convergence", "--runs-root", "runs", "--round", "review-1", ...other])).toEqual({ kind: "error",
        message: "convergence inspection takes --round, not --run, and combines with no other inspection" });
    }
  });
});

describe.sequential("Fix Round convergence across a successor review", { timeout: 60_000 }, () => {
  it("counts only the advisories a round's own roster emitted, and the criticals it inherits", async () => {
    const root = successorRemediationRepository();
    roots.push(root);
    await inDirectory(root, async () => {
      vi.resetModules();
      const f = await publishedSuccessorForRemediation(root, "active");
      const { readFixRoundConvergence: read } = await import("../../../../src/handlers/helpers/programs/fix-round-evidence");
      const { spawnGit: liveGit } = await import("../../../../src/utils/git-execution-policy");
      const report = value(await read(f.runsRoot, [f.source.runId, f.successor.runId], { git: liveGit, root }));
      // The source emitted one advisory and two surviving criticals; the
      // successor emitted nothing, still carries one critical and inherits the
      // advisory, which stays the source round's.
      expect(report.rounds).toEqual([
        expect.objectContaining({ kind: "first", runId: f.source.runId, survivingCriticals: 2, advisories: 1 }),
        expect.objectContaining({ kind: "later", runId: f.successor.runId, survivingCriticals: 1, advisories: 0, trend: "falling",
          attribution: { selfInflicted: 0, earlier: 0, untraceable: 0 }, selfInflictedShare: null }),
      ]);
      expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
      expect(report.advisoryDefault).toBe("triage-on-merit");
    });
  });
});
