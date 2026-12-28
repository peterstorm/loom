/**
 * ADR-0213 end to end: the architecture panel's judges are issued by the engine,
 * captured by the harness and written as the verdict files `aggregate` reads.
 *
 * This half drives the façade and Claude Code's native capture hooks. Pi's half,
 * `panel-judging-pi.test.ts`, runs the real extension: it is a file of its own
 * because loading that takes longer than all of these tests.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMISSION_DESCRIPTOR_MARKER } from "../../src/core/issued-emission-capability";
import { CONTEXT_PACKET_MAX_BYTES } from "../../src/orchestration/stored-context-packets";
import { preparePanelJudgingFacadeStart, resumePanelJudgingFacade } from "../../src/handlers/helpers/programs";
import { createRunDirectory } from "../../src/orchestration/run-directory-handle";
import { value } from "../fixtures/parse-result";
import { cliRequestOf } from "../../src/core/cli-worker-request";
import { deliverCliWorkerBrief } from "../../../pi/cli-worker-brief";
import { claudeChildTask, runAt } from "../fixtures/claude-child-task";
import { judgeVerdict, openPanelProject, PANEL_CANDIDATES, PANEL_CRITERIA, PANEL_RUN, verdictFile, type PanelProject } from "../fixtures/panel-run";
import { PACKAGE_CLI } from "./security-audit-harness";
import { deliver, facade, type Action, type SpawnTask } from "./security-verification-harness";

let project: PanelProject["project"];
let panel: PanelProject["panel"];
let close: PanelProject["close"];

beforeEach(() => { ({ project, panel, close } = openPanelProject()); });

afterEach(() => {
  vi.unstubAllEnvs();
  close();
});

const start = (overrides: Partial<Readonly<{ input: unknown; runsRoot: string; run: string }>> = {}) => facade(
  ["start", "architecture-panel", "--runs-root", overrides.runsRoot ?? panel.runsRoot, "--run", overrides.run ?? panel.run],
  JSON.stringify(overrides.input ?? panel.input));
const resume = (run = panel.run) => facade(["resume", "--runs-root", panel.runsRoot, "--run", run]);
const printed = async (call: ReturnType<typeof facade>): Promise<Action> => {
  const { action, error } = await call;
  if (action === null) throw new Error(String(error));
  return action;
};
/** What the child of a printed request is given. */
const childTask = (request: SpawnTask) => claudeChildTask(runAt(panel.runsRoot, panel.run), request);
const packetOf = (task: string): { fixedContext: readonly { label: string; digest: string }[] } =>
  JSON.parse(readFileSync(/^LOOM_CONTEXT_PATH: (.+)$/m.exec(task)![1]!, "utf8"));

