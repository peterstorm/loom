/**
 * Fix Round convergence end to end (loom#412): real Standalone Review Runs,
 * with real commits between them, read back as Fix Rounds by
 * `inspect --convergence` and by the standalone disposition that records them.
 * Real Git blames each advisory's line. The rounds cover one file and two,
 * a fix landed through a merge, a successor review, and chains of two and
 * three published dispositions. Reviewers are scripted through the engine's
 * own capture seam.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { readFixRoundConvergence, readRecordedFixRoundConvergence } from "../../../../src/handlers/helpers/programs/fix-round-evidence";
import { parseStandaloneDispositionStartBytes, parseStandaloneDispositionStartInput, registerStandaloneDisposition } from "../../../../src/core/standalone-disposition-machine";
import { standaloneOriginReference } from "../../../../src/core/standalone-finding-origin";
import type { StandaloneDispositionRecord, StandalonePublicationReference } from "../../../../src/core/standalone-lineage-contract";
import type { StandaloneDispositionPublicationReference } from "../../../../src/core/standalone-review-model";
import { prepareStandaloneDispositionFacadeStart, readStandaloneDispositionSource,
  startStandaloneDispositionFacade } from "../../../../src/handlers/helpers/programs/standalone-disposition";
import { parseRegistration } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { orchestrationHandler, type Emission } from "../../../../src/handlers/helpers/orchestration";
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

/** Git as it is, except that the command starting with `command` fails with Git's own usage error. */
const failing = (command: string): GitSpawn => (args, options) =>
  spawnGit(args.join(" ").startsWith(command) ? [args[0] ?? command, "--no-such-option"] : args, options);

describe.sequential("Fix Round convergence over real reviews and real Git", { timeout: 60_000 }, () => {
  it("attributes round 2's advisories to the fix commit or the feature, and stops at the noise floor", async () => {
    const { root, feature, fix } = await twoRounds();
    const report = value(await convergence(root, ["review-1", "review-2"]));
    expect(report.rounds).toEqual([
      { kind: "first", round: 1, runId: "review-1", headRevision: feature, survivingCriticals: 0, advisories: 2 },
      { kind: "later", round: 2, runId: "review-2", headRevision: fix, survivingCriticals: 0, advisories: 4, trend: "rising",
        criticalAttribution: { selfInflicted: 0, earlier: 0, untraceable: 0, inherited: 0 },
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

  it("refuses rounds whose heads the Git root does not hold, and names the root", async () => {
    const { root, feature } = await twoRounds();
    // Other bytes, so its commits are not the reviewed ones even when both repositories commit in the same second.
    const elsewhere = repository({ "ELSEWHERE.md": "Another repository\n" });
    const refused = await inDirectory(root, () => readFixRoundConvergence(join(root, "runs"), ["review-1", "review-2"], { git: spawnGit, root: elsewhere }));
    expect(refused).toEqual({ ok: false, message:
      `Fix Round review-1 reviewed ${feature}, which the repository at ${elsewhere} does not hold: run from the repository the rounds reviewed` });
  });

  it("refuses a round a disposition chain recorded once its Run no longer holds that result", async () => {
    const { root } = await twoRounds();
    const recorded = { ...sourceOf(root, "review-1"), resultDigest: "0".repeat(64) };
    const refused = await inDirectory(root, () => readRecordedFixRoundConvergence([recorded, sourceOf(root, "review-2")], { git: spawnGit, root }));
    expect(refused).toEqual({ ok: false, message: `Fix Round ${recorded.locator}: its published result is not the one the disposition chain recorded` });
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
    ["cat-file -e", "git cat-file -e"],
    ["cat-file blob", "git cat-file blob"],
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
    const allowed = await handler("", ["inspect", "--convergence", "--runs-root", runs, "--round", join(runs, "review-1"), "--round", "review-2", "--repo", root]);
    expect(allowed).toEqual({ kind: "allow" });
    const report: unknown = JSON.parse(printed.join(""));
    expect(report).toMatchObject({ kind: "fix-round-convergence", rounds: [{ runId: "review-1" }, { runId: "review-2" }],
      recommendation: { kind: "stop-noise-floor" }, advisoryDefault: "deferred" });
    printed.length = 0;
    const refused = await handler("", ["inspect", "--convergence", "--runs-root", runs, "--round", "review-1", "--round", "missing", "--repo", root]);
    expect(refused).toMatchObject({ kind: "error", message: expect.stringContaining("Fix Round missing:") });
    expect(printed).toEqual([]);
  });

  it("the CLI reads the rounds in the repository --repo names, and refuses --repo without one", async () => {
    const { root, feature } = await twoRounds();
    const elsewhere = repository({ "ELSEWHERE.md": "Another repository\n" });
    const handler = orchestrationHandler(() => { throw new Error("inspection emits nothing"); });
    const inspect = (...repo: readonly string[]) =>
      handler("", ["inspect", "--convergence", "--runs-root", join(root, "runs"), "--round", "review-1", "--round", "review-2", ...repo]);
    expect(await inspect("--repo", elsewhere)).toEqual({ kind: "error", message:
      `Fix Round review-1 reviewed ${feature}, which the repository at ${elsewhere} does not hold: run from the repository the rounds reviewed` });
    expect(await inspect("--repo")).toEqual({ kind: "error", message: "--repo requires the repository the Fix Rounds reviewed" });
  });

  it("the CLI reads the rounds in the working directory when --repo is absent", async () => {
    const { root } = await twoRounds();
    const handler = orchestrationHandler(() => { throw new Error("inspection emits nothing"); });
    const printed: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { printed.push(String(chunk)); return true; });
    const allowed = await inDirectory(root, () =>
      handler("", ["inspect", "--convergence", "--runs-root", join(root, "runs"), "--round", "review-1", "--round", "review-2"]));
    expect(allowed).toEqual({ kind: "allow" });
    const report: unknown = JSON.parse(printed.join(""));
    expect(report).toEqual(JSON.parse(JSON.stringify(value(await convergence(root, ["review-1", "review-2"])))));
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
          criticalAttribution: { selfInflicted: 0, earlier: 0, untraceable: 0, inherited: 1 },
          attribution: { selfInflicted: 0, earlier: 0, untraceable: 0 }, selfInflictedShare: null }),
      ]);
      expect(report.recommendation).toEqual({ kind: "continue", reason: "surviving-criticals" });
      expect(report.advisoryDefault).toBe("deferred");
    });
  });
});

