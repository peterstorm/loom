/**
 * A branch reviewed and fixed through the orchestration helper itself
 * (loom#425): real Git and real Run Directories, with reviewers and panel
 * scripted through the engine's own capture seam.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import { z } from "zod";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { sha256Bytes } from "../../src/core/digest";
import { isRecord } from "../../src/core/plain-record";
import { REVIEWER_PAYLOAD_EXAMPLE_V2 } from "../../src/core/reviewer-contract";
import { standaloneOriginReference } from "../../src/core/standalone-finding-origin";
import type { StandalonePublicationReference } from "../../src/core/standalone-lineage-contract";
import { STANDALONE_FROZEN_DIFF_SECTION } from "../../src/core/standalone-read-coverage";
import { createBranchReviewHandler } from "../../src/handlers/helpers/branch-review";
import { orchestrationHandler, type Emission } from "../../src/handlers/helpers/orchestration";
import { readStandaloneDispositionSource } from "../../src/handlers/helpers/programs/standalone-disposition";
import { observeRepositoryTree } from "../../src/orchestration/batch-tree-store";
import { openRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import { resolveEmissionEnvironment } from "../../src/utils/emission-environment";
import { canonicalTempDir } from "./canonical-temp-dir";
import { standalonePayload } from "./cited-review";
import { committedRepository, git, headOf, ignoredRunsRoot, write } from "./git-repository";
import { value } from "./parse-result";
import { disposeFixturePiSessions, withFixturePiSession as inDirectory } from "./pi-session";
import { captureReviewedTranscript } from "./read-coverage";

/** What the suites read of an action the helper prints; an authority is the engine's own, told by its id. */
const ACTION = z.looseObject({
  kind: z.string(),
  requests: z.array(z.looseObject({
    authority: z.custom<AgentRequestAuthority>((raw) => isRecord(raw) && typeof raw.requestId === "string"),
  })).default([]),
});
const FROZEN_DIFF = z.looseObject({ files: z.array(z.looseObject({ path: z.string(), kind: z.string() })) });
const PANEL_CONTEXT = z.looseObject({ lens: z.string(), findings: z.array(z.looseObject({ id: z.string() })) });
export type Scripted = Readonly<{ severity: "critical" | "advisory"; file: string; line: number; claim: string }>;

const temporary: string[] = [];
export const temp = (prefix: string): string => { const path = canonicalTempDir(prefix); temporary.push(path); return path; };

/** Give each test of the suite a ledger of its own, and remove what it made. */
export function useBranchReviews(): void {
  const saved = process.env.LOOM_BRANCH_REVIEW_DIR;
  beforeEach(() => { process.env.LOOM_BRANCH_REVIEW_DIR = join(temp("loom-branch-ledger-"), "reviews"); });
  afterEach(() => {
    disposeFixturePiSessions();
    for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
    if (saved === undefined) delete process.env.LOOM_BRANCH_REVIEW_DIR;
    else process.env.LOOM_BRANCH_REVIEW_DIR = saved;
  });
}

export const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"] as const;
export const commit = (root: string, message: string): void => { git(root, ["add", "-A"]); git(root, [...IDENTITY, "commit", "-qm", message]); };

