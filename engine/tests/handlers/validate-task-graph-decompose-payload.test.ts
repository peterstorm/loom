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
import { MISSING_DEPENDS_ON, singleTaskPayload } from "../fixtures/decompose-capture";

let dirs: string[] = [];

afterEach(() => {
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

/** Run the CLI on `stdin`; its result and everything it wrote to stdout. */
async function validate(stdin: string) {
  const written: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    return { result: await handler(stdin, ["--decompose-payload"]), stdout: written.join("") };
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
    expect(compact).toEqual({ result: { kind: "passthrough" }, stdout: `${decomposeReplyOf(payload).digest}\n` });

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