type Decision = "accepted" | "deferred" | "dismissed";
type Round = Readonly<{ kind: "first" }> | Readonly<{ kind: "later"; previous: StandaloneDispositionPublicationReference }>;
type Published = Readonly<{ publication: StandaloneDispositionPublicationReference; record: StandaloneDispositionRecord }>;

/** The published result of the review at `run`, as a disposition names its source. */
function sourceOf(root: string, run: string): StandalonePublicationReference {
  const locator = join(root, "runs", run);
  return { locator, runId: run, resultDigest: createHash("sha256").update(readFileSync(join(locator, "result.json"))).digest("hex") };
}

type Decide = (index: number) => Readonly<{ decision: Decision; instruction: string | null }>;

/** The start input a parent declares to disposition every advisory of the review at `run`, as the CLI reads it on stdin. */
async function declaration(root: string, run: string, round: Round, decide: Decide): Promise<string> {
  const source = sourceOf(root, run);
  const lineage = value(await inDirectory(root, () => readStandaloneDispositionSource(source)));
  const record = { schemaVersion: 2, source, provenance: "DECLARED", revision: { kind: "initial" }, round,
    entries: lineage.inventory.map((row, index) => ({ origin: standaloneOriginReference(row.origin), reason: "Round policy", ...decide(index) })) };
  return JSON.stringify({ source, previous: null, record });
}

/** Publish a disposition of every advisory of the review at `run` through the engine's own start, with real Git. */
async function publishDisposition(root: string, run: string, policy: string, round: Round,
  decide: Decide): Promise<Readonly<{ ok: true; value: Published }> | Readonly<{ ok: false; message: string }>> {
  const stdin = await declaration(root, run, round, decide);
  return inDirectory(root, async () => {
    const declared = value(parseStandaloneDispositionStartBytes(Buffer.from(stdin)));
    const prepared = await prepareStandaloneDispositionFacadeStart(declared, join(root, "runs"), policy, { git: spawnGit, root });
    if (!prepared.ok) return prepared;
    const published = await startStandaloneDispositionFacade(value(createRunDirectory(join(root, "runs"), policy)), prepared.value);
    if (!published.ok || published.action.kind !== "done") throw new Error(`disposition was not published: ${JSON.stringify(published)}`);
    return { ok: true, value: (published.action as unknown as { outcome: Published }).outcome };
  });
}

const deferAll = () => ({ decision: "deferred" as const, instruction: null });

