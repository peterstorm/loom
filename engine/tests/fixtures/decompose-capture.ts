/**
 * Test fixture: the decompose agent's stop captured a payload (ADR-0129).
 *
 * populate-task-graph installs only the payload whose digest is the TaskGraph's
 * admitted `decompose_capture`. Population tests that exercise something else
 * state that capture explicitly, through `captureDecomposition` (one payload)
 * or `capturing` (every payload a handler is given), so they still run the
 * real admission and the real digest binding. Both throw when they cannot
 * capture, so a test never runs against a capture it believes it made.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { decomposeReplyFrom, parseDecomposeAgentId, type DecomposeAgentId, type DecomposeCapture } from "../../src/core/decompose-capture";
import type { JsonValue } from "../../src/core/review-packet";
import type { DecomposeInput, DecomposeParse } from "../../src/core/decompose-payload";
import { DEFAULT_TEST_FILE_SUFFIXES } from "../../src/core/test-file-classification";
import { parseDecomposition } from "../../src/handlers/helpers/decompose-admission";
import { isRecord } from "../../src/core/plain-record";
import type { HookHandler } from "../../src/types";
import { canonicalSpecBeside } from "./spec-index-fixture";

/** A decompose agent id, parsed as the harness boundary parses one; throws on a malformed id. */
export function decomposeAgentId(raw: string): DecomposeAgentId {
  const id = parseDecomposeAgentId(raw);
  if (!id.ok) throw new Error(`fixture: ${id.error}`);
  return id.value;
}

export const CAPTURING_AGENT_ID = decomposeAgentId("a0decompose");

/**
 * The decompose answers beyond the authored Task fields, each answered none:
 * the five population checks but does not store (it judges no path, answers
 * no plan obligation, waives no pinning test, removes no symbol, reshapes no
 * type), and the two it would store, `deleted_files` and `may_change_files`,
 * when it deletes no file and every file it declares must change.
 */
export const NO_OBLIGATIONS = Object.freeze({ judged_paths: [], plan_obligations: [], pinning_waivers: [], removed_symbols: [], reshaped_types: [], deleted_files: [], may_change_files: [] });

/**
 * A payload value parsed as decompose admission parses it (every field, then
 * the roster rules), under the engine-default test-file suffixes; throws when
 * the value is not JSON data.
 */
export function parsedDecomposition(payload: unknown): DecomposeParse<DecomposeInput> {
  const reply = decomposeReplyFrom(payload);
  if (!reply.ok) throw new Error(`fixture: the payload is not JSON data: ${reply.error}`);
  return parseDecomposition(reply.value, { testFileSuffixes: DEFAULT_TEST_FILE_SUFFIXES });
}

/** The admitted capture record of a payload value. */
export function admittedCaptureOf(payload: unknown): DecomposeCapture {
  const reply = decomposeReplyFrom(payload);
  if (!reply.ok) throw new Error(`fixture: the payload is not JSON data: ${reply.error}`);
  return { kind: "admitted", payloadSha256: reply.value.digest, agentId: CAPTURING_AGENT_ID, attempt: 1 };
}

/**
 * Record `payload` as the admitted capture of the TaskGraph at `statePath`
 * (LOOM_STATE_PATH by default). Throws when there is no graph to record it in,
 * or when the payload or the graph is not JSON.
 */
export function captureDecomposition(payload: string, statePath = process.env.LOOM_STATE_PATH): void {
  if (statePath === undefined) throw new Error("fixture: captureDecomposition needs a TaskGraph path (LOOM_STATE_PATH is unset)");
  const state: unknown = JSON.parse(readFileSync(statePath, "utf-8"));
  if (!isRecord(state)) throw new Error(`fixture: the TaskGraph at ${statePath} is not a JSON object`);
  writeFileSync(statePath, JSON.stringify({ ...state, decompose_capture: admittedCaptureOf(JSON.parse(payload)) }));
}

/**
 * A one-Task decompose payload over the canonical specification written beside
 * `plan`: T1 completes every Requirement it defines and answers every field but
 * `depends_on`, which `taskFields` answers (or, left out, stays omitted).
 */
export function singleTaskPayload(plan: string, taskFields: Readonly<Record<string, JsonValue>> = { depends_on: [] }) {
  return {
    spec_trace_version: 2, plan_title: "t", spec_file: canonicalSpecBeside(plan), plan_file: plan,
    tasks: [{
      id: "T1", description: "implement", agent: "code-implementer-agent", wave: 1,
      spec_anchors: ["FR-001", "FR-002", "AS-001", "AS-002"], spec_contributions: [],
      verification_policy: { regression: { kind: "required" }, new_tests: { kind: "waived", reason: "existing-tests-sufficient" } },
      plan_context: "", file_list: ["src/t1.ts"], ...NO_OBLIGATIONS,
      ...taskFields,
    }],
  };
}

/** The one defect of `singleTaskPayload(plan, {})`: its T1 omits depends_on. */
export const MISSING_DEPENDS_ON = "Task T1: missing required 'depends_on' (use [] when the Task depends on none)";

/** A Claude transcript whose final turn is one assistant message saying `text`: the agent is still live. */
export const finalAssistantText = (text: string): string =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

/** A Claude transcript whose final turn delivered `text` through SubagentHandback: the agent has ended. */
export const handedBackText = (text: string): string => [
  { type: "assistant", message: { id: "m1", role: "assistant", content: [
    { type: "tool_use", id: "h1", name: "SubagentHandback", input: { message: text } },
  ] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "h1", content: "delivered", is_error: false }] } },
].map((line) => JSON.stringify(line)).join("\n");

/**
 * `handler`, with each payload captured first, as the decompose agent's stop
 * would have: the capture is part of the TaskGraph before population reads
 * it, which is the state a real run reaches population in.
 */
export const capturing = (handler: HookHandler): HookHandler => (stdin, args) => {
  captureDecomposition(stdin);
  return handler(stdin, args);
};
