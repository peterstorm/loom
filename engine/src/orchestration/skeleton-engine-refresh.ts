/**
 * The engine refresh of recorded skeletons (ADR-0138), run by
 * `helper orchestration refresh-skeletons` before its locked update. A change
 * of the canonical layout (ADR-0055) changes the bytes the running engine
 * generates, while every skeleton an older engine wrote still holds the old
 * bytes its record names. Those files are untouched, so content-addressed
 * recognition still owns them, but nothing would rewrite them until a holder
 * registers; this step does it on demand.
 *
 * Per contract that has skeleton records, its bindings are resolved against
 * its types file as it is now (`canonicalContractSkeletons`, the contract
 * stop's reading), its recorded paths are observed, and the pure
 * `planEngineRefresh` decides each record's step. Untouched engine bytes
 * generated from the same types are replaced through the writer's guarded
 * refresh (INV-3) and keep their record's origin; canonical bytes the record
 * does not name are adopted; everything else is held, an edited skeleton
 * above all. Writes precede the locked update: a refused update leaves
 * canonical bytes that content-addressed recognition adopts.
 */

import type { DomainResult } from "../core/orchestration-contract";
import { samePlanPath } from "../core/plan-path-match";
import type { EngineRefresh, EngineRefreshOutcome } from "../core/skeleton/engine-refresh";
import type { LeftPreparedName, SkeletonProblem } from "../core/skeleton/problems";
import { planEngineRefresh, type EngineRefreshStep } from "../core/skeleton/refresh-plan";
import type { SkeletonRecord } from "../core/skeleton/types";
import type { TaskGraph } from "../types";
import { typedContract } from "./frozen-surface-observation";
import { observeSkeletonPaths } from "./skeleton-observation";
import { canonicalContractSkeletons, frozenSkeletonPaths, writeFailure, writePlanned } from "./skeleton-refresh";

/** One step carried out: its outcome, or the problem that kept its write from landing; and any prepared name the write left. */
type Performed =
  | Readonly<{ kind: "done"; outcome: EngineRefreshOutcome; leftover: LeftPreparedName | null }>
  | Readonly<{ kind: "failed"; problem: SkeletonProblem }>;

/** Carry out one step through the writer. A refresh keeps the origin of the record it replaces. */
function perform(root: string, step: EngineRefreshStep, frozen: ReadonlySet<string>): Performed {
  if (step.kind === "current") return { kind: "done", outcome: { kind: "current", record: step.record }, leftover: null };
  if (step.kind === "held") return { kind: "done", outcome: { kind: "held", record: step.record, reason: step.reason }, leftover: null };
  const before = step.record;
  const written = writePlanned(root, step, before.origin, frozen);
  if (written.kind === "unwritten") return { kind: "failed", problem: writeFailure(before.path, written.result) };
  const kind = step.kind === "refresh" ? "refreshed" : "re-recorded";
  return { kind: "done", outcome: { kind, before, after: written.record }, leftover: written.leftover };
}

/** One contract's records refreshed, or the infrastructure error that kept them from being read. */
function refreshContract(root: string, graph: TaskGraph, contractId: string, records: readonly SkeletonRecord[], frozen: ReadonlySet<string>): DomainResult<EngineRefresh, string> {
  const found = (graph.acceptance_contracts ?? []).find(({ id }) => id === contractId);
  const contract = found === undefined ? null : typedContract(found);
  const bindings = (graph.export_bindings ?? []).filter((binding) => binding.contract === contractId);
  const canonical = contract === null
    ? { ok: true as const, value: { candidates: [], problems: [] } }
    : canonicalContractSkeletons(root, contract, bindings);
  if (!canonical.ok) return canonical;
  const { candidates } = canonical.value;
  const canonicalSha256 = (path: string): string | null =>
    candidates.find(({ skeleton }) => samePlanPath(skeleton.path, path))?.skeleton.sha256 ?? null;
  const observed = observeSkeletonPaths(root, records.map(({ path }) => path), canonicalSha256);
  if (!observed.ok) return observed;
  // A path that could not be read is already a problem: no step is planned for it.
  const observable = records.filter(({ path }) => observed.value.observations.has(path));
  const performed = planEngineRefresh(observable, observed.value.observations, candidates).map((step) => perform(root, step, frozen));
  return {
    ok: true,
    value: Object.freeze({
      outcomes: Object.freeze(performed.flatMap((done) => (done.kind === "done" ? [done.outcome] : []))),
      problems: Object.freeze([
        ...canonical.value.problems,
        ...observed.value.problems,
        ...performed.flatMap((done) => (done.kind === "failed" ? [done.problem] : [])),
      ]),
      leftovers: Object.freeze(performed.flatMap((done) => (done.kind === "done" && done.leftover !== null ? [done.leftover] : []))),
    }),
  };
}

/**
 * Bring every untouched recorded skeleton of `graph` to the running engine's
 * canonical bytes, writing through the writer; commits nothing (the
 * operation's locked update does). Contracts in first-record order.
 */
export function refreshEngineSkeletons(root: string, graph: TaskGraph): DomainResult<EngineRefresh, string> {
  const records = graph.skeletons ?? [];
  const frozen = frozenSkeletonPaths(graph);
  const contracts = [...new Set(records.map(({ contract }) => contract))];
  const refreshed: EngineRefresh[] = [];
  for (const contractId of contracts) {
    const done = refreshContract(root, graph, contractId, records.filter(({ contract }) => contract === contractId), frozen);
    if (!done.ok) return done;
    refreshed.push(done.value);
  }
  return {
    ok: true,
    value: Object.freeze({
      outcomes: Object.freeze(refreshed.flatMap(({ outcomes }) => outcomes)),
      problems: Object.freeze(refreshed.flatMap(({ problems }) => problems)),
      leftovers: Object.freeze(refreshed.flatMap(({ leftovers }) => leftovers)),
    }),
  };
}
