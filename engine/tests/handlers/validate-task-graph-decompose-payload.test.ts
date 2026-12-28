/**
 * `validate-task-graph --decompose-payload` is a read-only shell over the one
 * decompose admission (ADR-0129): it judges a payload against the run's
 * TaskGraph exactly as the decompose stop and population do, and prints the
 * digest the stop would capture, so no caller computes that digest itself.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import handler from "../../src/handlers/helpers/validate-task-graph";
import { decomposeReplyOf } from "../../src/core/decompose-capture";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import type { TaskGraph } from "../../src/types";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { collectingRunnerSource, RUNNER_REPORT } from "../fixtures/collecting-runner";
import { MISSING_DEPENDS_ON, singleTaskPayload } from "../fixtures/decompose-capture";
import { graphOfUnknownProject, recordPlanAs, repositoryElsewhere, unknownProjectOf } from "../fixtures/graph-project";

let dirs: string[] = [];
const originalCwd = process.cwd();

afterEach(() => {
  process.chdir(originalCwd);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  delete process.env.LOOM_STATE_PATH;
  delete process.env.CLAUDE_PROJECT_DIR;
});

/** A Git repository with a decompose-phase TaskGraph over a model-free plan. */
function repository() {
  const dir = canonicalTempDir("loom-validate-decompose-");
  dirs.push(dir);
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
  const plan = join(dir, "plan.md");
  writeFileSync(plan, "# Plan\n\nNo models.\n");
  const statePath = join(dir, ".claude", "state", "active_task_graph.json");
  mkdirSync(dirname(statePath), { recursive: true });
  const graph: TaskGraph = {
    current_phase: "decompose", verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
    spec_file: null, plan_file: plan, tasks: [], wave_gates: {},
  };
  writeFileSync(statePath, JSON.stringify(graph));
  process.env.LOOM_STATE_PATH = statePath;
  process.env.CLAUDE_PROJECT_DIR = dir;
  return { dir, plan, statePath };
}

