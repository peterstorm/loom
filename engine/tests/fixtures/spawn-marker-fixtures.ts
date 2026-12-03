/**
 * The state a spawn-marker suite expands against, built once for every
 * harness test of `LOOM_IMPLEMENTATION_BRIEF` and `LOOM_REVIEW_REQUEST`:
 *
 * - `stageReviewRequestRun`: a registered Wave run reserving the given
 *   requests, enough for the extraction-only render a Review Request Marker
 *   recomposes (a Refutation Panel verifier's render reads no packet);
 * - `writeWaveTwoGraph`: a protected TaskGraph in Wave 2 of the execute phase
 *   owing T2, whose dependency T1 passed its gate, which arms every Claude
 *   spawn veto and lets T2's brief render.
 */
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AgentRequestAuthority } from "../../src/core/orchestration-contract";
import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { createRunDirectory, type RunDirHandle } from "../../src/orchestration/run-directory-handle";
import type { RunLocation } from "../../src/orchestration/session-run-bindings";
import { satisfiedProof } from "./task-lifecycle";

/** A minimal parsed Wave registration, as the extraction-only render requires. */
export const REVIEW_REQUEST_WAVE_REGISTRATION = Object.freeze({
  schemaVersion: 1 as const,
  kind: "wave-gate" as const,
  input: { wave: 1 },
  taskIds: ["T1"],
  authorityDigest: "b".repeat(64),
});

/** A registered run `runId` under `runsRoot`, reserving `requests`. */
export async function stageReviewRequestRun(
  runsRoot: string,
  runId: string,
  requests: readonly AgentRequestAuthority[],
): Promise<Readonly<{ run: RunLocation; handle: RunDirHandle }>> {
  const created = createRunDirectory(runsRoot, runId);
  if (!created.ok) throw new Error(created.error.message);
  const registered = await created.value.registerProgram(REVIEW_REQUEST_WAVE_REGISTRATION);
  if (!registered.ok) throw new Error(registered.error.message);
  for (const request of requests) {
    const reserved = await created.value.reserveRequest(request);
    if (!reserved.ok) throw new Error(reserved.error.message);
  }
  return { run: { runsRoot, runDirectory: join(runsRoot, runId) }, handle: created.value };
}

/**
 * Write the Wave 2 graph (with the plan the execute phase requires) under
 * `root`, point `LOOM_STATE_PATH` at it and return its path. `planContext` is
 * T2's protected plan context, when given.
 */
export function writeWaveTwoGraph(root: string, planContext?: string): string {
  mkdirSync(join(root, ".claude", "state"), { recursive: true });
  mkdirSync(join(root, ".claude", "plans"), { recursive: true });
  const plan = join(root, ".claude", "plans", "plan.md");
  writeFileSync(plan, "# Plan\n");
  const path = join(root, ".claude", "state", "active_task_graph.json");
  writeFileSync(path, JSON.stringify({
    current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), current_wave: 2, phase_artifacts: {}, skipped_phases: ["plan-alignment"],
    spec_file: null, plan_file: plan, executing_tasks: [],
    wave_gates: {
      "1": { impl_complete: true, tests_passed: true, reviews_complete: true, blocked: false },
      "2": { impl_complete: false, tests_passed: null, reviews_complete: false, blocked: false },
    },
    tasks: [
      {
        id: "T1", description: "Build the seam", agent: "code-implementer-agent", wave: 1, depends_on: [],
        file_list: ["src/seam.ts"], files_modified: ["src/seam.ts"], status: "completed", proof: satisfiedProof(["src/seam.ts"]),
      },
      {
        id: "T2", description: "Use the seam", agent: "code-implementer-agent", wave: 2, depends_on: ["T1"],
        file_list: ["src/use.ts"], status: "pending", ...(planContext === undefined ? {} : { plan_context: planContext }),
      },
    ],
  }));
  process.env.LOOM_STATE_PATH = path;
  return path;
}
