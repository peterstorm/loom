/** A contract review end to end (ADR-0170): owed once the contract Task settles, started over exactly its files, and settled by its record. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskGraphPath } from "../../../../src/config";
import { CONTRACT_REVIEW_LENS_SECTION, CONTRACT_REVIEWERS, renderContractReviewLens } from "../../../../src/core/contract-review";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { REVIEWER_PROTOCOL_V6 } from "../../../../src/core/reviewer-contract";
import { currentOrchestrationStatus, orchestrationHandler, type Emission } from "../../../../src/handlers/helpers/orchestration";
import { observeOwedContractReviews, prepareContractReviewStart, startPreparedContractReview } from "../../../../src/handlers/helpers/programs";
import { keepCompletion } from "../../../../src/handlers/helpers/programs/branch-review-record";
import { deriveChangedPaths } from "../../../../src/handlers/helpers/programs/changed-paths";
import { parseRegistration, parseStandaloneStartInput } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { standalonePackets } from "../../../../src/handlers/helpers/programs/standalone-requests";
import { classifyScope } from "../../../../src/core/scope-classification";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import type { LoomStatus } from "../../../../src/types";
import { resolveEmissionEnvironment } from "../../../../src/utils/emission-environment";
import { spawnGit, type GitSpawn } from "../../../../src/utils/git-execution-policy";
import { contract, stateFileJson, surface } from "../../../fixtures/contract-status-fixtures";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { standalonePayload } from "../../../fixtures/cited-review";
import { EMPTY_TREE } from "../../../fixtures/facade-parent";
import { committedRepository, git, gitResult, write } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";
import { taskFixture } from "../../../fixtures/task-lifecycle";

const INGRESS = surface("ingress");
const FILES = [INGRESS.types, INGRESS.acceptance] as const;
const CT1 = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"], freeze: { state: "awaiting-red" } });

const START = { kind: "contract", files: FILES, dryRun: false } as const;

const headOf = (root: string): string => gitResult(root, ["rev-parse", "HEAD"]).stdout.trim();
const commitWork = (root: string): void =>
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "later work"]);

const roots: string[] = [];
const ledgerBefore = process.env.LOOM_BRANCH_REVIEW_DIR;
afterEach(() => {
  if (ledgerBefore === undefined) delete process.env.LOOM_BRANCH_REVIEW_DIR;
  else process.env.LOOM_BRANCH_REVIEW_DIR = ledgerBefore;
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const statePathOf = (root: string) => inDirectory(root, async () => resolve(root, taskGraphPath()));

/** The State File of a contract Task populated at `startSha`, which has written CT-1's files unless `status` says otherwise. */
async function writeState(root: string, startSha: string | undefined, status: "pending" | "implemented" = "implemented"): Promise<void> {
  const path = await statePathOf(root);
  mkdirSync(dirname(path), { recursive: true });
  const writer = taskFixture({
    id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: [...FILES],
    spec_anchors: [], spec_contributions: ["AS-001"], new_tests_required: false, status, ...(startSha === undefined ? {} : { start_sha: startSha }),
  });
  const claimant = taskFixture({
    id: "T2", description: "T2", agent: "code-implementer-agent", wave: 2, depends_on: ["T1"], file_list: ["src/ingress.ts"],
    spec_anchors: ["AS-001"], spec_contributions: [], new_tests_required: false,
  });
  writeFileSync(path, stateFileJson([writer, claimant], [CT1]));
}

/** A repository whose contract Task has written CT-1's files, uncommitted, as a Wave leaves them. */
async function project(): Promise<string> {
  const root = canonicalTempDir("loom-contract-review-");
  roots.push(root);
  process.env.LOOM_BRANCH_REVIEW_DIR = join(root, "ledger");
  mkdirSync(join(root, "runs"), { recursive: true });
  committedRepository(root, { "README.md": "# Fixture\n" });
  for (const file of FILES) write(root, file, `export const written = "${file}";\n`);
  await writeState(root, headOf(root));
  return root;
}

const owed = (root: string, spawn?: GitSpawn) =>
  inDirectory(root, async () => {
    const state = StateManager.fromPath(taskGraphPath());
    if (state === null) throw new Error("fixture State File");
    return observeOwedContractReviews(state.load(), resolve(root, taskGraphPath()), spawn);
  });

/** The reasons `orchestration status --json` gives for a contract review. */
const statusReasons = (root: string) =>
  inDirectory(root, async () => {
    const status = JSON.parse(await currentOrchestrationStatus(["--json"], resolve(root, taskGraphPath()))) as LoomStatus;
    return status.next.reasons.filter(({ kind }) => kind === "contract-review-owed");
  });