/** Run the CLI on `stdin`; its result and everything it wrote. */
async function validate(stdin: string) {
  const written: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const said: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    said.push(String(chunk));
    return true;
  });
  try {
    return { result: await handler(stdin, ["--decompose-payload"]), stdout: written.join(""), stderr: said.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("validate-task-graph --decompose-payload", () => {
  it("prints the digest the decompose stop captures, whatever the payload's whitespace or key order", async () => {
    const { plan, statePath } = repository();
    const payload = singleTaskPayload(plan);
    const before = readFileSync(statePath, "utf-8");

    const compact = await validate(JSON.stringify(payload));
    expect(compact).toEqual({ result: { kind: "passthrough" }, stdout: `${decomposeReplyOf(payload).digest}\n`, stderr: expect.stringContaining("Decompose payload admitted") });
    expect(compact.stderr).not.toContain("Test collection:");

    const reordered = JSON.stringify(Object.fromEntries(Object.entries(payload).reverse()), null, 2);
    expect((await validate(reordered)).stdout).toBe(compact.stdout);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });

  it("refuses a defective payload with every defect, printing no digest", async () => {
    const { plan } = repository();
    const { result, stdout } = await validate(JSON.stringify(singleTaskPayload(plan, {})));
    expect(result).toEqual({ kind: "error", message: `Decompose admission refused (1 defect):\n  - ${MISSING_DEPENDS_ON}` });
    expect(stdout).toBe("");
  });

  it("asks the project's own runner about the declared test files: refuses an uncollected one, and says when it cannot tell (ADR-0175)", async () => {
    const { dir, plan } = repository();
    const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
    write(".loom/verification-manifest.json", JSON.stringify({
      schemaVersion: 2, kind: "loom-verification-manifest", checks: [], taskMutationCheck: "off",
      affectedRunner: { executable: "node", args: ["runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000, report: { kind: "required-file", path: RUNNER_REPORT } },
    }));
    write(".gitignore", ".loom/completion-reports/\n.claude/state/\n");
    write("runner.mjs", collectingRunnerSource());
    write("collect.json", '["apps/"]');
    write("apps/existing.test.ts", "export {};\n");
    const commit = () => {
      execFileSync("git", ["add", "--all"], { cwd: dir });
      execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--message", "base"], { cwd: dir });
    };
    commit();
    const declaring = (test: string) => JSON.stringify(singleTaskPayload(plan, {
      depends_on: [], file_list: ["src/t1.ts", test], verification_policy: { regression: { kind: "required" }, new_tests: { kind: "required" } },
    }));

    const refused = await validate(declaring("lib/t1.test.ts"));
    expect(refused.result).toMatchObject({ kind: "error", message: expect.stringContaining("Task T1 (Wave 1) declares the test file `lib/t1.test.ts`") });
    expect(refused.stdout).toBe("");
    expect((await validate(declaring("apps/t1.test.ts"))).result).toEqual({ kind: "passthrough" });

    write("no-report", "");
    commit();
    const untold = await validate(declaring("lib/t1.test.ts"));
    expect(untold.result).toEqual({ kind: "passthrough" });
    expect(untold.stderr).toContain("Test collection: Loom could not tell whether the affectedRunner collects `lib/t1.test.ts`: the runner wrote no report (exit 1).\n");
  });

  it("admits against the graph's project's plan, manifest and files when run in another repository with files at the same paths (loom#484)", async () => {
    const { plan, statePath } = repository();
    recordPlanAs(statePath, "plan.md");
    const payload = { ...singleTaskPayload(plan), plan_file: "plan.md" };
    const elsewhere = repositoryElsewhere("plan.md");
    dirs.push(elsewhere);
    process.chdir(elsewhere);
    process.env.CLAUDE_PROJECT_DIR = elsewhere;

    expect(await validate(JSON.stringify(payload))).toMatchObject({ result: { kind: "passthrough" }, stdout: `${decomposeReplyOf(payload).digest}\n` });
  });

  it("refuses, naming the cause, when the project's manifest cannot be frozen", async () => {
    const { dir, plan } = repository();
    mkdirSync(join(dir, ".loom"));
    writeFileSync(join(dir, ".loom", "verification-manifest.json"), "{not-json");
    expect(await validate(JSON.stringify(singleTaskPayload(plan)))).toMatchObject({
      result: {
        kind: "error",
        message: expect.stringContaining("validate-task-graph --decompose-payload: Verification manifest authority unavailable: "),
      },
      stdout: "",
    });
  });

  it("refuses, naming the cause, when the graph's project cannot be known (loom#484)", async () => {
    const { plan, statePath } = repository();
    const unknown = graphOfUnknownProject(JSON.parse(readFileSync(statePath, "utf-8")));
    dirs.push(unknown.dir);
    process.env.LOOM_STATE_PATH = unknown.statePath;

    expect(await validate(JSON.stringify(singleTaskPayload(plan)))).toMatchObject({
      result: {
        kind: "error",
        message: expect.stringContaining(`validate-task-graph --decompose-payload: Decompose admission unavailable: ${unknownProjectOf(unknown.statePath)}`),
      },
      stdout: "",
    });
  });

  it("refuses without a TaskGraph to admit the payload against, naming where it looked", async () => {
    const dir = canonicalTempDir("loom-validate-decompose-absent-");
    dirs.push(dir);
    const statePath = join(dir, "active_task_graph.json");
    process.env.LOOM_STATE_PATH = statePath;
    const { result, stdout } = await validate(JSON.stringify(singleTaskPayload(join(dir, "plan.md"))));
    expect(result).toEqual({
      kind: "error",
      message: `validate-task-graph --decompose-payload: a payload is admitted against the run's TaskGraph, and there is none at ${statePath}`,
    });
    expect(stdout).toBe("");
  });
});
