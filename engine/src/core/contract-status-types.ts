/**
 * The surface of `helper contract-status`: the view a TaskGraph projects into,
 * the signatures of the pure projection and renderer, and the one constant
 * line the empty case renders. No logic lives here. It was Acceptance
 * Contract CT-1's frozen types file during the G1 live pilot; outside an
 * orchestration it is ordinary code.
 */

import type { AcceptanceStanding, AcceptanceTestcase, FrozenPathDigest, RuntimeSeamDeferral, UnjudgedWaves } from "./acceptance-contract";
import type { NonEmpty } from "./orchestration-contract";
import type { TaskGraph } from "../types";

/** When a covered anchor is due: the latest Wave of a Task that claims it, or
 *  unclaimed when no Task other than the contract Task claims it. */
export type AnchorDue =
  | Readonly<{ kind: "wave"; wave: number }>
  | Readonly<{ kind: "unclaimed" }>;

/** One Requirement a contract's acceptance files decide, with its due Wave. */
export type CoveredAnchorStatus = Readonly<{ anchor: string; due: AnchorDue }>;

/**
 * The Acceptance Freeze as the operator reads it. `frozen` names its Wave and
 * the roster observed red; `revised` carries no roster (a Contract Revision
 * clears it until the next Wave Gate re-records it), only the re-stamped
 * paths. The revision count lives once, on the view.
 */
export type ContractFreezeStatus =
  | Readonly<{ state: "awaiting-red" }>
  | Readonly<{ state: "frozen"; wave: number; roster: NonEmpty<AcceptanceTestcase> }>
  | Readonly<{ state: "revised"; paths: readonly FrozenPathDigest[] }>;

/** One Acceptance Contract's status, in TaskGraph order. `revisions` is the
 *  number of recorded Contract Revisions, the one source for every count the
 *  renderer prints. It is independent of the freeze state (a contract frozen
 *  again after a revision still counts it); a `revised` freeze always has at
 *  least one, which the State File parser enforces at load. */
export type ContractStatusView = Readonly<{
  id: string;
  title: string;
  contractTask: string;
  freeze: ContractFreezeStatus;
  /** In `coveredAnchors()` order. */
  covered: readonly CoveredAnchorStatus[];
  revisions: number;
  /** The runtime-seam check the contract still owes at its first GREEN
   *  judgement (ADR-0140), or null when it owes none. */
  seamDeferral: RuntimeSeamDeferral | null;
  /** The Waves that build toward the contract before any gate requires a test of it, or null when there are none. */
  unjudged: UnjudgedWaves | null;
  /** The plan's reason for those Waves, or null when it recorded none. */
  lateReason: string | null;
  /** How its acceptance tests stood at each completed gate that ran them. */
  trend: readonly AcceptanceStanding[];
}>;

/** Project a TaskGraph into its contract status views. Pure and total. */
export type ContractStatusViewFn = (graph: TaskGraph) => readonly ContractStatusView[];

/** Render a TaskGraph's contract status as output lines. Pure and total. */
export type RenderContractStatusFn = (graph: TaskGraph) => readonly string[];

/** The single line a TaskGraph without Acceptance Contracts renders. */
export const NO_ACCEPTANCE_CONTRACTS = "no Acceptance Contracts";
