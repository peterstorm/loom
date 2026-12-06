/**
 * Test fixture: the decompose agent's stop captured a payload (ADR-0129).
 *
 * populate-task-graph installs only the payload whose digest is the TaskGraph's
 * admitted `decompose_capture`. Population tests that exercise something else
 * state that capture explicitly, through `captureDecomposition` (one payload)
 * or `capturing` (every payload a handler is given), so they still run the
 * real admission and the real digest binding.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { decompositionDigest, type DecomposeCapture } from "../../src/core/decompose-capture";
import { isRecord } from "../../src/core/plain-record";
import type { HookHandler } from "../../src/types";
import { canonicalSpecBeside } from "./spec-index-fixture";

export const CAPTURING_AGENT_ID = "a0decompose";

/** Record `payload` as the admitted capture of the TaskGraph at LOOM_STATE_PATH; a no-op when it already is, or there is no graph. */
export function captureDecomposition(payload: string, statePath = process.env.LOOM_STATE_PATH): void {
  if (statePath === undefined || !existsSync(statePath)) return;
  let value: unknown;
  let state: unknown;
  try {
    value = JSON.parse(payload);
    state = JSON.parse(readFileSync(statePath, "utf-8"));
  } catch {
    return;
  }
  if (!isRecord(state)) return;
  const capture = admittedCaptureOf(value);
  if (JSON.stringify(state.decompose_capture) === JSON.stringify(capture)) return;
  writeFileSync(statePath, JSON.stringify({ ...state, decompose_capture: capture }));
}

/** The admitted capture record of a payload value. */
export const admittedCaptureOf = (payload: unknown): DecomposeCapture =>
  ({ kind: "admitted", payloadSha256: decompositionDigest(payload), agentId: CAPTURING_AGENT_ID, attempt: 1 });

/**
 * A one-Task decompose payload over the canonical specification written beside
 * `plan`: T1 completes every Requirement it defines and answers every field but
 * `depends_on`, which `taskFields` answers (or, left out, stays omitted).
 */
export function singleTaskPayload(plan: string, taskFields: Readonly<Record<string, unknown>> = { depends_on: [] }) {
  return {
    spec_trace_version: 2, plan_title: "t", spec_file: canonicalSpecBeside(plan), plan_file: plan,
    tasks: [{
      id: "T1", description: "implement", agent: "code-implementer-agent", wave: 1,
      spec_anchors: ["FR-001", "FR-002", "AS-001", "AS-002"], spec_contributions: [],
      verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
      plan_context: "", file_list: ["src/t1.ts"], judged_paths: [], plan_obligations: [], pinning_waivers: [],
      ...taskFields,
    }],
  };
}

/** The one defect of `singleTaskPayload(plan, {})`: its T1 omits depends_on. */
export const MISSING_DEPENDS_ON = "Task T1: missing required 'depends_on' (use [] when the Task depends on none)";

/** A Claude transcript whose final turn is one assistant message saying `text`. */
export const finalAssistantText = (text: string): string =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

/** `handler`, with each payload captured first, as the decompose agent's stop would have. */
export const capturing = (handler: HookHandler): HookHandler => (stdin, args) => {
  captureDecomposition(stdin);
  return handler(stdin, args);
};
