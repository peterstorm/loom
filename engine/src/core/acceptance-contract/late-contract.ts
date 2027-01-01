/**
 * Late Contracts (loom#278, ADR-0227): a contract two or more Waves build
 * toward before any Wave Gate can require one of its tests. What those Waves
 * got wrong is then found all at once, against code they have sealed. A
 * decomposition with one is refused unless it says why in `late_contracts`.
 *
 * Asked of a decomposition only. A TaskGraph already populated is never
 * refused for it, whatever a later plan edit does to its Waves:
 * `helper contract-status` shows the Waves as they are now.
 */

import { match } from "ts-pattern";
import type { NonEmpty } from "../orchestration-contract";
import { isRecord, isTrimmedText, surplusKeyOf } from "../plain-record";
import { nonEmpty, nonEmptyOf } from "./kernel";
import { CONTRACT_ID, type AcceptanceContract, type LateContractReason, type PlanContract } from "./model";
import { acceptanceContractsFromPlan } from "./tasks";
import { renderUnjudgedWaves, unjudgedWaves, type AcceptanceWindowTask, type UnjudgedWaves } from "./trend";

/** The Waves of a Late Contract: at least two. */
export type LateWaves = UnjudgedWaves & Readonly<{ waves: readonly [number, number, ...number[]] }>;

/** Whether these unjudged Waves make their contract late. One Wave alone is the usual shape of a contract and what it is built with. */
export const isLate = (unjudged: UnjudgedWaves | null): unjudged is LateWaves => unjudged !== null && unjudged.waves.length > 1;

/** Whether a value can stand as a reason: one trimmed line, since status and briefs print it in one. */
export const isLateReason = (value: unknown): value is string => isTrimmedText(value) && !/[\r\n]/.test(value);

const REASON_KEYS = ["contract", "reason"] as const;

/** Parse a decomposition's `late_contracts`: required, each entry exactly `{contract, reason}`, no contract twice. */
export function parseLateContractReasons(
  raw: unknown,
): Readonly<{ ok: true; value: readonly LateContractReason[] }> | Readonly<{ ok: false; errors: NonEmpty<string> }> {
  if (raw === undefined) {
    return { ok: false, errors: nonEmptyOf("Missing required field: late_contracts (use [] when the plan has no late contract)") };
  }
  if (!Array.isArray(raw)) return { ok: false, errors: nonEmptyOf("Field 'late_contracts' must be an array of {contract, reason}") };
  const errors: string[] = [];
  const reasons: LateContractReason[] = [];
  for (const [index, entry] of (raw as readonly unknown[]).entries()) {
    const at = `late_contracts[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object {contract, reason}, got ${JSON.stringify(entry)}`);
      continue;
    }
    const { contract, reason } = entry;
    const surplus = surplusKeyOf(entry, REASON_KEYS);
    if (surplus !== undefined) errors.push(`${at} carries exactly contract and reason; found '${surplus}'`);
    else if (typeof contract !== "string" || !CONTRACT_ID.test(contract)) errors.push(`${at}.contract must be CT-n, got ${JSON.stringify(contract)}`);
    else if (!isLateReason(reason)) {
      errors.push(`${at}.reason must be one trimmed line saying why no earlier Wave can complete a Requirement the contract covers`);
    } else if (reasons.some((earlier) => earlier.contract === contract)) errors.push(`late_contracts names ${contract} twice`);
    else reasons.push(Object.freeze({ contract, reason }));
  }
  const defects = nonEmpty(errors);
  return defects === null ? { ok: true, value: Object.freeze(reasons) } : { ok: false, errors: defects };
}

/** Why a decomposition's late contracts and its reasons do not match one to one. */
export type LateContractProblem =
  | Readonly<{ kind: "unexplained"; contract: string; title: string; unjudged: LateWaves }>
  | Readonly<{ kind: "not-late"; contract: string }>
  | Readonly<{ kind: "undeclared"; contract: string }>;

/**
 * Every late contract without a reason, and every reason without a late
 * contract. A contract whose Task the roster does not settle is left to
 * plan binding, which refuses it: nothing can be said of its Waves.
 */
export function lateContractProblems(
  contracts: readonly PlanContract[],
  tasks: readonly AcceptanceWindowTask[],
  reasons: readonly LateContractReason[],
): readonly LateContractProblem[] {
  // One at a time, so a contract plan binding refuses hides no other.
  const built: readonly AcceptanceContract[] = contracts.flatMap((contract) => {
    const settled = acceptanceContractsFromPlan([contract], tasks);
    // unread-failure: plan binding names this contract's problem in the same refusal
    return settled.ok ? settled.value : [];
  });
  const isExplained = (id: string): boolean => reasons.some(({ contract }) => contract === id);
  return Object.freeze([
    ...built.flatMap((contract): readonly LateContractProblem[] => {
      const unjudged = unjudgedWaves(contract, { acceptance_contracts: built, tasks });
      if (!isLate(unjudged)) return isExplained(contract.id) ? [{ kind: "not-late", contract: contract.id }] : [];
      return isExplained(contract.id) ? [] : [{ kind: "unexplained", contract: contract.id, title: contract.title, unjudged }];
    }),
    ...reasons
      .filter(({ contract }) => !contracts.some(({ id }) => id === contract))
      .map(({ contract }): LateContractProblem => ({ kind: "undeclared", contract })),
  ]);
}

/** One problem as the decompose agent reads it. */
export const renderLateContractProblem = (problem: LateContractProblem): string =>
  match(problem)
    .with({ kind: "unexplained" }, ({ contract, title, unjudged }) =>
      `${contract} ("${title}"): ${renderUnjudgedWaves(unjudged)}. Complete one of the Requirements it covers in Wave ` +
      `${unjudged.waves[1]} or earlier, by a thin path through the real entry point, or say in late_contracts why no Wave before ` +
      `${unjudged.judgedFrom} can: {"contract":"${contract}","reason":"…"}. Keep every contribution: leaving one out hides the gap and closes nothing`)
    .with({ kind: "not-late" }, ({ contract }) =>
      `late_contracts gives a reason for ${contract}, but at most one Wave builds toward it before a gate can require one of its tests; remove the entry`)
    .with({ kind: "undeclared" }, ({ contract }) =>
      `late_contracts gives a reason for ${contract}, which the plan does not declare; remove the entry`)
    .exhaustive();
