/**
 * INV-3 sibling: the one place a Wave's completion suite is authorized from
 * a TaskGraph. The owner check authority is derived here, from the graph the
 * suite is authorized for (`ownerCheckAuthorityOf(waveOwnerDuty(graph, wave))`),
 * never handed in, so the gate (`handlers/helpers/wave-completion-suite.ts`),
 * readiness (`core/wave-completion-suite-readiness.ts`) and the State File
 * loader (`state-file-wire.ts`) cannot disagree about which owned Invariants the
 * Wave owes or which time limits are in force: all three call this function. The
 * loader does so to re-derive a persisted receipt's authority, which must never
 * certify its own roster.
 *
 * Pure.
 */

import type { AuthorizedWaveCompletionSuite } from "../completion-suite";
import type { TaskGraph } from "../../types";
import type { ManifestedTaskGraph } from "../manifested-task-graph";
import {
  authorizeWaveCompletionSuite,
  type VerificationManifestResult,
} from "../verification-manifest";
import { ownerCheckAuthorityOf, waveOwnerDuty } from "./obligations";

const freeze = <const T extends object>(value: T): Readonly<T> => Object.freeze(value);

/**
 * What a suite's authority is derived from beside the frozen manifest: the
 * raised time limits, the active registration, and the owner stamp with the
 * Tasks and contracts that say what of it the Wave owes.
 */
export type SuiteAuthorityFields = Pick<TaskGraph,
  "completion_time_limits" | "active_wave_gate" | "owner_obligations" | "tasks" | "acceptance_contracts">;

/**
 * The completion suite the graph's active Wave owes at `workspaceDigest`:
 * the graph's frozen manifest under the time limits the operator raised, its
 * active registration, and the owner check exactly when the graph carries the
 * `owner_obligations` stamp. The manifest is required, so it is proven before
 * this is reached; refused only when the graph has no active Wave Gate
 * registration.
 */
export function authorizeGraphCompletionSuite(
  graph: SuiteAuthorityFields & Pick<ManifestedTaskGraph, "verification_manifest">,
  workspaceDigest: unknown,
): VerificationManifestResult<AuthorizedWaveCompletionSuite> {
  const active = graph.active_wave_gate;
  if (active === undefined) {
    return freeze({
      ok: false,
      error: freeze({
        kind: "invalid-verification-manifest",
        errors: freeze(["the TaskGraph has no active Wave Gate registration to authorize a completion suite for"] as const),
      }),
    });
  }
  return authorizeWaveCompletionSuite(
    graph.verification_manifest,
    active,
    workspaceDigest,
    ownerCheckAuthorityOf(waveOwnerDuty(graph, active.wave)),
    graph.completion_time_limits ?? [],
  );
}
