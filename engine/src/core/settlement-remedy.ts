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
 * A scoped reopening whose judged attempt owes a retry is told how to widen it, for
 * when the work showed that the Finding needs a change the scope forbids
 * (ADR-0189).
 *
 * A distill pass that started from red code is told whose files fail and how
 * to reopen the Task whose code is wrong (ADR-0177).
 *
 * An attempt whose tests fail in files its Task may not change is told which,
 * and how each gets changed when the test must admit the change (ADR-0178).
 *
 * Any settlement also names the Problem Reports its attempt made, and says when
 * some could not be read or were made for another attempt (ADR-0178).
 *
 * Pure.
 */

import { match } from "ts-pattern";
import { describeEnvironmentFixes, receiptFaultOf } from "./attempt-fault";
import { declaredDeletions } from "./declared-deletions";
import { nameRedFiles, type DistillBaselineGap } from "./distill-baseline";
import { ENVIRONMENT_BLOCK_CAP } from "./environment-block-cap";
import { repairInWave } from "./file-repair";
import { describeSettlement } from "./implementation-application";
import type { TaskGraph } from "../types";
import type { ImplementationCompletionTransition } from "./implementation-completion";
import { escalationRemedy } from "./implementation-window";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { OutsideTest } from "./outside-tests";
import { samePlanPath } from "./plan-path-match";
import type { CollectedReports } from "./problem-report-collection";
import { settledReportsNotice } from "./problem-report-state";
import { isAttestationDriftFailureKind } from "./proof-obligations";
import { wideningNote } from "./reopening-rescope";
import { offeredCommand, rescopeOffer } from "./rescope-offer";
import { quoteShellArgument } from "./shell-quoting";
import { isolatesAttempts } from "./verification-manifest";

/** A settled transition: every Oracle outcome but an ignored delivery. */
export type SettledTransition = Exclude<ImplementationCompletionTransition, { kind: "ignored" }>;

/**
 * A settlement as it was applied: what settled, the graph it settled in, what
 * became of the attempt's Problem Reports, and the failing test files the Task
 * may not change, absent when none is known.
 */
