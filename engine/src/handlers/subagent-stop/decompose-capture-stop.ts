/**
 * The decompose agent's stop, on either harness: capture its final message,
 * admit it where it was produced, and record the outcome as the TaskGraph's
 * `decompose_capture` (ADR-0129, loom#328 B11).
 *
 * Shell: it observes the repository and the plan through the decompose
 * admission, then persists under the TaskGraph lock. The decision is the pure
 * `decideDecomposeCapture`. A refused answer the agent can still revise holds
 * the same agent open with every defect (Claude's SubagentStop block); one it
 * cannot (a handed-back Claude agent, every Pi result) settles refused, and the
 * re-spawn must carry the defects (`decomposeRespawnRequirement`).
 */

import { match } from "ts-pattern";
import {
  decideDecomposeCapture,
  parseDecomposeAnswer,
  type CapturedAdmission,
} from "../../core/decompose-capture";
import { parseFinalPayload, type FinalPayloadCandidate } from "../../core/harness-capture";
import type { TaskGraph } from "../../types";
import { admitDecomposition } from "../helpers/decompose-admission";
import { observePopulationAuthority } from "../helpers/population-authority";
import { productionModelBindingDeps, type PlanBindingDeps } from "../helpers/validate-model-bindings";

/** The TaskGraph store both harnesses hand the capture. */
export type DecomposeCaptureStore = Readonly<{
  load(): TaskGraph;
  updateAndReturn<T>(mutate: (state: TaskGraph) => Readonly<{ state: TaskGraph; value: T }>): Promise<T>;
}>;

/** The agent's final message, or why there is no single one. */
export type DecomposeAnswer = Readonly<{ ok: true; text: string }> | Readonly<{ ok: false; defect: string }>;

/** The answer a harness's final-payload candidates carry: exactly one, or a defect the agent can fix. */
export function decomposeAnswerOf(candidates: readonly FinalPayloadCandidate[]): DecomposeAnswer {
  const payload = parseFinalPayload(candidates);
  return payload.ok
    ? { ok: true, text: payload.value.text }
    : { ok: false, defect: `${payload.error.message}: the final message must be the task graph alone, as pure JSON` };
}

export type DecomposeStopOutcome =
  | Readonly<{ kind: "admitted"; message: string }>
  | Readonly<{ kind: "hold-open"; message: string }>
  | Readonly<{ kind: "refused"; message: string }>
  | Readonly<{ kind: "failed"; message: string }>;

export type DecomposeStopArgs = Readonly<{
  store: DecomposeCaptureStore;
  statePath: string;
  agentId: string;
  answer: DecomposeAnswer;
  /** True when the agent already ended (a Claude SubagentHandback, any Pi result): it cannot be held open. */
  handedBack: boolean;
  now: string;
  bindingDeps?: PlanBindingDeps;
}>;

type Admitted = Readonly<{ ok: true; value: CapturedAdmission }> | Readonly<{ ok: false; cause: string }>;

function admitAnswer(state: TaskGraph, args: DecomposeStopArgs): Admitted {
  if (!args.answer.ok) return { ok: true, value: { ok: false, defects: [args.answer.defect] } };
  const payload = parseDecomposeAnswer(args.answer.text);
  if (!payload.ok) return { ok: true, value: { ok: false, defects: [payload.defect] } };
  const authority = observePopulationAuthority(args.statePath);
  if (!authority.ok) return { ok: false, cause: authority.error };
  const admission = admitDecomposition(payload.value, {
    state,
    testFileSuffixes: authority.value.manifest.testFiles.suffixes,
    projectRoot: authority.value.projectRoot,
    bindingDeps: args.bindingDeps ?? productionModelBindingDeps,
  });
  return match(admission)
    .with({ kind: "admitted" }, ({ digest }): Admitted => ({ ok: true, value: { ok: true, digest } }))
    .with({ kind: "refused" }, ({ defects }): Admitted => ({ ok: true, value: { ok: false, defects } }))
    .with({ kind: "unavailable" }, ({ cause }): Admitted => ({ ok: false, cause }))
    .exhaustive();
}

/** Capture, admit and record one decompose answer; the outcome says what the stop does. */
export async function captureDecomposeStop(args: DecomposeStopArgs): Promise<DecomposeStopOutcome> {
  const failed = (cause: string): DecomposeStopOutcome =>
    ({ kind: "failed", message: `decompose capture failed: ${cause}; nothing was recorded, so populate-task-graph will refuse` });
  let state: TaskGraph;
  try {
    state = args.store.load();
  } catch (error) {
    return failed(`cannot read the TaskGraph: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (state.current_phase !== "decompose") return failed(`the run is in phase ${state.current_phase}, not decompose`);
  const admitted = admitAnswer(state, args);
  if (!admitted.ok) return failed(admitted.cause);
  const decision = decideDecomposeCapture(state.decompose_capture, args.agentId, admitted.value, args.handedBack);
  let recorded: boolean;
  try {
    recorded = await args.store.updateAndReturn((locked) => locked.current_phase === "decompose"
      ? { state: { ...locked, decompose_capture: decision.record, updated_at: args.now }, value: true }
      : { state: locked, value: false });
  } catch (error) {
    return failed(`cannot record the capture: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!recorded) return failed("the phase left decompose before the capture was recorded");
  return match(decision)
    .with({ kind: "admitted" }, ({ record }): DecomposeStopOutcome => ({
      kind: "admitted",
      message: `decompose-agent's decomposition is admitted and captured (digest ${record.payloadSha256}). ` +
        "Pipe its reply, unchanged, to populate-task-graph; any other payload is refused",
    }))
    .with({ kind: "hold-open" }, ({ message }): DecomposeStopOutcome => ({ kind: "hold-open", message }))
    .with({ kind: "refused" }, ({ message }): DecomposeStopOutcome => ({ kind: "refused", message }))
    .exhaustive();
}