/** `main` holds two files; the branch `feature` changes one and adds another. */
export function branch(): string {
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

/** How the helper prints in `root`, under no announced harness, and what it printed so far. */
export function emissionIn(root: string) {
  const printed: string[] = [];
  const said: string[] = [];
  const unused = (): never => { throw new Error("an unannounced parent probes no route"); };
  const emission: Emission = {
    environment: resolveEmissionEnvironment({ env: {}, bindingDir: join(root, "runs") }),
    routeGateFacts: unused, probe: unused, reviewRequestExpanders: new Set(), observeTree: observeRepositoryTree,
    output: { stdout: (text) => { printed.push(text); }, stderr: (text) => { said.push(text); } },
  };
  return { emission, said: () => said.join(""), action: () => printed.length === 0 ? null : ACTION.parse(JSON.parse(printed.join(""))) };
}

/** One orchestration helper call in `root`: its result, the action it printed, and what it said on stderr. */
export async function orchestrate(root: string, args: readonly string[], input: unknown = "") {
  const { emission, said, action } = emissionIn(root);
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  const result = await inDirectory(root, async () => orchestrationHandler(() => emission)(stdin, [...args]));
  return { result, said: said(), action: action() };
}

export const at = (root: string, run: string): readonly string[] => ["--runs-root", join(root, "runs"), "--run", run];
export const start = (root: string, run: string, input: unknown) => orchestrate(root, ["start", "standalone-review", ...at(root, run)], input);

export const scopeOf = (handle: RunDirHandle): readonly string[] =>
  (value(handle.readProgramRegistration()) as { authority: { scope: string[] } }).authority.scope;

/** Each file of the diff a review's first reviewer had to read, and how it was shown. */
export function diffOf({ handle, requests }: Awaited<ReturnType<typeof review>>): readonly (readonly [string, string])[] {
  const packet = value(handle.readContext(requests[0]?.authority.contextDigest ?? ""));
  const section = packet.fixedContext.find(({ label }) => label === STANDALONE_FROZEN_DIFF_SECTION);
  const diff = FROZEN_DIFF.parse(JSON.parse(Buffer.from(section?.bytes ?? []).toString()));
  return diff.files.map(({ path, kind }) => [path, kind]);
}

function publicationOf(root: string, run: string): StandalonePublicationReference {
  const locator = join(root, "runs", run);
  return { locator, runId: run, resultDigest: sha256Bytes(readFileSync(join(locator, "result.json"))) };
}

/** Drive one review to done: its first reviewer reports `findings`, and the panel gives every critical `verdict`. */
export async function review(root: string, run: string, input: unknown, findings: readonly Scripted[] = [], verdict: "upheld" | "refuted" = "upheld") {
  const started = await start(root, run, input);
  if (started.action?.kind !== "spawn-batch") throw new Error(JSON.stringify(started));
  const handle = value(openRunDirectory(join(root, "runs"), run));
  const capture = async (authority: AgentRequestAuthority, payload: string) =>
    value(await captureReviewedTranscript(handle, authority, [...Buffer.from(payload)]));
  const [example] = REVIEWER_PAYLOAD_EXAMPLE_V2.findings;
  const drafts = findings.map((finding) => finding.severity === "critical" ? { ...example, ...finding } : { ...finding, reason: "Scripted." });
  for (const [index, { authority }] of started.action.requests.entries()) {
    await capture(authority, standalonePayload(index === 0 ? drafts : []));
  }
  let next = await orchestrate(root, ["resume", ...at(root, run)]);
  if (next.action?.kind === "spawn-batch") {
    for (const { authority } of next.action.requests) {
      const section = value(handle.readContext(authority.contextDigest)).fixedContext[0];
      const context = PANEL_CONTEXT.parse(JSON.parse(Buffer.from(section?.bytes ?? []).toString()));
      await capture(authority, JSON.stringify({ criterion: context.lens,
        verdicts: context.findings.map(({ id }) => ({ finding_id: id, verdict, reasoning: `Judged through ${context.lens}.` })) }));
    }
    next = await orchestrate(root, ["resume", ...at(root, run)]);
  }
  expect(next.action?.kind, JSON.stringify(next)).toBe("done");
  return { handle, requests: started.action.requests, said: next.said, publication: publicationOf(root, run) };
}

export const FULL = { kind: "code", files: null, dryRun: false } as const;
export const fixReview = (...since: readonly StandalonePublicationReference[]) => ({ kind: "fix", files: null, dryRun: false, since });

export async function ask(root: string) {
  const written: string[] = [];
  const result = await createBranchReviewHandler({ cwd: () => root, write: (text) => { written.push(text); } })("", []);
  return { kind: result.kind, text: "message" in result ? String(result.message) : written.join("") };
}

/** Start a disposition from `cwd`: every advisory of `source` deferred. */
export async function disposeFrom(cwd: string, location: readonly string[], source: StandalonePublicationReference, round: unknown) {
  const { inventory } = value(await readStandaloneDispositionSource(source));
  const entries = inventory.filter((row) => ("draft" in row.finding ? row.finding.draft.severity : row.finding.severity) === "advisory")
    .map((row) => ({ origin: standaloneOriginReference(row.origin), decision: "deferred", reason: "Polish.", instruction: null }));
  return orchestrate(cwd, ["start", "standalone-disposition", ...location], {
    source, previous: null, record: { schemaVersion: 2, source, provenance: "DECLARED", revision: { kind: "initial" }, round, entries },
  });
}

/** Amend the last commit and have Git forget the one it replaced. */
export const amendAndPrune = (root: string): void => {
  write(root, "src/refund.ts", "export const refund = () => 9;\n");
  git(root, ["add", "-A"]);
  git(root, [...IDENTITY, "commit", "-q", "--amend", "-m", "amended"]);
  git(root, ["reflog", "expire", "--expire=now", "--all"]);
  git(root, ["gc", "-q", "--prune=now"]);
};
export { headOf };

/** About `units` of diff, in lines a page holds whole. */
export const large = (units: number, of: string): string => `// ${of.repeat(97)}\n`.repeat(units / 102);
/** The start inputs of the split full review an answer prints. */
export const inputs = (text: string): readonly unknown[] => text.split("\n").filter((line) => line.startsWith("start standalone-review with "))
  .map((line) => JSON.parse(line.slice(line.indexOf("{"))));
export const all = (...files: readonly string[]) => ({ kind: "all", files, dryRun: false });

export const LOST_ROW: Scripted = { severity: "critical", file: "src/pay.ts", line: 1, claim: "pay loses a row" };
