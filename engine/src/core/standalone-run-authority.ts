/**
 * The authority one standalone run is under: what it was registered with, and
 * the reviewers restarted since (ADR-0204). The two have types of their own, so
 * a reader that forgets the restarts does not compile.
 *
 * Pure module: no I/O, no clock, no randomness.
 */
import { canonicalStructuralEquals, type DomainResult, type PublicationAuthorityResolver } from "./orchestration-contract";
import { failure, success } from "./orchestration-contract/identity";
import { reduceStandaloneReviewMachine, type StandaloneReviewMachineState, type StandaloneReviewerProtocolResolver } from "./standalone-review";
import { parseStandaloneReviewMachineState } from "./standalone-review-checkpoint";
import type { FrozenStandaloneReviewAuthority } from "./standalone-review-model";
import type { StandaloneReviewKind } from "./standalone-review-scope";
import { restartsOf, withSlotRestarts, type SlotRestart } from "./standalone-slot-restart";

/** What a run was registered with. It never changes, so it is not what a restarted run is under; that is `standaloneRunAuthority`. */
export type RegisteredStandaloneAuthority = Readonly<{ registered: FrozenStandaloneReviewAuthority }>;

/** What a successor's start prepared its run to be: its scope and kind, and the Context Packets of each slot's two attempts. */
export type SuccessorPreparation = Readonly<{
  runId: string;
  files: readonly string[];
  kind: StandaloneReviewKind;
  contexts: readonly Readonly<{ attempts: readonly string[] }>[];
}>;

/** Whether a successor's run was registered as it was prepared. It asks the frozen roster on purpose: the packets were prepared before any restart. */
export const registeredAsPrepared = (
  { registered: { runId, scope, reviewMetadata, roster } }: RegisteredStandaloneAuthority,
  prepared: SuccessorPreparation,
): boolean => canonicalStructuralEquals(
  [runId, scope, reviewMetadata.requestedKinds, roster.orderedSlots.map(({ attempts }) => attempts.map(({ contextDigest }) => contextDigest))],
  [prepared.runId, prepared.files, [prepared.kind], prepared.contexts.map(({ attempts }) => attempts)],
);

/** What a run is under now, and the last restart of a reviewer with what the run was under before it. */
export type StandaloneRunAuthority = Readonly<{
  inForce: FrozenStandaloneReviewAuthority;
  last: Readonly<{ restart: SlotRestart; before: FrozenStandaloneReviewAuthority }> | null;
}>;

/** `authority` with the restarted reviewers of `restarts` in its roster; everything else as it was. */
function withRestarts(authority: FrozenStandaloneReviewAuthority, restarts: readonly SlotRestart[]): DomainResult<FrozenStandaloneReviewAuthority, string> {
  const roster = withSlotRestarts(authority.roster, restarts);
  return roster.ok ? success(Object.freeze({ ...authority, roster: roster.value })) : roster;
}

/** What a run is under that was registered with `registered` and has recorded `restarts` since. */
export function standaloneRunAuthority({ registered }: RegisteredStandaloneAuthority, restarts: readonly SlotRestart[]): DomainResult<StandaloneRunAuthority, string> {
  const reviewers = restartsOf(registered.roster, restarts);
  const restart = reviewers.at(-1);
  if (restart === undefined) return success({ inForce: registered, last: null });
  const before = withRestarts(registered, reviewers.slice(0, -1));
  if (!before.ok) return before;
  const inForce = withRestarts(before.value, [restart]);
  return inForce.ok ? success({ inForce: inForce.value, last: { restart, before: before.value } }) : inForce;
}

/** The state a checkpoint holds, and whether the checkpoint is `behind` the run's records and must be written again. */
export type StandaloneRunState = Readonly<{ state: StandaloneReviewMachineState; behind: boolean }>;

/**
 * Read a run's checkpoint. A restart is recorded before the checkpoint follows
 * it, so one that a crash left behind still ends at the exhausted slot. It is
 * read against the roster before the last restart, and that restart is applied
 * to it. It is never behind by more than that one, because the next restart
 * needs a slot exhausted after it, which only a checkpoint that followed it has.
 */
export function parseStandaloneRunState(
  raw: unknown,
  { inForce, last }: StandaloneRunAuthority,
  publications: PublicationAuthorityResolver,
  reviewerProtocols: StandaloneReviewerProtocolResolver,
): DomainResult<StandaloneRunState, string> {
  const current = parseStandaloneReviewMachineState(raw, publications, reviewerProtocols, inForce);
  if (current.ok) return success({ state: current.value, behind: false });
  if (last === null) return failure(current.error.message);
  const refused = (reason: string) => failure(`${current.error.message}; and it does not end where the last restart began: ${reason}`);
  const exhausted = parseStandaloneReviewMachineState(raw, publications, reviewerProtocols, last.before);
  if (!exhausted.ok) return refused(exhausted.error.message);
  const restarted = reduceStandaloneReviewMachine(exhausted.value, { kind: "slot-restarted", restart: last.restart });
  return restarted.ok ? success({ state: restarted.value, behind: true }) : refused(restarted.error.message);
}
