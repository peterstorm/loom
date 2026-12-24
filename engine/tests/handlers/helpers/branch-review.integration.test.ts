/**
 * The Fix Review and `helper branch-review` end to end (loom#425): a branch is
 * reviewed, fixed, and asked again. Real Git, real Run Directories and the
 * orchestration helper itself; reviewers and panel are scripted through the
 * engine's own capture seam.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIX_REVIEW_LENS_SECTION, FIX_REVIEWERS } from "../../../src/core/fix-review";
import type { AgentRequestAuthority } from "../../../src/core/orchestration-contract";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../../src/core/reviewer-contract";
import { standaloneOriginReference } from "../../../src/core/standalone-finding-origin";
import type { StandalonePublicationReference } from "../../../src/core/standalone-lineage-contract";
import { createBranchReviewHandler } from "../../../src/handlers/helpers/branch-review";
import { orchestrationHandler, type Emission } from "../../../src/handlers/helpers/orchestration";
import { resolveEmissionEnvironment } from "../../../src/utils/emission-environment";
import { keepCompletion } from "../../../src/handlers/helpers/programs";
import type { FacadeAction } from "../../../src/handlers/helpers/programs/program-result";
import { readReview, reviewedHeadAt } from "../../../src/handlers/helpers/programs/branch-review-record";
import { readFixRoundConvergence } from "../../../src/handlers/helpers/programs/fix-round-evidence";
import { parseRegistration } from "../../../src/handlers/helpers/programs/registration";
import { readStandaloneDispositionSource } from "../../../src/handlers/helpers/programs/standalone-disposition";
import { openRunDirectory, type RunDirHandle } from "../../../src/orchestration/run-directory-handle";
import { sha256Bytes } from "../../../src/core/digest";
import { spawnGit } from "../../../src/utils/git-execution-policy";
import type { GitSpawnOutcome } from "../../../src/utils/git-spawn-outcome";
import { STANDALONE_FROZEN_DIFF_SECTION } from "../../../src/core/standalone-read-coverage";
import { canonicalTempDir } from "../../fixtures/canonical-temp-dir";
import { committedRepository, git, gitResult, ignoredRunsRoot, write } from "../../fixtures/git-repository";
import { value } from "../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../fixtures/pi-session";
import { captureReviewedTranscript, readCoverageSubmitArgs } from "../../fixtures/read-coverage";

type Requests = readonly Readonly<{ authority: AgentRequestAuthority }>[];
type Action = Readonly<{ kind: string; requests: Requests }>;
type Scripted = Readonly<{ severity: "critical" | "advisory"; file: string; line: number; claim: string }>;

const temporary: string[] = [];
const temp = (prefix: string): string => { const path = canonicalTempDir(prefix); temporary.push(path); return path; };
const savedLedger = process.env.LOOM_BRANCH_REVIEW_DIR;
beforeEach(() => { process.env.LOOM_BRANCH_REVIEW_DIR = join(temp("loom-branch-ledger-"), "reviews"); });
afterEach(() => {
  disposeFixturePiSessions();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
  if (savedLedger === undefined) delete process.env.LOOM_BRANCH_REVIEW_DIR;
  else process.env.LOOM_BRANCH_REVIEW_DIR = savedLedger;
});

const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] as const;
const commit = (root: string, message: string): void => { git(root, ["add", "-A"]); git(root, [...IDENTITY, "commit", "-qm", message]); };

/** `main` holds two files; the branch `feature` changes one and adds another. */
function branch(): string {
  const root = temp("loom-branch-review-");
  ignoredRunsRoot(root);
  committedRepository(root, { "src/kept.ts": "export const kept = 1;\n", "src/pay.ts": "export const pay = () => 1;\n" });
  git(root, ["branch", "-M", "main"]);
  git(root, ["checkout", "-qb", "feature"]);
  write(root, "src/pay.ts", "export const pay = () => 2;\n");
  write(root, "src/refund.ts", "export const refund = () => 0;\n");
  commit(root, "feature");
  return root;
}

/** One orchestration helper call in `root`: its result, the action it printed, and what it said on stderr. */
async function orchestrate(root: string, args: readonly string[], input: unknown = "") {
  const printed: string[] = [];
  const said: string[] = [];
  const unused = (): never => { throw new Error("an unannounced parent probes no route"); };
  const emission: Emission = {
    environment: resolveEmissionEnvironment({ env: {}, bindingDir: join(root, "runs") }),
    routeGateFacts: unused, probe: unused, reviewRequestExpanders: new Set(),
    output: { stdout: (text) => { printed.push(text); }, stderr: (text) => { said.push(text); } },
  };
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  const result = await inDirectory(root, async () => orchestrationHandler(() => emission)(stdin, [...args]));
  return { result, said: said.join(""), action: printed.length === 0 ? null : JSON.parse(printed.join("")) as Action };
}

