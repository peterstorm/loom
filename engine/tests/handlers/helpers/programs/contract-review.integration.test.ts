/** A contract review end to end (ADR-0170): owed once the contract Task settles, started over exactly its files, and settled by its record. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskGraphPath } from "../../../../src/config";
import { CONTRACT_REVIEW_LENS_SECTION, CONTRACT_REVIEWERS, renderContractReviewLens } from "../../../../src/core/contract-review";
import type { AgentRequestAuthority } from "../../../../src/core/orchestration-contract";
import { observeOwedContractReviews } from "../../../../src/handlers/helpers/programs";
import { keepCompletion } from "../../../../src/handlers/helpers/programs/branch-review-record";
import { parseRegistration, parseStandaloneStartInput } from "../../../../src/handlers/helpers/programs/registration";
import { resumeStandaloneFacade, startStandaloneFacade } from "../../../../src/handlers/helpers/programs/standalone";
import { createRunDirectory } from "../../../../src/orchestration/run-directory-handle";
import { StateManager } from "../../../../src/state-manager";
import { contract, stateFileJson, surface } from "../../../fixtures/contract-status-fixtures";
import { canonicalTempDir } from "../../../fixtures/canonical-temp-dir";
import { git } from "../../../fixtures/git-repository";
import { value } from "../../../fixtures/parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "../../../fixtures/pi-session";
import { captureReviewedTranscript } from "../../../fixtures/read-coverage";
import { taskFixture } from "../../../fixtures/task-lifecycle";

const INGRESS = surface("ingress");
const FILES = [INGRESS.types, INGRESS.acceptance];
const CT1 = contract({ id: "CT-1", surface: INGRESS, anchors: ["AS-001"], freeze: { state: "awaiting-red" } });

const headOf = (root: string): string => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

const roots: string[] = [];
const ledgerBefore = process.env.LOOM_BRANCH_REVIEW_DIR;
afterEach(() => {
  if (ledgerBefore === undefined) delete process.env.LOOM_BRANCH_REVIEW_DIR;
  else process.env.LOOM_BRANCH_REVIEW_DIR = ledgerBefore;
  disposeFixturePiSessions();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const writeState = (root: string, startSha: string) =>
  inDirectory(root, async () => {
    const path = resolve(root, taskGraphPath());
    mkdirSync(dirname(path), { recursive: true });
    const writer = taskFixture({
      id: "T1", description: "T1", agent: "code-implementer-agent", wave: 1, depends_on: [], file_list: FILES,
      spec_anchors: [], spec_contributions: ["AS-001"], new_tests_required: false, status: "implemented", start_sha: startSha,
    });
    const claimant = taskFixture({
      id: "T2", description: "T2", agent: "code-implementer-agent", wave: 2, depends_on: ["T1"], file_list: ["src/ingress.ts"],
      spec_anchors: ["AS-001"], spec_contributions: [], new_tests_required: false,
    });
    writeFileSync(path, stateFileJson([writer, claimant], [CT1]));
  });

/** A repository whose contract Task has written CT-1's files, uncommitted, as a Wave leaves them. */
async function project(): Promise<string> {
  const root = canonicalTempDir("loom-contract-review-");
  roots.push(root);
  process.env.LOOM_BRANCH_REVIEW_DIR = join(root, "ledger");
  mkdirSync(join(root, "runs"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Fixture\n");
  for (const args of [["init", "-q"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@example.invalid"],
    ["add", "README.md"], ["commit", "-qm", "baseline"]]) git(root, args);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `export const written = "${file}";\n`);
  }
  await writeState(root, headOf(root));
  return root;
}

const owed = (root: string) =>
  inDirectory(root, async () => observeOwedContractReviews(StateManager.fromPath(taskGraphPath())!.load(), root));

type Requests = readonly Readonly<{ authority: AgentRequestAuthority }>[];

/** Drive a contract review with no findings to its record. */
async function reviewContract(root: string, run: string) {
  const handle = value(createRunDirectory(join(root, "runs"), run));
  const started = await inDirectory(root, () => startStandaloneFacade(handle, { kind: "contract", files: FILES, dryRun: false }));
  if (!started.ok) throw new Error(started.message);
  const requests = (started.action as { requests: Requests }).requests;
  for (const { authority } of requests) {
    const payload = JSON.stringify({ schemaVersion: 2, kind: "standalone-review", findings: [] });
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(payload)]));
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

  it("does not count a review from before this orchestration was populated", async () => {
    const root = await project();
    await reviewContract(root, "contract-1");
    git(root, ["commit", "-q", "--allow-empty", "-m", "later work"]);
    await writeState(root, headOf(root));
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unreviewed" } }]);
  });

  it("says it cannot tell when the ledger cannot be read", async () => {
    const root = await project();
    await reviewContract(root, "contract-1");
    const record = execFileSync("git", ["ls-files", "--others", "ledger"], { cwd: root, encoding: "utf8" }).trim();
    writeFileSync(join(root, record), readFileSync(join(root, record), "utf8").slice(1));
    expect(await owed(root)).toMatchObject([{ standing: { kind: "unknown", reason: expect.stringContaining("is not JSON") } }]);
  });

  it("starts over nothing but a declared contract's files, and only with a TaskGraph", async () => {
    const root = await project();
    const start = (run: string, files: readonly string[]) =>
      inDirectory(root, () => startStandaloneFacade(value(createRunDirectory(join(root, "runs"), run)), { kind: "contract", files, dryRun: false }));
    expect(await start("partial", [INGRESS.types])).toMatchObject({ ok: false, message: expect.stringContaining("exactly one Acceptance Contract's (CT-1: ") });
    rmSync(await inDirectory(root, async () => resolve(root, taskGraphPath())));
    expect(await start("no-graph", FILES)).toMatchObject({ ok: false, message: expect.stringContaining("reads its contract from the TaskGraph") });
  });

  it("never takes its files from the change", () => {
    expect(parseStandaloneStartInput({ kind: "contract", files: null, dryRun: false }))
      .toEqual({ ok: false, message: "standalone-review kind contract requires files to name exactly one Acceptance Contract's files" });
    expect(parseStandaloneStartInput({ kind: "contract", files: FILES, dryRun: false })).toMatchObject({ ok: true });
  });
});