describe("judges under a Claude Code parent", () => {
  beforeEach(() => {
    vi.stubEnv("LOOM_SUBAGENT_DIR", join(project, ".git", "bindings"));
    vi.stubEnv("LOOM_ORCHESTRATION_RUNS_ROOT", undefined);
    vi.stubEnv("LOOM_ORCHESTRATION_RUN_DIR", undefined);
  });

  const answer = async (request: SpawnTask, verdict: unknown) => {
    expect(await deliver(panel, request, typeof verdict === "string" ? verdict : JSON.stringify(verdict), "arch-judge-agent")).toEqual({ ok: true });
  };

  it("issues one judge per criterion with the interview and every candidate in its packet", async () => {
    const batch = await printed(start());
    expect(batch.kind).toBe("spawn-batch");
    const requests = batch.requests ?? [];
    expect(requests.map(({ authority: { role, program, attempt, modelProfile } }) => ({ role, program, attempt, modelProfile })))
      .toEqual(PANEL_CRITERIA.map(() => ({ role: "arch-judge-agent", program: "architecture-panel", attempt: 1, modelProfile: "panel-judge" })));
    for (const [index, request] of requests.entries()) {
      const task = await childTask(request);
      expect(task).toContain("rank every candidate in it by the one criterion its brief names");
      expect(task).toContain("\nYour answer is exactly one JSON object of this shape");
      expect(task).not.toContain(EMISSION_DESCRIPTOR_MARKER);
      const { fixedContext } = packetOf(task);
      expect(fixedContext.map(({ label }) => label)).toEqual(["panel-judge-brief", ...PANEL_CANDIDATES]);
      const section = (label: string) =>
        readFileSync(join(panel.runsRoot, panel.run, "blobs", fixedContext.find((each) => each.label === label)!.digest), "utf8");
      expect(JSON.parse(section("panel-judge-brief"))).toMatchObject({ criterion: PANEL_CRITERIA[index], candidates: PANEL_CANDIDATES,
        interview: { primaryAxis: "simplicity" } });
      for (const candidate of PANEL_CANDIDATES) {
        expect(section(candidate)).toBe(readFileSync(join(panel.directory, "candidates", candidate), "utf8"));
      }
    }
    expect((await printed(resume())).requests).toEqual(requests);
  });

  it("writes each admitted verdict where `aggregate` reads it, and ends with their array", async () => {
    const batch = await printed(start());
    // Answered in the opposite order: a verdict's file is its criterion's, not its arrival's.
    for (const [index, request] of [...(batch.requests ?? []).entries()].reverse()) await answer(request, judgeVerdict(PANEL_CRITERIA[index]!));
    const done = await printed(resume());
    expect(done).toMatchObject({ kind: "done", outcome: { slot: { path: "result.json" } } });
    expect(PANEL_CRITERIA.map((_, index) => verdictFile(panel, index + 1))).toMatchObject(PANEL_CRITERIA.map((criterion) => ({ criterion })));
    expect(JSON.parse(readFileSync(join(panel.runsRoot, panel.run, "result.json"), "utf8"))).toEqual(PANEL_CRITERIA.map((_, index) => verdictFile(panel, index + 1)));
    // A judge's prose reaches the finalizer without a brace a template could take for a variable.
    expect(readFileSync(join(panel.directory, "verdicts/verdict-1.json"), "utf8")).toContain("leaks state");
    expect(await printed(resume())).toEqual(done);

    const aggregated = spawnSync("bun", [PACKAGE_CLI, "helper", "panel-contract", "aggregate", "--runs-root", dirname(PANEL_RUN),
      "--manifest", `${PANEL_RUN}/manifest.json`, "--designers", "2"], { cwd: project, encoding: "utf8" });
    expect(aggregated.status, aggregated.stderr).toBe(0);
    expect(JSON.parse(aggregated.stdout)).toMatchObject({ criteria: PANEL_CRITERIA, ranking: [{ candidate: PANEL_CANDIDATES[0] }, { candidate: PANEL_CANDIDATES[1] }] });
  });

  it("retries a refused judge once, alone and told why, then blocks", async () => {
    const [first, ...others] = (await printed(start())).requests ?? [];
    for (const [index, request] of others.entries()) await answer(request, judgeVerdict(PANEL_CRITERIA[index + 1]!));
    await answer(first!, judgeVerdict(PANEL_CRITERIA[0], PANEL_CANDIDATES.slice(1)));
    const retry = await printed(resume());
    expect(retry.requests).toHaveLength(1);
    expect(retry.requests?.[0]).toMatchObject({ authority: { attempt: 2, slotId: first!.authority.slotId } });
    const { task } = retry.requests![0]!;
    expect(task).toContain("Your previous attempt was rejected:");
    expect(task).toContain("\nYour answer is exactly one JSON object of this shape");
    expect(task).toContain(PANEL_CANDIDATES[0]);
    expect(task).toContain("criterion ranking every candidate you were given exactly once.");
    await answer(retry.requests![0]!, "still no JSON");
    expect(await printed(resume())).toMatchObject({ kind: "blocked", diagnostic: { kind: "architecture-panel-blocked",
      message: expect.stringContaining("the judge of 'simplicity' exhausted its retry") } });
    expect(existsSync(join(panel.directory, "verdicts/verdict-1.json"))).toBe(false);
  });

  it.each(["manifest.json", "interview.md", "interview.json"])("stops when %s changed", async (file) => {
    await printed(start());
    const path = join(panel.directory, file);
    writeFileSync(path, `${readFileSync(path, "utf8")}\n`);
    expect(await printed(resume())).toMatchObject({ kind: "blocked", diagnostic: { message:
      `the panel run changed since its judges were issued: ${file}` } });
  });

  it("judges a file changed on purpose in a new run under another id", async () => {
    await printed(start());
    const candidate = join(panel.directory, "candidates", PANEL_CANDIDATES[0]!);
    writeFileSync(candidate, "# A better design\n");
    expect((await start()).error).toContain("already registered under different program authority");
    const again = (await printed(start({ run: "run-1-2" }))).requests ?? [];
    expect(again).toHaveLength(PANEL_CRITERIA.length);
    for (const [index, request] of again.entries()) {
      const moved = { ...panel, run: "run-1-2" };
      expect(await deliver(moved, request, JSON.stringify(judgeVerdict(PANEL_CRITERIA[index]!)), "arch-judge-agent")).toEqual({ ok: true });
    }
    expect(await printed(resume("run-1-2"))).toMatchObject({ kind: "done" });
    expect(verdictFile(panel, 1)).toMatchObject({ criterion: PANEL_CRITERIA[0] });
  });

  it("stops when a file its judges were issued over changed, and goes on when it is as it was", async () => {
    const batch = await printed(start());
    const candidate = join(panel.directory, "candidates", PANEL_CANDIDATES[0]!);
    const issued = readFileSync(candidate);
    writeFileSync(candidate, "# Another design\n");
    expect(await printed(resume())).toMatchObject({ kind: "blocked", diagnostic: { message:
      `the panel run changed since its judges were issued: candidates/${PANEL_CANDIDATES[0]}` } });
    writeFileSync(candidate, issued);
    expect((await printed(resume())).requests).toEqual(batch.requests);
    unlinkSync(candidate);
    expect(await printed(resume())).toMatchObject({ kind: "blocked", diagnostic: { message: expect.stringContaining("panel artifacts") } });
  });

  it("goes on after a drive that stopped between two verdict files", async () => {
    const batch = await printed(start());
    for (const [index, request] of (batch.requests ?? []).entries()) await answer(request, judgeVerdict(PANEL_CRITERIA[index]!));
    const done = await printed(resume());
    unlinkSync(join(panel.directory, "verdicts/verdict-2.json"));
    unlinkSync(join(panel.runsRoot, panel.run, "result.json"));
    // Starting again is driving again: the verdicts this run wrote are no obstacle to it.
    expect(await printed(start())).toEqual(done);
    expect(verdictFile(panel, 2)).toMatchObject({ criterion: PANEL_CRITERIA[1] });
  });

  it("stops on evidence it cannot read, names it, and goes on once it is whole", async () => {
    const batch = await printed(start());
    const [first, second] = batch.requests!;
    const run = join(panel.runsRoot, panel.run);
    const receiptsOf = () => readdirSync(join(run, "artifacts/publications")).map((name) => join(run, "artifacts/publications", name));
    const [batchReceipt] = receiptsOf();
    await answer(first!, judgeVerdict(PANEL_CRITERIA[0]));
    await answer(second!, "no verdict");
    const owed = await printed(resume());
    const [retryReceipt] = receiptsOf().filter((path) => path !== batchReceipt);
    const damaged = async (path: string, damage: () => void) => {
      renameSync(path, join(project, "whole"));
      damage();
      const result = await resume();
      rmSync(path, { recursive: true });
      renameSync(join(project, "whole"), path);
      return result;
    };
    const transcript = (request: SpawnTask) => join(run, "transcripts", request.authority.slotId, "attempt-1.raw");
    for (const [path, error] of [
      [batchReceipt!, "durable publication receipt is invalid JSON"],
      [join(run, "requests", `${second!.authority.slotId}:2.json`), "cannot inspect issued requests safely"],
    ] as const) expect((await damaged(path, () => writeFileSync(path, "{ junk"))).error).toContain(error);
    expect((await damaged(transcript(first!), () => symlinkSync(join(project, "whole"), transcript(first!)))).error).toContain("transcript");
    expect((await damaged(retryReceipt!, () => writeFileSync(retryReceipt!, "{ junk"))).action).toMatchObject({ kind: "blocked",
      diagnostic: { kind: "architecture-panel-blocked", message: expect.stringContaining("durable publication receipt is invalid JSON") } });
    expect(await printed(resume())).toEqual(owed);
  });

  it("reports a registration the render cannot read as the drive's failure", async () => {
    await printed(start());
    const prepared = preparePanelJudgingFacadeStart(panel.input, panel.runsRoot, panel.run);
    if (!prepared.ok) throw new Error(prepared.message);
    const handle = value(createRunDirectory(panel.runsRoot, panel.run));
    expect(await resumePanelJudgingFacade(handle, prepared.value)).toMatchObject({ ok: true, action: { kind: "spawn-batch" } });
    writeFileSync(join(handle.runDirectory, "program.json"), "{ junk");
    expect(await resumePanelJudgingFacade(handle, prepared.value)).toMatchObject({ ok: false, message: expect.stringContaining("registration") });
  });

  it("never overwrites a verdict file that says something else", async () => {
    const batch = await printed(start());
    for (const [index, request] of (batch.requests ?? []).entries()) await answer(request, judgeVerdict(PANEL_CRITERIA[index]!));
    writeFileSync(join(panel.directory, "verdicts/verdict-2.json"), "{}");
    expect((await resume()).error).toContain("already holds a different");
    expect(verdictFile(panel, 2)).toEqual({});
  });

  it("claims no directory for a start it refuses", async () => {
    for (const [refused, why] of [
      [start({ runsRoot: join(project, "elsewhere") }), "the judging of"],
      [start({ input: { ...panel.input, designers: 3 } }), "panel"],
      [start({ input: { ...panel.input, manifest: `${PANEL_RUN}/../run-1/manifest.json` } }), "dot path segments"],
      [start({ input: { schemaVersion: 1 } }), "architecture-panel input.manifest is required"],
    ] as const) expect((await refused).error).toContain(why);
    const at = ["--runs-root", panel.runsRoot, "--run", panel.run];
    expect((await facade(["start", "architecture-panel", ...at], "{ not json")).error).toContain("JSON");
    expect((await facade(["start", "architecture-panel", ...at.slice(2)], JSON.stringify(panel.input))).error)
      .toBe("architecture-panel start requires --runs-root and --run");
    expect(preparePanelJudgingFacadeStart(panel.input, panel.runsRoot, join(panel.runsRoot, "run-1", "deeper")))
      .toEqual({ ok: false, message: `run directory must be a direct child of ${panel.runsRoot}` });
    // Verdicts of an earlier judging, which these judges' would collide with once all had answered.
    writeFileSync(join(panel.directory, "verdicts/verdict-2.json"), "{}");
    expect((await start()).error).toContain("already holds verdict-2.json in verdicts/");
    unlinkSync(join(panel.directory, "verdicts/verdict-2.json"));
    // A candidate no packet can carry.
    const [candidate] = PANEL_CANDIDATES.map((name) => join(panel.directory, "candidates", name));
    const small = readFileSync(candidate!);
    writeFileSync(candidate!, Buffer.alloc(CONTEXT_PACKET_MAX_BYTES + 1, "x"));
    expect((await start()).error).toContain(`cannot read candidates/${PANEL_CANDIDATES[0]} of the panel run: file exceeds`);
    writeFileSync(candidate!, small);
    // A design the manifest does not name: a judge would rank fewer than were made.
    const surplus = join(panel.directory, "candidates", "candidate-performance-first.md");
    writeFileSync(surplus, "# extra\n");
    expect((await start()).error).toContain("the manifest does not name");
    unlinkSync(surplus);
    unlinkSync(join(panel.directory, "candidates", PANEL_CANDIDATES[1]!));
    expect((await start()).error).toContain("panel artifacts");
    expect(readdirSync(panel.runsRoot)).toEqual([]);
  });

  it("refuses a start whose panel run has no judge-runs or no verdicts directory", async () => {
    const withoutDirectory = async (path: string) => {
      renameSync(path, join(project, "moved"));
      const { error } = await start();
      renameSync(join(project, "moved"), path);
      return error;
    };
    expect(await withoutDirectory(panel.runsRoot)).toContain(`cannot resolve run directory ${panel.runsRoot}: `);
    expect(await withoutDirectory(join(panel.directory, "verdicts"))).toContain("cannot list verdict directory");
    expect(readdirSync(panel.runsRoot)).toEqual([]);
  });

  it("runs in no directory a symbolic link stands for", async () => {
    const elsewhere = join(project, "elsewhere");
    mkdirSync(elsewhere);
    renameSync(panel.runsRoot, join(project, "moved"));
    symlinkSync(elsewhere, panel.runsRoot);
    expect((await start()).error).toContain("which no symbolic link may stand for");
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

it("gives a CLI worker the candidates, though they name files that are yet to be written", async () => {
  vi.stubEnv("LOOM_SUBAGENT_DIR", join(project, ".git", "bindings"));
  const task = await childTask((await printed(start())).requests![0]!);
  const request = cliRequestOf({ agent: "arch-judge-agent", tools: ["read", "grep"], task }, null);
  if (request.kind !== "issued") throw new Error(`a judge request must be an issued one: ${JSON.stringify(request)}`);
  const folder = mkdtempSync(join(project, ".git", "worker-"));
  const brief = deliverCliWorkerBrief(folder, { cwd: project, copy: null }, task, request.identity);
  expect(brief.sections.map(({ label }) => label)).toEqual(["panel-judge-brief", ...PANEL_CANDIDATES]);
  expect(readFileSync(brief.sections[1]!.path, "utf8")).toContain("src/not-yet-written.ts:1");
});
