/** An installed v6 Review Run brought to the state an exhausted-run restart starts from. */
import type { CitedReviewRun, CurrentReviewRunSlotAuthority, ReviewRun } from "../../src/core/findings-shape";

const isCitedRun = (run: ReviewRun | undefined): run is CitedReviewRun => run?.reviewer_protocol?.version === 6;

/** `installed` with every slot but its last accepted, each judging every issued prior still present and reporting nothing new, and the last out of attempts. */
export function exhaustedAtLastSlot(installed: ReviewRun | undefined): Readonly<{ run: CitedReviewRun; last: CurrentReviewRunSlotAuthority }> {
  if (!isCitedRun(installed)) throw new Error("the fixture Task must hold an installed v6 Review Run");
  const [first, ...rest] = installed.slot_authority;
  const last = rest[rest.length - 1] ?? first;
  const prior_assessments = installed.prior_finding_ids.map((finding_id) => ({ finding_id, verdict: "still_present" as const, reason: "The defect is unchanged.",
    counterEvidence: [{ kind: "line" as const, file: "src/a.ts", line: 1 }] as const }));
  const exhaust = (slot: CurrentReviewRunSlotAuthority): CurrentReviewRunSlotAuthority => slot.agent === last.agent ? { ...slot, attempted: 2 } : slot;
  return {
    last,
    run: {
      ...installed,
      evidence: installed.slot_authority.filter(({ agent }) => agent !== last.agent).map((slot) => ({
        protocolVersion: 6, agent: slot.agent, slot_id: slot.slot_id, attempted: slot.attempted,
        request_id: slot.request_id, context_digest: slot.context_digest, prior_assessments, new_findings: [] })),
      slot_authority: [exhaust(first), ...rest.map(exhaust)],
    },
  };
}
