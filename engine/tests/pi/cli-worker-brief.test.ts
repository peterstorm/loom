/**
 * What a CLI worker is given to judge an issued request. The packets here are the ones the real security
 * verification program issues.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliWorkerBriefText, deliverCliWorkerBrief, type CliWorkerBrief } from "../../../pi/cli-worker-brief";
import { cliRequestOf } from "../../src/core/cli-worker-request";
import { expandReviewRequest } from "../../src/handlers/helpers/programs/review-request";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { committedRepository, headOf } from "../fixtures/git-repository";
import { SQLI, huntedRun, isolateSubagentDir, removeRuns } from "../handlers/security-audit-harness";
import { startVerification, verificationPlan } from "../handlers/security-verification-harness";

const ISSUED = `LOOM_REQUEST_ID: request:${"a".repeat(64)}\nLOOM_CONTEXT_DIGEST: ${"b".repeat(64)}\nLOOM_CONTEXT_PATH: /run/contexts/${"b".repeat(64)}.json\n`;

/** The audited repository, which the worker sees. */
let repository: string;

/** Deliver as a runner does: the identity the request rule read from the same task. */
const deliver = (folder: string, task: string, cwd = repository, copy: string | null = null): CliWorkerBrief => {
  const request = cliRequestOf({ agent: "security-verifier-agent", tools: null, task }, null);
  if (request.kind !== "issued") throw new Error(`not an issued request: ${JSON.stringify(request)}`);
  return deliverCliWorkerBrief(folder, { cwd, copy }, task, request.identity);
};

describe("delivering the brief", () => {
  let worktree: string;
  beforeEach(() => {
    worktree = canonicalTempDir("loom-agy-brief-");
    repository = canonicalTempDir("loom-audited-");
    committedRepository(repository, { "src/api/login.ts": "export {};\n" });
    isolateSubagentDir();
  });
  afterEach(() => {
    for (const folder of [worktree, repository]) rmSync(folder, { recursive: true, force: true });
    delete process.env.LOOM_SUBAGENT_DIR;
    removeRuns();
  });

  const issuedTask = async (): Promise<string> => {
    const plan = await verificationPlan(await huntedRun({ units: 1, audited: { repo: repository, source: headOf(repository) } }));
    if (plan === null) throw new Error("the audit owes no verification run");
    // The run prints a marker; the spawn boundary expands it to the task the worker receives.
    const { task } = (await startVerification(plan)).requests![0]!;
    const run = { runsRoot: plan.runsRoot, runDirectory: join(plan.runsRoot, plan.run) };
    const expanded = await expandReviewRequest({ task, agent: "security-verifier-agent", harness: "pi",
      explicit: { ok: true, value: run }, bindings: () => ({ ok: true, value: [] }) });
    if (expanded.kind !== "expanded") throw new Error(`the task was not expanded: ${JSON.stringify(expanded)}`);
    return expanded.task;
  };
  const packetPathOf = (task: string): string => /^LOOM_CONTEXT_PATH: (.+)$/m.exec(task)![1]!;

  it("copies the packet and every section into the folder, and the prompt names each copy", async () => {
    const task = await issuedTask();
    const brief = deliver(worktree, task);
    expect(readFileSync(brief.packetPath)).toEqual(readFileSync(packetPathOf(task)));
    expect(brief.sections.length).toBeGreaterThan(0);
    const text = cliWorkerBriefText(brief);
    const runBlobs = join(dirname(dirname(packetPathOf(task))), "blobs");
    for (const path of [brief.packetPath, ...brief.sections.map((section) => section.path)]) {
      expect(path.startsWith(`${worktree}/`)).toBe(true);
      expect(text).toContain(path);
    }
    // The layout is the run directory's, so a role that finds a section by its digest still does.
    for (const { path } of brief.sections) expect(readFileSync(path)).toEqual(readFileSync(join(runBlobs, basename(path))));
    const judged = brief.sections.find(({ label }) => label === "security-verification-brief");
    expect(readFileSync(judged!.path, "utf8")).toContain(SQLI);
  });

  it("throws rather than run a worker without its brief", async () => {
    const task = await issuedTask();
    expect(() => deliver(worktree, ISSUED)).toThrow(/Cannot give the worker its brief: .*unreadable/);
    expect(() => deliver(worktree, task.replace(/^LOOM_CONTEXT_DIGEST.*$/m, ""))).toThrow("incomplete or contradictory");
    expect(() => deliver(worktree, task.replace(/^LOOM_CONTEXT_PATH.*$/m, ""))).toThrow("LOOM_CONTEXT_PATH marker is absent");
    expect(existsSync(join(worktree, "contexts"))).toBe(false);
  });

  it("refuses a brief about source the worker would not see, which it could only call unproven", async () => {
    const task = await issuedTask();
    mkdirSync(join(repository, "deep"));
    expect(deliver(worktree, task, join(repository, "deep")).sections.length).toBeGreaterThan(0);

    const elsewhere = canonicalTempDir("loom-elsewhere-");
    const folder = canonicalTempDir("loom-agy-brief-");
    try {
      expect(() => deliver(folder, task, elsewhere)).toThrow(/Cannot give the worker its brief: cannot resolve repository root/);
      committedRepository(elsewhere, { "a.ts": "export {};\n" });
      expect(() => deliver(folder, task, elsewhere)).toThrow(`the audit is about ${repository}, and this worker sees only ${elsewhere}`);
      writeFileSync(join(repository, "src/api/login.ts"), "export const later = 1;\n");
      // The verifier reads the files as they are, so an edit counts before it is committed as well as after.
      const changed = /the audit is about commit [0-9a-f]{40}, and 1 files in .* differ from it, such as src\/api\/login\.ts/;
      expect(() => deliver(folder, task)).toThrow(changed);
      committedRepository(repository, {}, "moved on");
      expect(() => deliver(folder, task)).toThrow(changed);
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      for (const each of [elsewhere, folder]) rmSync(each, { recursive: true, force: true });
    }
  });

  it("refuses a brief about a file that is kept out of the worker's copy", async () => {
    const task = await issuedTask();
    const [bare, whole] = [canonicalTempDir("loom-agy-copy-"), canonicalTempDir("loom-agy-copy-")];
    try {
      expect(() => deliver(worktree, task, repository, bare)).toThrow(/Cannot give the worker its brief: it is about src\/.*, which this worker is not shown/);
      committedRepository(whole, { "src/api/login.ts": "export {};\n" });
      expect(deliver(worktree, task, repository, whole).sections.length).toBeGreaterThan(0);
    } finally {
      for (const each of [bare, whole]) rmSync(each, { recursive: true, force: true });
    }
  });

  it("refuses a packet that is not the one the task's digest names", async () => {
    const task = await issuedTask();
    const other = "c".repeat(64);
    const forged = join(worktree, "contexts", `${other}.json`);
    mkdirSync(dirname(forged));
    mkdirSync(join(worktree, "blobs"));
    writeFileSync(forged, readFileSync(packetPathOf(task)));
    const digest = basename(packetPathOf(task), ".json");
    expect(() => deliver(worktree, task.replaceAll(packetPathOf(task), forged).replaceAll(digest, other))).toThrow("Cannot give the worker its brief");
  });

  it("never takes a directory already in the repository for the brief", async () => {
    const task = await issuedTask();
    deliver(worktree, task);
    expect(() => deliver(worktree, task)).toThrow("EEXIST");
  });
});
