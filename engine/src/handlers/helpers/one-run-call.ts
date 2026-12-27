/**
 * Shell: do an operation's work on a run as the one call that has it
 * (loom#539, ADR-0201). Only `asTheRunsOneCall` makes a `Claimed` value, so a
 * function that takes one cannot be reached without the run.
 */

import { describeRunCallRefusal, runCallTakeNotice, type RunCallOperation } from "../../core/run-call";
import { claimRunCall, runCallRecordPath } from "../../orchestration/run-call";
import type { RunDirHandle } from "../../orchestration/run-directory-handle";
import type { HookResult } from "../../types";
import { describeCause } from "../../utils/describe-cause";

const CLAIMED: unique symbol = Symbol("loom.claimed-run");

/** What an operation bound, on a run this call has. */
export type Claimed<Bound> = Bound & Readonly<{ [CLAIMED]: true }>;

/**
 * Why a run may not be advanced: an operator abandoned it, or its abandonment
 * marker cannot be read. Null for a live run.
 */
export function abandonedRunRefusal(handle: RunDirHandle): string | null {
  const abandonment = handle.readAbandonment();
  if (!abandonment.ok) return abandonment.error.message;
  if (abandonment.value === null) return null;
  const { supersededBy, reason } = abandonment.value;
  const [label, next] = supersededBy === null
    ? ["not superseded", "start a fresh run with a new --run id: a run replays the results it recorded, so an engine fix never re-judges them"]
    : [`superseded by ${supersededBy}`, `advance ${supersededBy}, which replaced it`];
  return `run ${handle.runId} was abandoned (${label}): ${reason}. \`inspect\` still reads its evidence; ${next}`;
}

const say = (notice: object): void => { process.stderr.write(`${JSON.stringify(notice)}\n`); };

/**
 * Do `work` on the run `bound` names, or refuse because another call has it.
 * An abandonment is looked for again once the run is taken: the call that had
 * it before may have been `abandon`. A record that cannot be removed afterwards
 * is said on stderr and changes no answer: it stops nobody once this process
 * has ended.
 */
export async function asTheRunsOneCall<Bound extends Readonly<{ handle: RunDirHandle }>>(
  bound: Bound,
  operation: RunCallOperation,
  work: (claimed: Claimed<Bound>) => Promise<HookResult>,
): Promise<HookResult> {
  const { handle } = bound;
  const { runId, runDirectory } = handle;
  const claim = await claimRunCall(runDirectory, operation);
  if (!claim.ok) {
    return { kind: "error", message: describeRunCallRefusal(runId, claim.error, runCallRecordPath(runDirectory)) };
  }
  const held = claim.value;
  const taken = runCallTakeNotice(runId, held.why);
  if (taken !== null) say(taken);
  if (held.kind === "unrecorded") {
    say({ kind: "run-call-unrecorded", runId, reason: held.reason, note: "this call is not on record, so another call on the run is not refused meanwhile" });
  }
  try {
    const abandoned = operation === "abandon" ? null : abandonedRunRefusal(handle);
    return abandoned === null ? await work({ ...bound, [CLAIMED]: true }) : { kind: "error", message: abandoned };
  } finally {
    if (held.kind === "recorded") {
      await held.release().catch((cause: unknown) => { say({ kind: "run-call-not-released", runId, reason: describeCause(cause) }); });
    }
  }
}
