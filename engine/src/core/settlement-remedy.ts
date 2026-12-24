/**
 * Settlement Remedy (loom#332 C3, ADR-0130): what follows one settled
 * implementation attempt, as both harnesses print it beside the settlement.
 *
 * Running out of attempts always names its remedy: a terminal escalation
 * names the fix for each environment fault its receipt records and the exact
 * `helper orchestration remediate` command; a block below the Environment
 * Block Cap says how many more blocks escalate the Task; an agent fault says
 * the retry names it.
 *
 * An attempt that failed only for leaving declared files as they were is told
 * how to go on when that was right: mark those files, then attest where the
 * attempts share a tree, or dispatch again where each has its own (ADR-0174).
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { describeEnvironmentFixes, receiptFaultOf } from "./attempt-fault";
import { declaredDeletions } from "./declared-deletions";
import { ENVIRONMENT_BLOCK_CAP } from "./environment-block-cap";
import { describeSettlement } from "./implementation-application";
import type { TaskGraph } from "../types";
import type { ImplementationCompletionTransition } from "./implementation-completion";
import { escalationRemedy } from "./implementation-window";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { isAttestationDriftFailureKind } from "./proof-obligations";
import { quoteShellArgument } from "./shell-quoting";
import { isolatesAttempts } from "./verification-manifest";

/** A settled transition: every Oracle outcome but an ignored delivery. */
export type SettledTransition = Exclude<ImplementationCompletionTransition, { kind: "ignored" }>;

/** A settlement as it was applied: what settled, and the graph it settled in. */
export type AppliedSettlement = Readonly<{
  state: Pick<TaskGraph, "tasks" | "verification_manifest">;
  transition: SettledTransition;
}>;

type JudgedSettlement = Extract<SettledTransition, { basis: "judged" }>;

/**
 * The declared files a judged attempt failed for leaving as they were, when
 * that is all it failed for and it did change another file it owed; null
 * otherwise. A file excused for staying as it was (held for a freeze, rescued
 * by its coupled set, a May-Change File) is no change either: an attempt that
 * changed nothing it owed did no work to keep, and
 * a Declared Deletion left in place is work not done, which no mark excuses.
 */
function filesWronglyOwed({ proof, failures }: JudgedSettlement, deletions: readonly string[]): NonEmpty<string> | null {
  const unchanged = failures.flatMap((failure) =>
    failure.kind === "proof-obligation-failure" && failure.failure.kind === "declared-artifact-not-changed" ? [failure.failure.artifact] : []);
  const changedAnother = proof.results.some((result) =>
    result.obligation.kind === "declared-artifact-changed" && result.obligation.mayStayUnchanged !== true &&
    result.state === "satisfied" && result.evidence.kind === "declared-artifact-changed" && result.evidence.basis === undefined);
  const undeleted = unchanged.some((path) => deletions.includes(path));
  return changedAnother && !undeleted && unchanged.length === failures.length ? nonEmpty(unchanged) : null;
}

/**
 * How to go on when files the attempt left alone were right as they were
 * (ADR-0174), or null when that is not why it failed. In a tree the attempts
 * share, the work is there to attest. An isolated attempt's work is in its own
 * worktree, which only a retry continues: an attestation would compare it with
 * the main tree and fail.
 */
function unchangedFilesRemedy(taskId: string, state: AppliedSettlement["state"], judged: JudgedSettlement): string | null {
  const files = filesWronglyOwed(judged, state.tasks.filter(({ id }) => id === taskId).flatMap(declaredDeletions));
  if (files === null) return null;
  const task = `--task ${quoteShellArgument(taskId)}`;
  const mark = `helper orchestration rescope-task ${task} ${files.map((file) => `--may-change-file ${quoteShellArgument(file)}`).join(" ")} ` +
    "--reason '<why they were right already>'";
  const goOn = isolatesAttempts(state.verification_manifest)
    ? "dispatch the Task again"
    : `settle the work as it stands, with no new red-then-green: helper orchestration attest ${task} --reason '<why the work is complete>'`;
  return `It failed only for leaving ${files.join(", ")} unchanged. If that was right, mark what may stay unchanged: ${mark}; then ${goOn}`;
}

/**
 * The next step after `transition` settled Task `taskId`'s attempt, or null
 * when the lineage simply goes on (implemented, or a judged retry whose
 * appendix already names its failures). A judged retry that records
 * attestation drift is terminal (the lineage projection escalates it), so it
 * names the remedy like every other escalation. A judged failure that is only
 * about files left as they were names their remedy too, after the
 * remediation when it escalated.
 */
export function settlementRemedy(taskId: string, { state, transition }: AppliedSettlement): string | null {
  const escalated = ({ receipt }: SettledTransition): string =>
    `${taskId} is escalated: ${escalationRemedy({ taskId, receiptId: receipt.receiptId, fault: receiptFaultOf(receipt) })}`;
  return match(transition)
    .with({ kind: "implemented" }, () => null)
    .with({ kind: "retry-required", basis: "judged" }, (retry) =>
      retry.receipt.failureKinds.some(isAttestationDriftFailureKind) ? escalated(retry) : unchangedFilesRemedy(taskId, state, retry))
    .with({ kind: "retry-required", basis: "agent-fault" }, () =>
      `the agent's own fault consumed semantic attempt 1 of ${taskId}; its retry's appendix names the fault`)
    .with({ kind: "escalation-required", basis: "judged" }, (escalation) => {
      const unchangedFiles = unchangedFilesRemedy(taskId, state, escalation);
      return `${escalated(escalation)}${unchangedFiles === null ? "" : `. ${unchangedFiles}`}`;
    })
    .with({ kind: "escalation-required", basis: "agent-fault" }, escalated)
    .with({ kind: "infrastructure-blocked" }, (blocked) => match(blocked.environmentBlocks)
      .with({ kind: "cap-reached" }, () => escalated(blocked))
      .with({ kind: "below-cap" }, ({ blocks }) => {
        const fixes = describeEnvironmentFixes(receiptFaultOf(blocked.receipt));
        const remaining = ENVIRONMENT_BLOCK_CAP - blocks;
        return `${taskId} may be dispatched again; ${remaining} more consecutive environment block(s) escalate it` +
          (fixes === "" ? "" : `. If the block persists, fix ${fixes}`);
      })
      .exhaustive())
    .exhaustive();
}

/** A settlement as a harness reports it: what settled, then its remedy when one follows. */
export function reportSettlement(taskId: string, settlement: AppliedSettlement): string {
  const remedy = settlementRemedy(taskId, settlement);
  return `${describeSettlement(settlement.transition)}${remedy === null ? "" : `. ${remedy}`}`;
}
