/**
 * A Wave 1 TaskGraph frozen under the pre-I6 default manifest, before the
 * Test-File Classification: what a scoped reopening (tests or comments only)
 * refuses as unclassified, and what a Distill Task sits beside in its suites.
 */

import { preI6DefaultVerificationManifest } from "../../src/core/verification-manifest";
import { newWaveGate } from "../../src/core/wave-gate-model";
import type { Task, TaskGraph } from "../../src/types";
import { protectedGraphFixture, siblingTaskFixture } from "./task-lifecycle";

export const preI6Graph = (tasks: readonly Task[]): TaskGraph => protectedGraphFixture({
  spec_trace_version: 2, current_phase: "execute", verification_manifest: preI6DefaultVerificationManifest(), phase_artifacts: {}, skipped_phases: [],
  spec_file: null, plan_file: null, current_wave: 1, executing_tasks: [], tasks, wave_gates: { "1": newWaveGate() },
});

/** An implemented, reviewed Wave 1 Task of a pre-I6 graph. */
export const preI6Implemented = (id: string): Task =>
  siblingTaskFixture({ id, wave: 1, status: "implemented", spec_anchors: [], spec_contributions: [], review_status: "passed" });