/** A v1 disposition of every advisory of the review at `run`, deferred, registered as a Run from before v2 would be. */
async function publishV1(root: string, run: string, policy: string): Promise<Published> {
  const source = sourceOf(root, run);
  return inDirectory(root, async () => {
    const lineage = value(await readStandaloneDispositionSource(source));
    const input = value(parseStandaloneDispositionStartInput({ source, previous: null, record: { schemaVersion: 1, source, provenance: "DECLARED",
      revision: { kind: "initial" }, entries: lineage.inventory.map(row => ({ origin: standaloneOriginReference(row.origin), decision: "deferred", reason: "Before v2" })) } }));
    const published = await startStandaloneDispositionFacade(value(createRunDirectory(join(root, "runs"), policy)),
      value(registerStandaloneDisposition(policy, input)));
    if (!published.ok || published.action.kind !== "done") throw new Error(JSON.stringify(published));
    return (published.action as unknown as { outcome: Published }).outcome;
  });
}

describe.sequential("a disposition records its Fix Round (ADR-0160)", { timeout: 60_000 }, () => {
  it("records a first round alone, then chains a later round to it with the report inspect prints", async () => {
    const { root } = await twoRounds();
    const first = value(await publishDisposition(root, "review-1", "policy-1", { kind: "first" },
      index => ({ decision: index === 0 ? "accepted" : "deferred", instruction: null })));
    expect(first.record).toMatchObject({ schemaVersion: 2, round: { kind: "first" }, convergence: { rounds: [sourceOf(root, "review-1")],
      report: { advisoryDefault: "triage-on-merit", recommendation: { kind: "continue", reason: "first-round" } } } });
    const later = value(await publishDisposition(root, "review-2", "policy-2", { kind: "later", previous: first.publication }, deferAll));
    expect(later.record).toMatchObject({ round: { kind: "later", previous: first.publication },
      convergence: { rounds: [sourceOf(root, "review-1"), sourceOf(root, "review-2")],
        report: value(await convergence(root, ["review-1", "review-2"])) } });
  });

  it("refuses an uninstructed acceptance in a later round that defers by default, and publishes one that quotes the operator", async () => {
    const { root } = await twoRounds();
    const first = value(await publishDisposition(root, "review-1", "policy-1", { kind: "first" }, deferAll));
    const round: Round = { kind: "later", previous: first.publication };
    const refused = await publishDisposition(root, "review-2", "uninstructed", round,
      index => ({ decision: index === 1 ? "accepted" : "deferred", instruction: null }));
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("1 accepted advisory has no operator instruction") });
    expect(existsSync(join(root, "runs", "uninstructed"))).toBe(false);
    const instructed = value(await publishDisposition(root, "review-2", "instructed", round,
      index => index === 1 ? { decision: "accepted", instruction: "yes, fix the payment states one" } : deferAll()));
    expect(instructed.record.entries[1]).toMatchObject({ decision: "accepted", instruction: "yes, fix the payment states one" });
  });

  it("keeps the corrected revision's round and convergence in a correction", async () => {
    const { root } = await twoRounds();
    const first = value(await publishDisposition(root, "review-1", "policy-1", { kind: "first" }, deferAll));
    const later = value(await publishDisposition(root, "review-2", "policy-2", { kind: "later", previous: first.publication }, deferAll));
    const published = later.record;
    if (published.schemaVersion !== 2) throw new Error("a v2 publication was expected");
    const source = sourceOf(root, "review-2");
    const corrected = await inDirectory(root, async () => {
      const { convergence: _convergence, ...declaredRecord } = published;
      const correction = { source, previous: later.publication, record: { ...declaredRecord,
        revision: { kind: "correction", previousDigest: later.publication.dispositionDigest },
        entries: declaredRecord.entries.map(entry => ({ ...entry, decision: "dismissed", reason: "Reconsidered" })) } };
      const declared = value(parseStandaloneDispositionStartBytes(Buffer.from(JSON.stringify(correction))));
      // Git is not asked: the convergence is the corrected revision's.
      const noGit = { git: () => { throw new Error("a correction asked Git"); }, root };
      return value(await prepareStandaloneDispositionFacadeStart(declared, join(root, "runs"), "policy-3", noGit));
    });
    expect(corrected.input.record).toMatchObject({ round: published.round, convergence: published.convergence });
  });

  it("chains a later round to a v1 disposition through that disposition's own source", async () => {
    const { root } = await twoRounds();
    const source = sourceOf(root, "review-1");
    const v1 = await publishV1(root, "review-1", "policy-v1");
    const later = value(await publishDisposition(root, "review-2", "policy-2", { kind: "later", previous: v1.publication }, deferAll));
    expect(later.record).toMatchObject({ convergence: { rounds: [source, sourceOf(root, "review-2")] } });
  });

  it("corrects a v1 revision with a v2 one that records its own first round", async () => {
    const { root } = await twoRounds();
    const v1 = await publishV1(root, "review-1", "policy-v1");
    if (v1.record.schemaVersion !== 1) throw new Error("a v1 publication was expected");
    const source = sourceOf(root, "review-1");
    const correction = { source, previous: v1.publication, record: { schemaVersion: 2, source, provenance: "DECLARED",
      revision: { kind: "correction", previousDigest: v1.publication.dispositionDigest }, round: { kind: "first" },
      entries: v1.record.entries.map(entry => ({ ...entry, decision: "dismissed", reason: "Reconsidered", instruction: null })) } };
    const published = await inDirectory(root, async () => {
      const declared = value(parseStandaloneDispositionStartBytes(Buffer.from(JSON.stringify(correction))));
      const prepared = value(await prepareStandaloneDispositionFacadeStart(declared, join(root, "runs"), "policy-v2", { git: spawnGit, root }));
      return startStandaloneDispositionFacade(value(createRunDirectory(join(root, "runs"), "policy-v2")), prepared);
    });
    expect(published).toMatchObject({ ok: true, action: { kind: "done", outcome: { record: { schemaVersion: 2,
      revision: { kind: "correction", previousDigest: v1.publication.dispositionDigest },
      convergence: { rounds: [source], report: value(await convergence(root, ["review-1"])) } } } } });
  });

  it("extends a recorded two-round chain to a third round", async () => {
    const { root } = await twoRounds();
    write(root, PLAN, `${FIXED}\nRetries are bounded.\n`);
    commitAll(root, "fix round 2");
    await reviewRound(root, "review-3", [{ line: 13, claim: "Bound retries by count" }]);
    const first = value(await publishDisposition(root, "review-1", "policy-1", { kind: "first" }, deferAll));
    const second = value(await publishDisposition(root, "review-2", "policy-2", { kind: "later", previous: first.publication }, deferAll));
    const third = value(await publishDisposition(root, "review-3", "policy-3", { kind: "later", previous: second.publication }, deferAll));
    expect(third.record).toMatchObject({ convergence: { rounds: [sourceOf(root, "review-1"), sourceOf(root, "review-2"), sourceOf(root, "review-3")],
      report: value(await convergence(root, ["review-1", "review-2", "review-3"])) } });
  });

  it("the CLI start reads a later round's chain in the repository --repo names, refusing before it creates the Run", async () => {
    const { root, feature } = await twoRounds();
    const first = value(await publishDisposition(root, "review-1", "policy-1", { kind: "first" }, deferAll));
    const stdin = await declaration(root, "review-2", { kind: "later", previous: first.publication }, deferAll);
    const elsewhere = repository({ "ELSEWHERE.md": "Another repository\n" });
    // `start` resolves its emission up front; a start refused while it prepares never reads it.
    const unread = new Proxy({}, { get: (_, key) => { throw new Error(`a refused start read its emission's ${String(key)}`); } }) as Emission;
    const handler = orchestrationHandler(() => unread);
    const start = (...repo: readonly string[]) =>
      handler(stdin, ["start", "standalone-disposition", "--runs-root", join(root, "runs"), "--run", "policy-2", ...repo]);
    expect(await start("--repo", elsewhere)).toEqual({ kind: "error", message:
      `Fix Round review-1 reviewed ${feature}, which the repository at ${elsewhere} does not hold: run from the repository the rounds reviewed` });
    expect(await start("--repo")).toEqual({ kind: "error", message: "--repo requires the repository the Fix Rounds reviewed" });
    expect(existsSync(join(root, "runs", "policy-2"))).toBe(false);
  });

  it("refuses a later round whose previous disposition cannot be read, before creating its Run", async () => {
    const { root } = await twoRounds();
    const missing = { locator: join(root, "runs", "never-published"), runId: "never-published", dispositionDigest: "e".repeat(64) };
    const refused = await publishDisposition(root, "review-2", "orphan", { kind: "later", previous: missing }, deferAll);
    expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/^the previous Fix Round's disposition cannot be read: /) });
    expect(existsSync(join(root, "runs", "orphan"))).toBe(false);
  });
});
