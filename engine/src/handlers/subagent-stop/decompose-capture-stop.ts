/**
 * The decompose agent's stop, on either harness: capture its final message,
 * admit it where it was produced, and record the outcome as the TaskGraph's
 * `decompose_capture` (ADR-0129, loom#328 B11).
 *
 * Shell: it observes the repository and the plan through the decompose
 * admission, then decides and persists under the TaskGraph lock, from the
 * record read there. The decision is the pure `decideDecomposeCapture`. A
 * refused answer the agent can still revise holds the same agent open with
 * every defect (Claude's SubagentStop block); one it cannot (a handed-back
 * Claude agent, every Pi result) settles refused, and a re-spawn must carry
 * the defects while the plan is unchanged (`decomposeRespawnRequirement`).
 */

import { match } from "ts-pattern";
import {
  decideDecomposeCapture,
  parseDecomposeAnswer,
  type AgentLiveness,
  type CapturedAdmission,
  type DecomposeAgentId,
  type DecomposeCaptureDecision,
} from "../../core/decompose-capture";
import { parseFinalPayload, type FinalPayloadCandidate } from "../../core/harness-capture";
import { nonEmptyOf, type NonEmpty } from "../../core/orchestration-contract/identity";
import type { Phase, TaskGraph } from "../../types";
import { admitCollectedDecomposition, observedPlanDigest, observeRecordedPlan, type PlanObservation } from "../helpers/decompose-admission";
import { observePopulationAuthority } from "../helpers/population-authority";
import { probeCollection, type ProbeCollection } from "../../orchestration/test-collection-probe";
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

/**
 * What the stop did:
 * - `admitted`, `hold-open`, `refused`: it captured the answer (the decision's kind);
 * - `not-in-decompose`: the run is not in the decompose phase, so the answer
 *   is no decomposition to capture and nothing was recorded; the harness
 *   settles the stop as an ordinary phase agent's;
 * - `failed`: the engine could not observe or record, and nothing was recorded.
 */
export type DecomposeStopOutcome =
  | Readonly<{ kind: "admitted"; message: string }>
  | Readonly<{ kind: "hold-open"; message: string }>
  | Readonly<{ kind: "refused"; message: string }>
  | Readonly<{ kind: "not-in-decompose"; phase: Phase }>
  | Readonly<{ kind: "failed"; message: string }>;

export type DecomposeStopArgs = Readonly<{
  store: DecomposeCaptureStore;
  statePath: string;
  agentId: DecomposeAgentId;
  answer: DecomposeAnswer;
  /** `handed-back` when the agent already ended (a Claude SubagentHandback, any Pi result): it cannot be held open. */
  liveness: AgentLiveness;
  now: string;
  bindingDeps?: PlanBindingDeps;
  probe?: ProbeCollection;
}>;

/** What admission found; an admitted answer also says what it still leaves the operator to see to. */
type JudgedAnswer =
  | (Extract<CapturedAdmission, { ok: true }> & Readonly<{ notices: readonly string[] }>)
  | Extract<CapturedAdmission, { ok: false }>;
type Admitted = Readonly<{ ok: true; value: JudgedAnswer }> | Readonly<{ ok: false; cause: string }>;

const answerRefused = (defects: NonEmpty<string>): Admitted => ({ ok: true, value: { ok: false, defects } });

async function admitAnswer(plan: PlanObservation, args: DecomposeStopArgs, bindingDeps: PlanBindingDeps): Promise<Admitted> {
  if (!args.answer.ok) return answerRefused(nonEmptyOf(args.answer.defect));
  const reply = parseDecomposeAnswer(args.answer.text);
  if (!reply.ok) return answerRefused(nonEmptyOf(reply.defect));
  const authority = observePopulationAuthority(args.statePath);
  if (!authority.ok) return { ok: false, cause: authority.error };
  const admission = await admitCollectedDecomposition(reply.value, { plan, population: authority.value, bindingDeps }, args.probe ?? probeCollection);
  return match(admission)
    .with({ kind: "admitted" }, ({ reply: admitted, notices }): Admitted => ({ ok: true, value: { ok: true, digest: admitted.digest, notices } }))
    .with({ kind: "refused" }, ({ defects }) => answerRefused(defects))
    .with({ kind: "unavailable" }, ({ cause }): Admitted => ({ ok: false, cause }))
    .exhaustive();
}

type Recorded =
  | Readonly<{ kind: "recorded"; decision: DecomposeCaptureDecision }>
  | Readonly<{ kind: "left-decompose"; phase: Phase }>;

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
  if (state.current_phase !== "decompose") return { kind: "not-in-decompose", phase: state.current_phase };
  const bindingDeps = args.bindingDeps ?? productionModelBindingDeps;
  const plan = observeRecordedPlan(state, bindingDeps.readPlan);
  if (plan.kind === "unavailable") return failed(plan.cause);
  const admitted = await admitAnswer(plan, args, bindingDeps);
  if (!admitted.ok) return failed(admitted.cause);
  const notices = admitted.value.ok ? admitted.value.notices : [];
  const stop = { agentId: args.agentId, liveness: args.liveness, planSha256: observedPlanDigest(plan), admission: admitted.value };
  let recorded: Recorded;
  try {
    // Decided from the record read under the lock, so a concurrent stop's attempt is counted.
    recorded = await args.store.updateAndReturn((locked): Readonly<{ state: TaskGraph; value: Recorded }> => {
      if (locked.current_phase !== "decompose") return { state: locked, value: { kind: "left-decompose", phase: locked.current_phase } };
      const decision = decideDecomposeCapture(locked.decompose_capture, stop);
      return { state: { ...locked, decompose_capture: decision.record, updated_at: args.now }, value: { kind: "recorded", decision } };
    });
  } catch (error) {
    return failed(`cannot record the capture: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (recorded.kind === "left-decompose") return failed(`the phase left decompose (now ${recorded.phase}) before the capture was recorded`);
  return match(recorded.decision)
    .with({ kind: "admitted" }, ({ record }): DecomposeStopOutcome => ({
      kind: "admitted",
      message: `decompose-agent's decomposition is admitted and captured (digest ${record.payloadSha256}). ` +
        "Pipe its reply, unchanged, to populate-task-graph; any other payload is refused" +
        notices.map((notice) => `. Note: ${notice}`).join(""),
    }))
    .with({ kind: "hold-open" }, ({ message }): DecomposeStopOutcome => ({ kind: "hold-open", message }))
    .with({ kind: "refused" }, ({ message }): DecomposeStopOutcome => ({ kind: "refused", message }))
    .exhaustive();
}