const at = (root: string, run: string): readonly string[] => ["--runs-root", join(root, "runs"), "--run", run];
const start = (root: string, run: string, input: unknown) => orchestrate(root, ["start", "standalone-review", ...at(root, run)], input);

const scopeOf = (handle: RunDirHandle): readonly string[] =>
  (value(handle.readProgramRegistration()) as { authority: { scope: string[] } }).authority.scope;

/** Each file of the diff a review's first reviewer had to read, and how it was shown. */
function diffOf({ handle, requests }: Awaited<ReturnType<typeof review>>): readonly (readonly [string, string])[] {
  const packet = value(handle.readContext(requests[0]?.authority.contextDigest ?? ""));
  const section = packet.fixedContext.find(({ label }) => label === STANDALONE_FROZEN_DIFF_SECTION);
  const diff = JSON.parse(Buffer.from(section?.bytes ?? []).toString()) as { files: { path: string; kind: string }[] };
  return diff.files.map(({ path, kind }) => [path, kind]);
}

function publicationOf(root: string, run: string): StandalonePublicationReference {
  const locator = join(root, "runs", run);
  return { locator, runId: run, resultDigest: sha256Bytes(readFileSync(join(locator, "result.json"))) };
}

/** Drive one review to done: its first reviewer reports `findings`, and the panel gives every critical `verdict`. */
async function review(root: string, run: string, input: unknown, findings: readonly Scripted[] = [], verdict: "upheld" | "refuted" = "upheld") {
  const started = await start(root, run, input);
  if (started.action?.kind !== "spawn-batch") throw new Error(JSON.stringify(started));
  const handle = value(openRunDirectory(join(root, "runs"), run));
  const capture = async (authority: AgentRequestAuthority, payload: unknown) =>
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(JSON.stringify(payload))]));
  const [example] = REVIEWER_PAYLOAD_EXAMPLE_V2.findings;
  const drafts = findings.map((finding) => finding.severity === "critical" ? { ...example, ...finding } : { ...finding, reason: "Scripted." });
  for (const [index, { authority }] of started.action.requests.entries()) {
    await capture(authority, { schemaVersion: 2, kind: "standalone-review", findings: index === 0 ? drafts : [] });
  }
  let next = await orchestrate(root, ["resume", ...at(root, run)]);
  if (next.action?.kind === "spawn-batch") {
    for (const { authority } of next.action.requests) {
      const section = value(handle.readContext(authority.contextDigest)).fixedContext[0];
      const context = JSON.parse(Buffer.from(section?.bytes ?? []).toString()) as { lens: string; findings: { id: string }[] };
      await capture(authority, { criterion: context.lens, verdicts: context.findings.map(({ id }) => ({ finding_id: id, verdict, reasoning: `Judged through ${context.lens}.` })) });
    }
    next = await orchestrate(root, ["resume", ...at(root, run)]);
  }
  expect(next.action?.kind, JSON.stringify(next)).toBe("done");
  return { handle, requests: started.action.requests, said: next.said, publication: publicationOf(root, run) };
}

const FULL = { kind: "code", files: null, dryRun: false } as const;
const fixReview = (...since: readonly StandalonePublicationReference[]) => ({ kind: "fix", files: null, dryRun: false, since });

async function ask(root: string) {
  const written: string[] = [];
  const result = await createBranchReviewHandler({ cwd: () => root, write: (text) => { written.push(text); } })("", []);
  return { kind: result.kind, text: "message" in result ? String(result.message) : written.join("") };
}

/** Start a disposition from `cwd`: every advisory of `source` deferred. */
async function disposeFrom(cwd: string, location: readonly string[], source: StandalonePublicationReference, round: unknown) {
  const { inventory } = value(await readStandaloneDispositionSource(source));
  const entries = inventory.filter((row) => ("draft" in row.finding ? row.finding.draft.severity : row.finding.severity) === "advisory")
    .map((row) => ({ origin: standaloneOriginReference(row.origin), decision: "deferred", reason: "Polish.", instruction: null }));
  return orchestrate(cwd, ["start", "standalone-disposition", ...location], {
    source, previous: null, record: { schemaVersion: 2, source, provenance: "DECLARED", revision: { kind: "initial" }, round, entries },
  });
}

