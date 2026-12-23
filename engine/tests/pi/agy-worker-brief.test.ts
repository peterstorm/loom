/**
 * What an agy worker is given to judge an issued request, and which requests
 * that is enough for. The packets here are the ones the real security
 * verification program issues.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyWorkerBriefText, agyWorkerRequestRefusal, deliverAgyWorkerBrief } from "../../../pi/agy-worker-brief";
import { AGENT_CATALOG, type LoomAgentName } from "../../src/core/model-profiles";
import { REFUTATION_VERDICT_SCHEMA_V1 } from "../../src/core/review-panel";
import { VERIFICATION_RESULT_JSON_SCHEMA } from "../../src/core/security-verification";
import { expandReviewRequest } from "../../src/handlers/helpers/programs/review-request";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { SQLI, huntedRun, isolateSubagentDir, removeRuns } from "../handlers/security-audit-harness";
import { startVerification, verificationPlan } from "../handlers/security-verification-harness";

const ISSUED = `LOOM_REQUEST_ID: request:${"a".repeat(64)}\nLOOM_CONTEXT_DIGEST: ${"b".repeat(64)}\nLOOM_CONTEXT_PATH: /run/contexts/${"b".repeat(64)}.json\n`;

describe("which issued requests an agy worker can do", () => {
  it("is exactly those of the two verifier roles", () => {
    const allowed = (Object.keys(AGENT_CATALOG) as LoomAgentName[]).filter((agent) => agyWorkerRequestRefusal(agent, ISSUED) === null);
    expect([...allowed].sort()).toEqual(["review-verifier-agent", "security-verifier-agent"]);
    expect(agyWorkerRequestRefusal("code-reviewer", ISSUED)).toContain("code-reviewer must also prove what it read; use subagent.");
  });

  it("leaves a task with no request to the other gates, and refuses one whose identity is broken", () => {
    expect(agyWorkerRequestRefusal("code-reviewer", "Review the change.")).toBeNull();
    expect(agyWorkerRequestRefusal("review-verifier-agent", ISSUED.split("\n")[0]!)).toContain("incomplete or contradictory");
  });

  it("refuses a panel that reads a predecessor's view", () => {
    expect(agyWorkerRequestRefusal("review-verifier-agent", `${ISSUED}LOOM_CONTEXT_VIEW_PATH: /run/view.txt\n`)).toContain("predecessor");
  });
});

describe("delivering the brief", () => {
  let worktree: string;
  beforeEach(() => {
    worktree = canonicalTempDir("loom-agy-brief-");
    isolateSubagentDir();
  });
  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
    delete process.env.LOOM_SUBAGENT_DIR;
    removeRuns();
  });

  const issuedTask = async (): Promise<string> => {
    const plan = await verificationPlan(await huntedRun({ units: 1 }));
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

  it("copies the packet and every section into the worktree, and the prompt names each copy", async () => {
    const task = await issuedTask();
    const brief = deliverAgyWorkerBrief(worktree, "security-verifier-agent", task);
    if (brief === null) throw new Error("no brief was delivered");
    expect(readFileSync(brief.packetPath)).toEqual(readFileSync(packetPathOf(task)));
    expect(brief.sections.length).toBeGreaterThan(0);
    const text = agyWorkerBriefText(brief);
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

  it("carries the schema of the role's answer, and refuses a role whose request needs more than an answer", async () => {
    const task = await issuedTask();
    expect(() => deliverAgyWorkerBrief(worktree, "code-reviewer", task)).toThrow("code-reviewer does not settle a request with its final answer alone");
    expect(deliverAgyWorkerBrief(worktree, "review-verifier-agent", task)?.answerSchema).toBe(REFUTATION_VERDICT_SCHEMA_V1);
    rmSync(worktree, { recursive: true });
    mkdirSync(worktree);
    expect(deliverAgyWorkerBrief(worktree, "security-verifier-agent", task)?.answerSchema).toBe(VERIFICATION_RESULT_JSON_SCHEMA);
  });

  it("delivers nothing for a task with no request", () => {
    expect(deliverAgyWorkerBrief(worktree, "security-verifier-agent", "Decompose the plan.")).toBeNull();
  });

  it("throws rather than run a worker without its brief", async () => {
    const task = await issuedTask();
    expect(() => deliverAgyWorkerBrief(worktree, "security-verifier-agent", ISSUED)).toThrow(/Cannot give the agy worker its brief: .*unreadable/);
    expect(() => deliverAgyWorkerBrief(worktree, "security-verifier-agent", task.replace(/^LOOM_CONTEXT_DIGEST.*$/m, ""))).toThrow("incomplete or contradictory");
    expect(() => deliverAgyWorkerBrief(worktree, "security-verifier-agent", task.replace(/^LOOM_CONTEXT_PATH.*$/m, ""))).toThrow("LOOM_CONTEXT_PATH marker is absent");
    expect(existsSync(join(worktree, "contexts"))).toBe(false);
  });

  it("refuses a packet that is not the one the task's digest names", async () => {
    const task = await issuedTask();
    const other = "c".repeat(64);
    const forged = join(worktree, "contexts", `${other}.json`);
    mkdirSync(dirname(forged));
    mkdirSync(join(worktree, "blobs"));
    writeFileSync(forged, readFileSync(packetPathOf(task)));
    const digest = basename(packetPathOf(task), ".json");
    expect(() => deliverAgyWorkerBrief(worktree, "security-verifier-agent", task.replaceAll(packetPathOf(task), forged).replaceAll(digest, other))).toThrow("Cannot give the agy worker its brief");
  });

  it("never takes a directory already in the repository for the brief", async () => {
    const task = await issuedTask();
    deliverAgyWorkerBrief(worktree, "security-verifier-agent", task);
    expect(() => deliverAgyWorkerBrief(worktree, "security-verifier-agent", task)).toThrow("EEXIST");
  });
});
