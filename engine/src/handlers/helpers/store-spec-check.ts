/**
 * Store spec-check findings manually — the documented operator override.
 * Usage: bun cli.ts helper store-spec-check <<< "SPEC_CHECK_WAVE: 1\nSPEC_CHECK_CRITICAL_COUNT: 0\n..."
 * Reads SPEC_CHECK_* markers and CRITICAL:/HIGH:/MEDIUM: lines from stdin.
 *
 * This route carries no capture-correlated request authority, so
 * `decideSpecCheckManualOverride` decides whether it may write protected state
 * at all: never while a registered Wave Gate owns the Wave, and only with the
 * run's current Wave and an explicit `SPEC_CHECK_OVERRIDE:` reason inside the
 * machine footer, before its terminal verdict.
 */

import { match } from "ts-pattern";
import type { HookHandler, HookResult } from "../../types";
import { TASK_GRAPH_PATH } from "../../config";
import {
  decideSpecCheckManualOverride,
  parseSpecCheckOutput,
  settleSpecCheck,
  type SpecCheckManualOverride,
} from "../../core/spec-check";
import { SPEC_CHECK_MARKERS } from "../../core/spec-check-footer";
import { manualOverrideFloor } from "../../core/requirement-coverage";
import { StateManager } from "../../state-manager";

type SpecCheckStore = Pick<StateManager, "updateAndReturn">;

type ManualStoreOutcome =
  | Readonly<{ kind: "refused"; override: Exclude<SpecCheckManualOverride, { kind: "allowed" }> }>
  | Readonly<{ kind: "invalid-evidence"; message: string }>
  | Readonly<{
      kind: "stored";
      wave: number;
      criticalCount: number;
      verdict: string;
      overrideReason: string;
    }>;

const overrideError = (override: Exclude<SpecCheckManualOverride, { kind: "allowed" }>): string => {
  const why = match(override)
    .with({ kind: "refused-active" }, () =>
      "a registered Wave Gate owns this Wave, so only its captured spec-check evidence may write — persist the " +
      "corrected findings and resume that Run Directory with `helper orchestration resume`, or start a fresh /wave-gate run")
    .with({ kind: "repeated-markers" }, ({ markers }) => `the footer holds ${markers.join(", ")} more than once`)
    .with({ kind: "requires-wave" }, () =>
      `name the Wave this evidence is for with one '${SPEC_CHECK_MARKERS.wave}: <n>' line; none is assumed`)
    .with({ kind: "other-wave" }, ({ wave, current }) =>
      `${SPEC_CHECK_MARKERS.wave} names Wave ${wave}, but the run's current Wave is ${current ?? "not set"}`)
    .with({ kind: "requires-reason" }, () =>
      "a manual spec-check write is an operator override, which must be attributable — add a " +
      `'${SPEC_CHECK_MARKERS.override}: <reason>' line before the terminal verdict`)
    .exhaustive();
  return `store-spec-check: ${why}. spec_check NOT updated`;
};

/** Decide manual authority and commit its evidence under one StateManager lock. */
export async function runStoreSpecCheck(
  stdin: string,
  manager: SpecCheckStore,
  runAt: string = new Date().toISOString(),
): Promise<HookResult> {
  const parsed = parseSpecCheckOutput(stdin);
  if (parsed.criticalCount === null) {
    return { kind: "error", message: `${SPEC_CHECK_MARKERS.criticalCount} marker required` };
  }
  if (parsed.verdict === null) {
    return { kind: "error", message: `${SPEC_CHECK_MARKERS.verdict} marker required` };
  }

  const outcome = await manager.updateAndReturn<ManualStoreOutcome>((state) => {
    const override = decideSpecCheckManualOverride(state, parsed);
    if (override.kind !== "allowed") {
      return { state, value: Object.freeze({ kind: "refused", override }) };
    }

    const { wave, reason } = override;
    // Manual authority is distinct from an unprojected registered capture.
    // The latter fails closed because absence of projection evidence cannot
    // pass; this arm exists only after `decideSpecCheckManualOverride` proved
    // the separately authorized operator path.
    const settlement = settleSpecCheck(state, {
      kind: "manual-transcript",
      parsed,
      wave,
      runAt,
      authority: manualOverrideFloor(reason),
    });
    if (settlement.specCheck.verdict === "EVIDENCE_CAPTURE_FAILED") {
      return {
        state,
        value: Object.freeze({ kind: "invalid-evidence", message: settlement.specCheck.error }),
      };
    }
    return {
      state: settlement.state,
      value: Object.freeze({
        kind: "stored",
        wave,
        criticalCount: settlement.specCheck.critical_count,
        verdict: settlement.specCheck.verdict,
        overrideReason: reason,
      }),
    };
  });

  if (outcome.kind === "refused") return { kind: "error", message: overrideError(outcome.override) };
  if (outcome.kind === "invalid-evidence") return { kind: "error", message: outcome.message };
  process.stderr.write(
    `Spec-check stored: wave=${outcome.wave} critical=${outcome.criticalCount} verdict=${outcome.verdict}` +
      ` (manual operator override: ${outcome.overrideReason})\n`,
  );
  return { kind: "passthrough" };
}

const handler: HookHandler = async (stdin) => {
  const manager = StateManager.fromPath(TASK_GRAPH_PATH);
  return manager === null
    ? { kind: "error", message: `No task graph at ${TASK_GRAPH_PATH}` }
    : runStoreSpecCheck(stdin, manager);
};

export default handler;