export type AppliedSettlement = Readonly<{
  state: TaskGraph;
  transition: SettledTransition;
  reports: CollectedReports;
  outsideTests?: NonEmpty<OutsideTest>;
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

/** Why a distill pass's starting code was refused (ADR-0177), or null when that is not what the attempt failed for. */
const distillBaselineGap = ({ failures }: JudgedSettlement): DistillBaselineGap | null =>
  failures.flatMap((failure) =>
    failure.kind === "proof-obligation-failure" && failure.failure.kind === "distill-baseline-unproven" ? [failure.failure.gap] : []).at(0) ?? null;

/** What a refused gap says of the Wave's code, ending in the reopening it asks for, or null when no code was judged. */
function redCodeStatement(waveTasks: AppliedSettlement["state"]["tasks"], gap: DistillBaselineGap): string | null {
  return match(gap)
    .with({ kind: "baseline-red" }, ({ files }) => {
      const owners = waveTasks.flatMap(({ id, file_list }) => {
        const declared = files.filter((file) => (file_list ?? []).some((entry) => samePlanPath(entry, file)));
        return declared.length === 0 ? [] : [`${id} declares ${nameRedFiles(declared)}`];
      });
      return `The Wave's own code is red, not the pass: before its first edit, its runs showed ${nameRedFiles(files)} failing` +
        `${owners.length === 0 ? "" : ` (${owners.join("; ")})`}. Reopen the Task whose code is wrong`;
    })
    .with({ kind: "baseline-run-failed" }, ({ run, exit }) =>
      `The pass's last test run before its first edit exited ${exit} and reported no test results: ${run.command.replace(/\s+/gu, " ")}. ` +
      "Run it again yourself. If the Wave's code breaks it (it does not compile, say), reopen the Task whose code is wrong")
    .with({ kind: "baseline-not-rerun" }, ({ files }) =>
      `The attempt before found the Wave's own code red, and this one ran no test${files.length === 0 ? "" : ` of ${nameRedFiles(files)}`} ` +
      "before its first edit to show otherwise. If it is still red, reopen the Task whose code is wrong")
    .with({ kind: "ledger-unavailable" }, () => null)
    .exhaustive();
}

/**
 * How to go on when the Wave's code was red before the distill pass touched
 * it (ADR-0177), or null when that is not why it failed. The pass may not fix
 * the code, so the Task whose code is wrong is reopened first. Which one that
 * is, the operator judges: a failing file's declarer need not be the Task that
 * broke it.
 */
function redBaselineRemedy(taskId: string, state: AppliedSettlement["state"], judged: JudgedSettlement): string | null {
  const gap = distillBaselineGap(judged);
  const wave = state.tasks.find(({ id }) => id === taskId)?.wave;
  if (gap === null || wave === undefined) return null;
  const statement = redCodeStatement(state.tasks.filter((task) => task.wave === wave && task.id !== taskId), gap);
  return statement === null ? null : `${statement}: ` +
    `helper orchestration reopen-task --wave ${wave} --task '<the Task whose code is wrong>' --reason '<which test fails and why>'; ` +
    `once it is implemented, dispatch ${taskId} again`;
}

/** How to widen the scoped reopening Task `taskId` still carries, or null when it carries none. */
function wideningRemedy(taskId: string, state: AppliedSettlement["state"]): string | null {
  const task = state.tasks.find(({ id }) => id === taskId);
  return task === undefined ? null : wideningNote(task);
}

/**
 * The next step after `transition` settled Task `taskId`'s attempt, or null
 * when the lineage simply goes on (implemented, or a judged retry whose
 * appendix already names its failures). A judged retry that records
 * attestation drift is terminal (the lineage projection escalates it), so it
 * names the remedy like every other escalation. A judged failure that is only
 * about files left as they were names their remedy too, and so does a distill
 * pass over a red baseline, after the remediation when it escalated. A judged
 * retry under a reopen scope names its widening; an escalation ended the scope.
 */
function outcomeRemedy(taskId: string, { state, transition }: AppliedSettlement): string | null {
  const escalated = ({ receipt }: SettledTransition): string =>
    `${taskId} is escalated: ${escalationRemedy({ taskId, receiptId: receipt.receiptId, fault: receiptFaultOf(receipt) })}`;
  // The two never meet: a Distill Task owes no file a change.
  const judgedRemedy = (judged: JudgedSettlement): string | null =>
    unchangedFilesRemedy(taskId, state, judged) ?? redBaselineRemedy(taskId, state, judged);
  return match(transition)
    .with({ kind: "implemented" }, () => null)
    .with({ kind: "retry-required", basis: "judged" }, (retry) =>
      retry.receipt.failureKinds.some(isAttestationDriftFailureKind) ? escalated(retry) : judgedRemedy(retry) ?? wideningRemedy(taskId, state))
    .with({ kind: "retry-required", basis: "agent-fault" }, () =>
      `the agent's own fault consumed semantic attempt 1 of ${taskId}; its retry's appendix names the fault`)
    .with({ kind: "escalation-required", basis: "judged" }, (escalation) => {
      const remedy = judgedRemedy(escalation);
      return `${escalated(escalation)}${remedy === null ? "" : `. ${remedy}`}`;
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

/** The most failing files any repair is offered for: a brief, a reopening or a rescope. A change that breaks more than this is more likely wrong itself. */
const MAX_OFFERED_FILES = 10;

const failedItsTests = ({ failures }: JudgedSettlement): boolean =>
  failures.some((failure) => failure.kind === "proof-obligation-failure" && failure.failure.kind === "regression-tests-failed");

/**
 * How each of `files` gets changed when a test in it must admit the change of
 * Task `taskId`: by the Task of its Wave that lists it, as for a Problem
 * Report, else by the Task itself once it is given the file.
 */
function outsideTestRepairs(taskId: string, state: TaskGraph, files: readonly string[]): readonly string[] {
  const wave = state.tasks.find(({ id }) => id === taskId)?.wave;
  const judged = files.map((file) => ({ file, inWave: wave === undefined ? null : repairInWave(state, wave, file) }));
  const listed = judged.flatMap(({ file, inWave }) => (inWave === null ? [] : [`for ${file}, ${inWave}`]));
  const unlisted = nonEmpty(judged.flatMap(({ file, inWave }) => (inWave === null ? [file] : [])));
  if (unlisted === null) return listed;
  const offer = rescopeOffer(state, taskId, unlisted);
  return [...listed, ...(offer.kind === "addable" ? [offeredCommand(offer)] : []), ...offer.barred];
}

/** The failing names no repository path is known for, counted, with who may own each. No command names them. */
function unplacedStatement(taskId: string, unplaced: readonly OutsideTest[]): string {
  const named = unplaced.flatMap(({ names, unfinishedOwners }) =>
    names.map((name) => (unfinishedOwners.length === 0 ? name : `${name} (perhaps of ${unfinishedOwners.join(" or ")})`)));
  return `${named.length} failing test file name(s) outside the list of ${taskId} could not be placed in the repository, so no command is offered for them: ${nameRedFiles(named)}`;
}

/**
 * The failing test files a judged attempt may not change (ADR-0178), and how
 * each gets changed if it must be, or null when it did not fail for its tests
 * or no such file is known. Whether the change or the test is wrong, the
 * reader judges.
 */
function outsideTestsRemedy(taskId: string, { state, transition, outsideTests }: AppliedSettlement): string | null {
  if (outsideTests === undefined || !("basis" in transition) || transition.basis !== "judged" || !failedItsTests(transition)) return null;
  const files = outsideTests.flatMap((test) => (test.kind === "placed" ? [test.path] : []));
  const unplaced = outsideTests.filter(({ kind }) => kind === "unplaced");
  const tooMany = outsideTests.length > MAX_OFFERED_FILES;
  return [
    ...(files.length === 0 ? [] : [`Its tests failed in files ${taskId} may not change: ${nameRedFiles(files)}`]),
    ...(unplaced.length === 0 ? [] : [unplacedStatement(taskId, unplaced)]),
    ...(tooMany ? ["That many point at the change itself"] : []),
    ...(tooMany || files.length === 0 ? [] : [
      `If its change is wrong, the next attempt fixes that. If a test must admit the change: ${outsideTestRepairs(taskId, state, files).join("; ")}`,
    ]),
  ].join(". ");
}

/**
 * What follows Task `taskId`'s settlement: the remedy of its outcome, the
 * failing tests it may not change, then the Problem Reports the attempt made
 * and those that could not be recorded (ADR-0178), whatever the outcome. Null
 * when there is none of them.
 */
export function settlementRemedy(taskId: string, settlement: AppliedSettlement): string | null {
  const reports = settledReportsNotice(settlement.state, settlement.transition.receipt.authorityDigest, settlement.reports);
  return [outcomeRemedy(taskId, settlement), outsideTestsRemedy(taskId, settlement), reports].filter((part) => part !== null).join(". ") || null;
}

/** A settlement as a harness reports it: what settled, then what follows it. */
export function reportSettlement(taskId: string, settlement: AppliedSettlement): string {
  const remedy = settlementRemedy(taskId, settlement);
  return `${describeSettlement(settlement.transition)}${remedy === null ? "" : `. ${remedy}`}`;
}