const LOST_ROW: Scripted = { severity: "critical", file: "src/pay.ts", line: 1, claim: "pay loses a row" };

describe.sequential("a branch's reviews, asked of the engine", { timeout: 60_000 }, () => {
  it("wants a full review, then a Fix Review of the fix alone, and is reviewed after it", async () => {
    const root = branch();
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch.") });

    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    expect(first.said).not.toContain("branch-review-not-recorded");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in round-1 (1)") });

    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const owed = await ask(root);
    expect(owed.kind).toBe("block");
    expect(owed.text).toContain("1 file never reviewed, or changed since the last review of it: src/pay.ts.");
    // The answer prints the start input, so the parent copies it.
    const input: unknown = JSON.parse(owed.text.slice(owed.text.indexOf("{")));
    expect(input).toEqual(fixReview(first.publication));

    const second = await review(root, "fix-1", input);
    expect(second.requests.map(({ authority }) => authority.role)).toEqual([...FIX_REVIEWERS]);
    const packet = value(second.handle.readContext(second.requests[0]?.authority.contextDigest ?? ""));
    const lens = packet.fixedContext.find(({ label }) => label === FIX_REVIEW_LENS_SECTION);
    expect(Buffer.from(lens?.bytes ?? []).toString()).toContain("(round-1, src/pay.ts:1): pay loses a row");
    const registration = value(second.handle.readProgramRegistration()) as { authority: { scope: string[]; changed_paths: { base_revision: string } } };
    expect(registration.authority.scope).toEqual(["src/pay.ts"]);
    expect(registration.authority.changed_paths.base_revision).toBe(gitResult(root, ["rev-parse", "HEAD~1"]).stdout.trim());

    expect(await ask(root)).toEqual({ kind: "passthrough", text: "Branch Review: reviewed. 2 changed files, every one read as it is now, by round-1, fix-1.\n" });
  });

  it("stays unreviewed when the Fix Review finds that the fix broke something, until that is fixed and read", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication), [{ ...LOST_ROW, claim: "the fix drops the guard" }]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in fix-1 (1)") });
    write(root, "src/pay.ts", "export const pay = () => 4;\n");
    commit(root, "fix the fix");
    await review(root, "fix-2", fixReview(second.publication));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps a critical standing in a file the fix left alone until a Fix Review has read that file", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW, { severity: "critical", file: "src/refund.ts", line: 1, claim: "refund pays nothing" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix one of the two");
    const second = await review(root, "fix-1", fixReview(first.publication));
    // The untouched file is in scope, and shown whole: its diff against the reviewed head is empty.
    expect(scopeOf(second.handle)).toEqual(["src/pay.ts", "src/refund.ts"]);
    expect(diffOf(second)).toEqual([["src/pay.ts", "text-diff"], ["src/refund.ts", "text-diff"]]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a review of an undone repair, whether it is reverted or put back to main's version", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, "src/kept.ts", "export const kept = 9;\n");
    commit(root, "repair");
    const second = await review(root, "fix-1", fixReview(first.publication));
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
    git(root, [...IDENTITY, "revert", "--no-edit", "HEAD"]);
    const owed = await ask(root);
    expect(owed).toMatchObject({ kind: "block", text: expect.stringContaining("2 files never reviewed, or changed since the last review of them: src/pay.ts, src/kept.ts") });
    expect(owed.text).toContain(JSON.stringify(fixReview(second.publication)));
    const third = await review(root, "fix-2", fixReview(second.publication), [LOST_ROW]);
    expect(scopeOf(third.handle)).toEqual(["src/kept.ts", "src/pay.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("criticals stand in fix-2 (1)") });
  });

  it("asks again when a reviewed repair was never committed and is discarded, in the critical's file or another", async () => {
    for (const path of ["src/pay.ts", "src/kept.ts"]) {
      const root = branch();
      const first = await review(root, "round-1", FULL, [LOST_ROW]);
      write(root, path, "export const repaired = true;\n");
      await review(root, "fix-1", fixReview(first.publication));
      expect(await ask(root)).toMatchObject({ kind: "passthrough" });
      git(root, ["checkout", "-q", "--", path]);
      expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining(`the last review of it: ${path}.\nRun a full review`) });
    }
  });

  it("lets a full review clear a critical in uncommitted work that was discarded", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    await review(root, "round-2", FULL, [LOST_ROW]);
    git(root, ["checkout", "-q", "--", "src/pay.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch.") });
    await review(root, "round-3", FULL);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a full review naming the file when a merge brings in main's own repair of it", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    await review(root, "named", { kind: "code", files: ["src/kept.ts"], dryRun: false }, [{ ...LOST_ROW, file: "src/kept.ts" }]);
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main repairs it");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("the owed ones it does not change: src/kept.ts.") });
    await review(root, "named-again", { kind: "code", files: ["src/kept.ts"], dryRun: false });
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a Fix Review when a merge takes main's version of a repaired file", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [LOST_ROW]);
    write(root, "src/kept.ts", "export const kept = 9;\n");
    commit(root, "repair in the caller");
    const second = await review(root, "fix-1", fixReview(first.publication));
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main moves");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "-X", "theirs", "main"]);
    expect((await ask(root)).text).toContain(JSON.stringify(fixReview(second.publication)));
    expect(scopeOf((await review(root, "fix-2", fixReview(second.publication))).handle)).toEqual(["src/kept.ts"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps a critical whose reviewed commit was amended away until a full review reads those bytes again", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "refund");
    await review(root, "round-2", FULL, [LOST_ROW]);
    write(root, "src/refund.ts", "export const refund = () => 6;\n");
    git(root, ["add", "-A"]);
    git(root, [...IDENTITY, "commit", "-q", "--amend", "-m", "refund, amended"]);
    const owed = await ask(root);
    expect(owed.text).toContain("Criticals not yet answered: round-2 (1).");
    expect(owed.text).toContain("Run a full review of the branch.");
    await review(root, "round-3", FULL);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("asks for a full review after a review of some files, and obliges the reading of a named file nobody changed", async () => {
    const root = branch();
    await review(root, "pay", { kind: "code", files: ["src/pay.ts"], dryRun: false });
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("never reviewed, or changed since the last review of it: src/refund.ts.\nRun a full review of the branch.") });
    const named = await review(root, "named", { kind: "code", files: ["src/kept.ts", "src/refund.ts"], dryRun: false });
    expect(diffOf(named)).toEqual([["src/kept.ts", "text-diff"], ["src/refund.ts", "text-diff"]]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("cannot judge a branch that shares no known history with a main branch", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    git(root, ["branch", "-m", "main", "trunk"]);
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringContaining("no merge base with any of origin/main, origin/master, main, master") });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    expect((await start(root, "fix-1", fixReview(first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("no merge base with any of") });
  });

  it("does not take a review of other work at the branch point for a review of this branch", async () => {
    const root = branch();
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 7;\n");
    const elsewhere = await review(root, "elsewhere", FULL);
    git(root, ["checkout", "-q", "--", "src/kept.ts"]);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch.") });
    expect((await start(root, "x", fixReview(elsewhere.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("a review of other work") });
  });

  it("asks for a file changed after its review but not committed, tracked or not, and never vouches for a symlink", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, "src/new.ts", "export const added = 1;\n");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("src/new.ts, src/pay.ts") });
    git(root, ["checkout", "-q", "--", "src/pay.ts"]);
    rmSync(join(root, "src/new.ts"));
    symlinkSync("pay.ts", join(root, "src/link.ts"));
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("src/link.ts") });
  });

  it("leaves out the reviews of another branch", async () => {
    const root = branch();
    git(root, ["checkout", "-qb", "other", "main"]);
    write(root, "src/pay.ts", "export const pay = () => 2;\n");
    write(root, "src/refund.ts", "export const refund = () => 0;\n");
    commit(root, "the same change, reviewed elsewhere");
    await review(root, "elsewhere", FULL);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch.") });
  });

  it("counts a refuted critical for nothing", async () => {
    const root = branch();
    await review(root, "round-1", FULL, [LOST_ROW], "refuted");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("keeps the record of a review that a submitted reviewer completes, without a resume", async () => {
    const root = branch();
    const started = await start(root, "round-1", FULL);
    for (const { authority } of started.action?.requests ?? []) {
      const submitted = await orchestrate(root, ["submit", ...at(root, "round-1"), "--request", authority.requestId, "--slot", authority.slotId,
        "--attempt", "1", ...readCoverageSubmitArgs(join(root, "runs"), "round-1", authority)],
      JSON.stringify({ schemaVersion: 2, kind: "standalone-review", findings: [] }));
      expect(submitted.result.kind, JSON.stringify(submitted)).not.toBe("error");
    }
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("rests a Fix Review on any recorded review that read the earlier change, not only the ones it names", async () => {
    const root = branch();
    await review(root, "refund", { kind: "code", files: ["src/refund.ts"], dryRun: false });
    const pay = await review(root, "pay", { kind: "code", files: ["src/pay.ts"], dryRun: false }, [LOST_ROW]);
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    expect((await start(root, "fix-1", fixReview(pay.publication))).action?.kind).toBe("spawn-batch");
  });

  it("remembers what was reviewed after the worktree with the review is gone", async () => {
    const root = branch();
    const linked = join(temp("loom-linked-"), "worktree");
    git(root, ["checkout", "-q", "main"]);
    git(root, ["worktree", "add", "-q", linked, "feature"]);
    mkdirSync(join(linked, "runs"));
    await review(linked, "round-1", FULL);
    git(root, ["worktree", "remove", "--force", linked]);
    git(root, ["checkout", "-q", "feature"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("does not ask for the Orchestration Records a derived review leaves out", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    write(root, ".claude/reviews/kept/notes.json", "{}\n");
    git(root, ["add", "-f", ".claude/reviews/kept/notes.json"]);
    commit(root, "keep the review's records");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
  });

  it("does not ask for the files a merge of main brought in, but does for one both sides changed", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    git(root, ["checkout", "-q", "main"]);
    write(root, "src/kept.ts", "export const kept = 2;\n");
    commit(root, "main moves");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "--no-edit", "main"]);
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });
    expect((await start(root, "nothing", fixReview(first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("nothing to review changed since") });

    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    expect(scopeOf(second.handle)).toEqual(["src/refund.ts"]);

    git(root, ["checkout", "-q", "main"]);
    write(root, "src/pay.ts", "// main's own line\nexport const pay = () => 1;\n");
    commit(root, "main changes pay too");
    git(root, ["checkout", "-q", "feature"]);
    git(root, [...IDENTITY, "merge", "-q", "-s", "ours", "--no-commit", "main"]);
    write(root, "src/pay.ts", "// main's own line\nexport const pay = () => 2;\n");
    commit(root, "merge main");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("src/pay.ts") });
  });

  it("refuses a Fix Review that could not vouch for the change, before a Run is claimed", async () => {
    const root = branch();
    // A review of one file says nothing of the other the branch had already changed.
    const narrow = await review(root, "narrow", { kind: "code", files: ["src/pay.ts"], dryRun: false });
    write(root, "src/refund.ts", "export const refund = () => 5;\n");
    commit(root, "fix");
    const refused = await start(root, "fix-1", fixReview(narrow.publication));
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining("already changed src/refund.ts by then") });
    expect(readdirSync(join(root, "runs"))).toEqual(["narrow"]);

    const wrong = await start(root, "fix-1", fixReview({ ...narrow.publication, resultDigest: "0".repeat(64) }));
    expect(wrong.result).toMatchObject({ kind: "error", message: expect.stringContaining("published another result") });

    git(root, ["checkout", "-qB", "rewritten", "main"]);
    write(root, "src/pay.ts", "export const pay = () => 9;\n");
    commit(root, "another history");
    const rewritten = await start(root, "fix-1", fixReview(narrow.publication));
    expect(rewritten.result).toMatchObject({ kind: "error", message: expect.stringContaining("is not in HEAD's history") });
  });

  it("refuses reviews of different heads, a repeated one, and an input that names its own files", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "round-2", FULL);
    expect((await start(root, "x", fixReview(first.publication, second.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("answers reviews of one head") });
    expect((await start(root, "x", fixReview(first.publication, first.publication))).result).toMatchObject({ kind: "error", message: expect.stringContaining("names a review twice") });
    for (const input of [{ ...fixReview(first.publication), files: ["src/pay.ts"] }, { kind: "fix", files: null, dryRun: false }, fixReview()]) {
      expect((await start(root, "x", input)).result).toMatchObject({ kind: "error", message: expect.stringContaining("Fix Review's") });
    }
  });

  it("refuses to call a second Fix Round the first, and names the one before it", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    const dispose = (run: string, source: StandalonePublicationReference, round: unknown) => disposeFrom(root, at(root, run), source, round);
    const policy = await dispose("policy-1", first.publication, { kind: "first" });
    expect(policy.action?.kind, JSON.stringify(policy)).toBe("done");
    const { publication } = (policy.action as unknown as { outcome: { publication: unknown } }).outcome;
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    const again = await dispose("policy-2", second.publication, { kind: "first" });
    expect(again.result).toMatchObject({ kind: "error", message: expect.stringContaining("policy-1 already closed one") });
    expect(again.result).toMatchObject({ message: expect.stringContaining(JSON.stringify(publication)) });
    const later = await dispose("policy-2", second.publication, { kind: "later", previous: publication });
    expect(later.action?.kind).toBe("done");
    // A source that cannot be read is refused by the publication, in its own words, not by the check for earlier rounds.
    const gone = { ...second.publication, locator: join(root, "runs", "never-run") };
    const unreadable = await orchestrate(root, ["start", "standalone-disposition", ...at(root, "policy-x")], {
      source: gone, previous: null, record: { schemaVersion: 2, source: gone, provenance: "DECLARED", revision: { kind: "initial" }, round: { kind: "first" }, entries: [] },
    });
    expect(unreadable.result).toMatchObject({ kind: "error", message: expect.stringMatching(/ENOENT.*never-run/s) });

    // With two rounds closed the refusal names the later one; a round whose Run Directory is gone cannot be named.
    write(root, "src/pay.ts", "export const pay = () => 4;\n");
    commit(root, "fix again");
    const third = await review(root, "fix-2", fixReview(second.publication));
    expect((await dispose("policy-3", third.publication, { kind: "first" })).result).toMatchObject({ message: expect.stringContaining("policy-2 already closed one") });
    for (const run of ["policy-1", "policy-2"]) rmSync(join(root, "runs", run), { recursive: true });
    expect((await dispose("policy-3", third.publication, { kind: "first" })).action?.kind).toBe("done");
  });

  it("records and looks for Fix Rounds in the repository --repo names, wherever the command runs", async () => {
    const root = branch();
    const elsewhere = branch();
    const ledger = process.env.LOOM_BRANCH_REVIEW_DIR ?? "";
    const from = (run: string): readonly string[] => [...at(root, run), "--repo", root];
    const first = await review(root, "round-1", FULL);
    expect((await disposeFrom(elsewhere, from("policy-1"), first.publication, { kind: "first" })).action?.kind).toBe("done");
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const second = await review(root, "fix-1", fixReview(first.publication));
    const refused = { kind: "error", message: expect.stringContaining("policy-1 already closed one") };
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);
    expect((await disposeFrom(elsewhere, from("policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);

    // A record that was lost is kept again by the resume that names the repository.
    rmSync(ledger, { recursive: true });
    await orchestrate(elsewhere, ["resume", ...from("policy-1")]);
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toMatchObject(refused);
    expect((await orchestrate(elsewhere, ["resume", ...at(root, "policy-1"), "--repo"])).result).toMatchObject({ kind: "error", message: expect.stringContaining("--repo requires") });
  });

  it("neither accepts nor records a round for a repository that does not hold the reviewed head", async () => {
    const root = branch();
    const elsewhere = temp("loom-elsewhere-");
    committedRepository(elsewhere, { "other.md": "Another repository\n" });
    const first = await review(root, "round-1", FULL);
    const refused = await disposeFrom(elsewhere, at(root, "policy-1"), first.publication, { kind: "first" });
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining(`which the repository at ${elsewhere} does not hold`) });
    expect(readdirSync(join(root, "runs"))).toEqual(["round-1"]);

    const resumed = await orchestrate(elsewhere, ["resume", ...at(root, "round-1")]);
    expect(resumed.action?.kind).toBe("done");
    expect(resumed.said).toContain("does not hold");
    expect(readdirSync(process.env.LOOM_BRANCH_REVIEW_DIR ?? "")).toHaveLength(1);
  });

  /** Amend the last commit and have Git forget the one it replaced. */
  const amendAndPrune = (root: string): void => {
    write(root, "src/refund.ts", "export const refund = () => 9;\n");
    git(root, ["add", "-A"]);
    git(root, [...IDENTITY, "commit", "-q", "--amend", "-m", "amended"]);
    git(root, ["reflog", "expire", "--expire=now", "--all"]);
    git(root, ["gc", "-q", "--prune=now"]);
  };
  const headOf = (root: string): string => gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();

  it("still closes the first Fix Round, and records it, once Git pruned the amended head its review read", async () => {
    const root = branch();
    const reviewed = headOf(root);
    const first = await review(root, "round-1", FULL);
    amendAndPrune(root);
    expect(() => gitResult(root, ["cat-file", "-e", reviewed])).toThrow("cat-file");
    expect((await orchestrate(root, ["resume", ...at(root, "round-1")])).said).not.toContain("branch-review-not-recorded");
    const policy = await disposeFrom(root, at(root, "policy-1"), first.publication, { kind: "first" });
    expect(policy.action?.kind, JSON.stringify(policy)).toBe("done");
    expect(policy.said).not.toContain("branch-review-not-recorded");
    const [repository] = readdirSync(process.env.LOOM_BRANCH_REVIEW_DIR ?? "");
    expect(readdirSync(join(process.env.LOOM_BRANCH_REVIEW_DIR ?? "", repository ?? "")).filter((name) => name.startsWith("fix-round."))).toHaveLength(1);
  });

  it("takes a reviewed head for pruned only when Git proves it absent and the ledger has the review", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    const { record } = value(await inDirectory(root, () => readReview(join(root, "runs", "round-1"))));
    const recorded = [{ sequence: 1, record }];
    const answering = (outcome: GitSpawnOutcome) => ({ git: () => outcome, root });
    const exited = (status: number) => ({ kind: "exited" as const, status, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    expect(record.publication).toEqual(first.publication);
    expect(reviewedHeadAt(answering(exited(0)), record, [])).toEqual({ ok: true, value: "held" });
    expect(reviewedHeadAt(answering(exited(1)), record, recorded)).toEqual({ ok: true, value: "pruned" });
    expect(reviewedHeadAt(answering(exited(1)), record, [])).toMatchObject({ ok: false, message: expect.stringContaining("does not hold") });
    const failed = spawnGit(["cat-file", "--no-such-option"], { cwd: root, maxBuffer: 1024 * 1024 });
    expect(reviewedHeadAt(answering(failed), record, recorded)).toMatchObject({ ok: false, message: expect.stringContaining("git cat-file -e") });
  });

  it("measures a full round after a Fix Review from the last full round, and counts no refuted critical", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    await review(root, "fix-1", fixReview(first.publication), [{ severity: "critical", file: "src/pay.ts", line: 1, claim: "Pays three" }], "refuted");
    // Nothing was committed since the Fix Review, yet the line is still the fix's.
    await review(root, "round-2", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name it now" }]);
    const report = value(await inDirectory(root, () =>
      readFixRoundConvergence(join(root, "runs"), ["round-1", "fix-1", "round-2"], { git: spawnGit, root })));
    expect(report.rounds[1]).toMatchObject({ kind: "fix-review", survivingCriticals: 0,
      criticalAttribution: { selfInflicted: 0, earlier: 0, untraceable: 0, inherited: 0 } });
    expect(report.rounds[2]).toMatchObject({ kind: "later", trend: "flat", attribution: { selfInflicted: 1, earlier: 0, untraceable: 0 } });
  });

  it("asks for a new review when an earlier round is on the branch and the head this one read was pruned", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    expect((await disposeFrom(root, at(root, "policy-1"), first.publication, { kind: "first" })).action?.kind).toBe("done");
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const reviewed = headOf(root);
    const second = await review(root, "fix-1", fixReview(first.publication));
    amendAndPrune(root);
    expect((await disposeFrom(root, at(root, "policy-2"), second.publication, { kind: "first" })).result).toEqual({ kind: "error", message:
      expect.stringMatching(new RegExp(`policy-1 already closed one\\. The commit this round reviewed, ${reviewed}, .* review the branch again`, "u")) });
  });

  it("counts a Fix Review as its own kind of round, and traces the critical it found to the fix", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL, [{ severity: "advisory", file: "src/pay.ts", line: 1, claim: "Name the constant" }]);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    const broken = await review(root, "fix-1", fixReview(first.publication), [{ severity: "critical", file: "src/pay.ts", line: 1, claim: "Pays three" }]);
    write(root, "src/pay.ts", "export const pay = () => 2;\n");
    commit(root, "fix the fix");
    await review(root, "fix-2", fixReview(broken.publication));
    const report = async (...rounds: readonly string[]) =>
      value(await inDirectory(root, () => readFixRoundConvergence(join(root, "runs"), ["round-1", ...rounds], { git: spawnGit, root })));
    const found = await report("fix-1");
    expect(found.rounds[1]).toMatchObject({ kind: "fix-review", survivingCriticals: 1, advisories: 0,
      criticalAttribution: { selfInflicted: 1, earlier: 0, untraceable: 0, inherited: 0 } });
    expect(found).toMatchObject({ recommendation: { kind: "continue", reason: "surviving-criticals" }, advisoryDefault: "deferred" });
    expect((await report("fix-1", "fix-2")).recommendation).toEqual({ kind: "stop-fix-reviewed" });
  });

  it("asks for a full review once the review a Fix Review would name is gone", async () => {
    const root = branch();
    await review(root, "round-1", FULL, [LOST_ROW]);
    rmSync(join(root, "runs", "round-1"), { recursive: true });
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    commit(root, "fix");
    expect(await ask(root)).toMatchObject({ kind: "block", text: expect.stringContaining("Run a full review of the branch.") });
  });

  it("says when a record cannot be kept or read, and never answers past it", async () => {
    const root = branch();
    const ledger = process.env.LOOM_BRANCH_REVIEW_DIR ?? "";
    writeFileSync(ledger, "a file where the ledger's directory belongs");
    const first = await review(root, "round-1", FULL);
    expect(first.said).toContain("branch-review-not-recorded");
    expect(first.said).toContain("resume this Run with --repo <the repository it reviewed>");
    rmSync(ledger);
    expect((await orchestrate(root, ["resume", ...at(root, "round-1")])).said).not.toContain("branch-review-not-recorded");
    expect(await ask(root)).toMatchObject({ kind: "passthrough" });

    const [repository] = readdirSync(ledger);
    writeFileSync(join(ledger, repository ?? "", "branch-review.broken.json"), "{");
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringContaining("is not JSON") });
  });

  it.skipIf(process.getuid?.() === 0)("says which changed file it cannot read, and never answers past it", async () => {
    const root = branch();
    await review(root, "round-1", FULL);
    chmodSync(join(root, "src/pay.ts"), 0o000);
    expect(await ask(root)).toMatchObject({ kind: "error", text: expect.stringMatching(/src\/pay\.ts.*EACCES/s) });
  });

  it("says why a completed review whose published result was altered leaves no record", async () => {
    const root = branch();
    const { handle } = await review(root, "round-1", FULL);
    appendFileSync(join(root, "runs", "round-1", "result.json"), "\n");
    const done = { kind: "done", runId: handle.runId, outcome: {} } as unknown as FacadeAction;
    expect(await inDirectory(root, () => keepCompletion(handle, done, root))).toEqual(expect.stringContaining("published standalone result bytes differ"));
  });

  it("refuses a registration whose frozen scope is not the one its input asks for", async () => {
    const root = branch();
    const mismatch = { ok: false, message: expect.stringContaining("differs from its frozen kind or complete scope") };
    const named = await review(root, "named", { kind: "code", files: ["src/pay.ts", "src/refund.ts"], dryRun: false });
    const registered = value(named.handle.readProgramRegistration()) as { input: object };
    expect(parseRegistration(registered).ok).toBe(true);
    for (const files of [["src/pay.ts"], null]) {
      expect(parseRegistration({ ...registered, input: { ...registered.input, files } })).toMatchObject(mismatch);
    }
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    const fix = value((await review(root, "fix-1", fixReview(named.publication))).handle.readProgramRegistration()) as { authority: { changed_paths: object } };
    expect(parseRegistration(fix).ok).toBe(true);
    // The change holds a file the frozen scope leaves out.
    const changed_paths = { ...fix.authority.changed_paths, unstaged: ["src/pay.ts", "src/refund.ts"] };
    expect(parseRegistration({ ...fix, authority: { ...fix.authority, changed_paths } })).toMatchObject(mismatch);
  });

  it("says which Orchestration Records a Fix Review left out", async () => {
    const root = branch();
    const first = await review(root, "round-1", FULL);
    write(root, "src/pay.ts", "export const pay = () => 3;\n");
    write(root, ".claude/plans/p.md", "# Plan\n");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect((await start(root, "fix-1", fixReview(first.publication))).action?.kind).toBe("spawn-batch");
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain('"runId":"fix-1","records":[".claude/plans/p.md"]');
    } finally {
      stderr.mockRestore();
    }
  });

  it("takes no arguments, and says when it is outside a repository", async () => {
    expect(await createBranchReviewHandler()("", ["--base", "main"])).toMatchObject({ kind: "error", message: expect.stringContaining("takes no arguments") });
    expect(await ask(temp("loom-no-repository-"))).toMatchObject({ kind: "error", text: expect.stringContaining("no Git repository") });
  });
});
