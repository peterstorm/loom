/**
 * `inspect --convergence` end to end (loom#412): two real Standalone Review
 * Runs of one file, with a real fix commit between them, read back as Fix
 * Rounds. Real Git blames each advisory's line. Reviewers are scripted through
 * the engine's own capture seam.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { readFixRoundConvergence } from "../../../../src/handlers/helpers/programs/fix-round-evidence";
import { parseRegistration } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { orchestrationHandler } from "../../../../src/handlers/helpers/orchestration";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { spawnGit } from "../../../../src/utils/git-execution-policy";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, ignoredRunsRoot, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";

const PLAN = ".claude/plans/feature.md";
const FEATURE = "# Feature plan\n\n## Types\n\n`Order = draft | submitted`\n\nA pure core.\n";
const FIXED = "# Feature plan\n\n## Types\n\n`Order = draft | submitted | failed`\n\nA pure core.\n\n## Failure\n\nA failed payment is a state.\n";

type Requests = readonly Readonly<{ authority: AgentRequestAuthority; task: string }>[];
type Advisory = Readonly<{ line: number; claim: string }>;

const roots: string[] = [];
afterEach(() => {
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(): string {
  const root = canonicalTempDir("loom-fix-rounds-");
  roots.push(root);
  ignoredRunsRoot(root);
  return committedRepository(root, { "README.md": "# Fixture\n", [PLAN]: FEATURE }, "feature");
}

const head = (root: string): string => gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();

/** One completed review of the plan whose first reviewer reports `advisories`. */
async function reviewRound(root: string, run: string, advisories: readonly Advisory[]): Promise<void> {
  const handle = value(createRunDirectory(join(root, "runs"), run));
  const started = await inDirectory(root, () => startStandaloneFacade(handle, { kind: "plan-design", files: [PLAN], dryRun: false }));
  if (!started.ok) throw new Error(started.message);
  const findings = advisories.map(({ line, claim }) => ({ severity: "advisory", file: PLAN, line, claim, reason: "Scripted for the round." }));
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
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "fix round 1"]);
  await reviewRound(root, "review-2", [
    { line: 5, claim: "failed needs a reason" },
    { line: 11, claim: "Say which payment states fail" },
    { line: 3, claim: "Types could be a table" },
    { line: 40, claim: "A line past the end" },
  ]);
  return { root, feature, fix: head(root) };
}

const convergence = (root: string, rounds: readonly [string, ...string[]]) =>
  inDirectory(root, () => readFixRoundConvergence(join(root, "runs"), rounds, { git: spawnGit, root }));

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