/** Git, except that a run of `subcommand` ends as `ending`. */
const gitWhere = (subcommand: string, ending: ReturnType<GitSpawn>): GitSpawn =>
  (args, run) => (args[0] === subcommand ? ending : spawnGit(args, run));

type Requests = readonly Readonly<{ authority: AgentRequestAuthority }>[];

/** Drive a contract review with no findings to its record. */
async function reviewContract(root: string, run: string) {
  const handle = value(createRunDirectory(join(root, "runs"), run));
  const started = await inDirectory(root, async () => startPreparedContractReview(handle, value(prepareContractReviewStart(START))));
  if (!started.ok) throw new Error(started.message);
  const requests = (started.action as { requests: Requests }).requests;
  for (const { authority } of requests) {
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(standalonePayload())]));
  }
  const done = await inDirectory(root, async () =>
    resumeStandaloneFacade(handle, value(parseRegistration(value(await handle.readProgramRegistration())))));
  if (!done.ok) throw new Error(done.message);
  expect(done.action.kind).toBe("done");
  expect(await inDirectory(root, () => keepCompletion(handle, done.action, root))).toBeNull();
  return { handle, requests };
}

describe("a contract review", () => {
  it("is owed when the contract Task settles, reads exactly the contract, and is not owed again after a fix", async () => {
    const root = await project();
    expect(await owed(root)).toMatchObject([{ contract: { id: "CT-1", contractTask: "T1", files: FILES }, standing: { kind: "unreviewed" } }]);

    const { handle, requests } = await reviewContract(root, "contract-1");
    expect(requests.map(({ authority }) => authority.role)).toEqual([...CONTRACT_REVIEWERS]);
    for (const { authority } of requests) {
      const lens = value(handle.readContext(authority.contextDigest)).fixedContext.find(({ label }) => label === CONTRACT_REVIEW_LENS_SECTION);
      expect(Buffer.from(lens?.bytes ?? []).toString("utf8")).toBe(renderContractReviewLens(CT1));
    }
    expect(await owed(root)).toEqual([]);

    writeFileSync(join(root, INGRESS.types), "export type Fixed = never;\n");
    expect(await owed(root)).toEqual([]);
  });

  it("is what status asks for with the exact start input, until it is on record", async () => {
    const root = await project();
    expect(await statusReasons(root)).toMatchObject([{ taskId: "T1", message: expect.stringContaining(`input ${JSON.stringify(START)}`) }]);
    await reviewContract(root, "contract-1");
    expect(await statusReasons(root)).toEqual([]);
  });

  it("does not count a review from before this orchestration was populated", async () => {
    const root = await project();
    await reviewContract(root, "contract-1");
    commitWork(root);
    await writeState(root, headOf(root));
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed" } }]);
  });

  it("counts a review at a later commit, and any review when the Task recorded no commit", async () => {
    const root = await project();
    commitWork(root);
    await reviewContract(root, "contract-1");
    expect(await owed(root)).toEqual([]);
    await writeState(root, undefined);
    expect(await owed(root)).toEqual([]);
  });

  it("is owed again once Git no longer holds the commit the review read", async () => {
    const root = await project();
    const populated = headOf(root);
    commitWork(root);
    await reviewContract(root, "contract-1");
    git(root, ["reset", "-q", "--soft", populated]);
    expect(await owed(root)).toEqual([]);
    git(root, ["reflog", "expire", "--expire=now", "--all"]);
    git(root, ["update-ref", "-d", "ORIG_HEAD"]);
    git(root, ["prune", "--expire=now"]);
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed" } }]);
  });

  it("says it cannot tell when Git cannot place the review or the population commit is no commit name", async () => {
    const root = await project();
    await reviewContract(root, "contract-1");
    const [stdout, stderr] = [Buffer.alloc(0), Buffer.alloc(0)];
    expect(await owed(root, gitWhere("merge-base", { kind: "timed-out", timeoutMs: 5, signal: null, stdout, stderr })))
      .toMatchObject([{ standing: { kind: "unknown", reason: expect.stringContaining("merge-base --is-ancestor") } }]);
    expect(await owed(root, gitWhere("rev-parse", { kind: "spawn-failed", code: "ENOENT", message: "no git here" })))
      .toMatchObject([{ standing: { kind: "unknown", reason: expect.stringContaining("no git here") } }]);
    await writeState(root, "main");
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unknown", reason: "the contract Task's start_sha is not a commit name: \"main\"" } }]);
  });

  it("asks nothing of Git or the ledger while no contract is written", async () => {
    const root = await project();
    await writeState(root, headOf(root), "pending");
    expect(await owed(root, () => { throw new Error("asked Git"); })).toEqual([]);
  });

  it("says it cannot tell when the ledger cannot be read", async () => {
    const root = await project();
    await reviewContract(root, "contract-1");
    const record = gitResult(root, ["ls-files", "--others", "ledger"]).stdout.trim();
    writeFileSync(join(root, record), readFileSync(join(root, record), "utf8").slice(1));
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unknown", reason: expect.stringContaining("is not JSON") } }]);
  });

  it("starts over nothing but a written contract's files, and refuses before it claims a Run Directory", async () => {
    const root = await project();
    const unread = new Proxy({}, { get: (_, key) => { throw new Error(`a refused start read its emission's ${String(key)}`); } }) as Emission;
    const handler = orchestrationHandler(() => unread);
    const refusal = async (files: readonly string[]) => {
      const refused = await inDirectory(root, () =>
        handler(JSON.stringify({ ...START, files }), ["start", "standalone-review", "--runs-root", join(root, "runs"), "--run", "refused"]));
      expect(existsSync(join(root, "runs", "refused"))).toBe(false);
      return refused;
    };
    expect(await refusal([INGRESS.types])).toMatchObject({ kind: "error", message: expect.stringContaining("exactly one Acceptance Contract's (CT-1: ") });
    await writeState(root, headOf(root), "pending");
    expect(await refusal(FILES)).toMatchObject({ kind: "error", message: expect.stringContaining("T1 has not written CT-1") });
    writeFileSync(await statePathOf(root), "{");
    expect(await refusal(FILES)).toMatchObject({ kind: "error" });
    rmSync(await statePathOf(root));
    expect(await refusal(FILES)).toMatchObject({ kind: "error", message: expect.stringContaining("reads its contract from the TaskGraph") });
  });

  it("is started by the command status prints, and leaves every other kind its own start", async () => {
    const root = await project();
    const unused = (): never => { throw new Error("an unannounced parent probes no route"); };
    const rolesOf = async (run: string, input: unknown) => {
      const printed: string[] = [];
      const emission: Emission = {
        environment: resolveEmissionEnvironment({ env: {}, bindingDir: join(root, "runs") }),
        routeGateFacts: unused, probe: unused, reviewRequestExpanders: new Set(), observeTree: EMPTY_TREE,
        output: { stdout: (text) => { printed.push(text); }, stderr: () => {} },
      };
      await inDirectory(root, () =>
        orchestrationHandler(() => emission)(JSON.stringify(input), ["start", "standalone-review", "--runs-root", join(root, "runs"), "--run", run]));
      return (JSON.parse(printed.join("")) as { requests: Requests }).requests.map(({ authority }) => authority.role);
    };
    expect(await rolesOf("contract-1", START)).toEqual([...CONTRACT_REVIEWERS]);
    expect(await rolesOf("code-1", { ...START, kind: "code", files: ["README.md"] })).toContain("code-reviewer");
  });

  it("never goes out without the contract its reviewers judge", async () => {
    const root = await project();
    await inDirectory(root, async () => {
      expect(() => standalonePackets("contract-1", classifyScope("contract", FILES, new Set(), 0), FILES, deriveChangedPaths().authority, REVIEWER_PROTOCOL_V6))
        .toThrow("a review of this kind needs the lens its start prepares");
    });
  });

  it("leaves the inputs of the other kinds to their own parsers", () => {
    expect(parseStandaloneStartInput({ kind: "fix", files: null, dryRun: false }))
      .toMatchObject({ ok: false, message: expect.stringContaining("a Fix Review's input is exactly kind \"fix\"") });
    expect(parseStandaloneStartInput({ kind: "deep", files: null, dryRun: false })).toEqual({ ok: false, message: "standalone-review kind is invalid" });
    for (const files of [null, ["plan.md", "other.md"]]) {
      expect(parseStandaloneStartInput({ kind: "plan-design", files, dryRun: false })).toMatchObject({ ok: false, message: expect.stringContaining("requires files to name exactly") });
    }
    expect(parseStandaloneStartInput({ kind: "plan-design", files: ["plan.md"], dryRun: false })).toMatchObject({ ok: true });
    expect(parseStandaloneStartInput({ kind: "code", files: null, dryRun: false })).toEqual({ ok: true, value: { kind: "code", files: null, dryRun: false } });
  });

  it("never takes its files from the change", () => {
    for (const input of [{ ...START, files: null }, { ...START, files: [] }, { ...START, files: [""] }, { ...START, files: "src/a.ts" },
      { ...START, dryRun: "no" }, { kind: "contract", files: FILES }, { ...START, extra: 1 }]) {
      expect(parseStandaloneStartInput(input)).toEqual({ ok: false,
        message: "a contract review's input is exactly kind \"contract\", files naming one Acceptance Contract's files, and dryRun" });
    }
    expect(parseStandaloneStartInput(START)).toEqual({ ok: true, value: START });
  });
});
