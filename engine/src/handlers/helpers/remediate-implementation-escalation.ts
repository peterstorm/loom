/**
 * Orchestration surface consumer for `escalate-wave-implementation` (D3).
 *
 * `orchestration status` mints an escalation recovery when a Task exhausts
 * semantic attempt 2 (or an attestation attempt drifts), but nothing consumed it: the operator was told to
 * "escalate" with no escalation mechanism, and the only exit was
 * `populate-task-graph --force`, which resets the entire task ledger. This
 * operation is the sanctioned exit: under the TaskGraph lock it proves the
 * task's attempt lineage is EXACTLY the terminal escalation named by
 * `--receipt`, appends one `escalation-remediated` receipt, and leaves the
 * lineage's prefix authority (history start and predecessor seed) untouched —
 * the walk past the remediation receipt lands on a fresh attempt 1 for the
 * next dispatch, with authority minted on the current tree. Every prior
 * receipt stays in history as the audit trail — the ledger is never reset.
 *
 * The operator action is deliberate and fail-closed: the terminal receipt must
 * be named exactly, a live attempt refuses, and a repeat of the command after
 * the lineage reset refuses again ("no longer escalated") without touching
 * state — the reset happened once.
 *
 * When the escalation ended a scope the Task's reopening granted (comments,
 * refactor or tests), the fresh attempt is a full re-implementation owing the
 * I6 order; the output says so and names the `rescope-reopening` command that
 * restores a comments or refactor scope, or says to reopen the Task when no
 * escalation accounts for the scope's end (ADR-0159). An escalated attestation
 * ends attestation mode the same way, and the output says so (ADR-0188).
 */

import { leftAttestationNote } from "../../core/attestation-mode";
import { remediateImplementationEscalation } from "../../core/implementation-lifecycle";
import { redThenGreenScope } from "../../core/proof-obligations";
import { endedScopeHint, reopenScopeStanding, type EndedScopeHint } from "../../core/reopen-scope-standing";
import { endedScopeNote } from "../../core/reopening-rescope";
import type { TaskId } from "../../core/task-id";
import { taskGraphPath } from "../../config";
import { StateManager } from "../../state-manager";
import type { HookResult } from "../../types";
import { parseTaskReasonArguments } from "./cli-args";
import { renderImplementationLifecycleError } from "./implementation-lifecycle-errors";

const MAX_REMEDIATION_REASON = 512;

/** Parse the operation's exact argument surface; unknown flags fail closed. */
function parseRemediationArgs(args: readonly string[]):
  | Readonly<{ ok: true; value: { taskId: TaskId; terminalReceiptId: string; reason: string } }>
  | Readonly<{ ok: false; message: string }> {
  const parsed = parseTaskReasonArguments(args, {
    operation: "remediate",
    maximumReasonLength: MAX_REMEDIATION_REASON,
    additionalRequired: [{
      flag: "--receipt",
      missingMessage: "remediate requires --receipt <terminal escalation receipt id>",
    }],
  });
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    value: {
      taskId: parsed.value.taskId,
      terminalReceiptId: parsed.value.additionalValues["--receipt"],
      reason: parsed.value.reason,
    },
  };
}

export async function remediateOperation(args: readonly string[]): Promise<HookResult> {
  const parsed = parseRemediationArgs(args);
  if (!parsed.ok) return { kind: "error", message: `remediate: ${parsed.message}` };
  const statePath = taskGraphPath();
  const manager = StateManager.fromPath(statePath);
  if (manager === null) return { kind: "error", message: `remediate: No task graph at ${statePath}` };

  const { taskId, terminalReceiptId, reason } = parsed.value;
  let observedAt;
  let remediationReceiptId;
  let endedScope;
  let leftAttestation;
  try {
    ({ observedAt, remediationReceiptId, endedScope, leftAttestation } = await manager.updateAndReturn((state) => {
      const task = state.tasks.find((candidate) => candidate.id === taskId);
      if (task === undefined) throw new Error(`no Task ${taskId} in the active task graph`);
      const observedAt = new Date().toISOString();
      const command = remediateImplementationEscalation(task, {
        executing: (state.executing_tasks ?? []).includes(taskId),
        terminalReceiptId,
        observedAt,
        scope: redThenGreenScope(state.verification_manifest, state.acceptance_contracts ?? []),
      });
      if (!command.ok) throw new Error(renderImplementationLifecycleError(command.error));
      return {
        state: {
          ...state,
          tasks: state.tasks.map((candidate) => candidate.id === taskId ? command.value.task : candidate),
        },
        value: {
          observedAt,
          remediationReceiptId: command.value.receipt.receiptId,
          endedScope: endedScopeHint(reopenScopeStanding(state, command.value.task), command.value.task),
          leftAttestation: command.value.leftAttestation,
        },
      };
    }));
  } catch (error) {
    return { kind: "error", message: `remediate failed without changing state: ${error instanceof Error ? error.message : String(error)}` };
  }

  reportRemediation({ taskId, terminalReceiptId, remediationReceiptId, observedAt, reason }, endedScope);
  process.stdout.write(leftAttestationNote(leftAttestation === null ? [] : [leftAttestation]));
  return { kind: "allow" };
}

/** The remediation's audit record and what the next dispatch is, with the note on an ended reopen scope when there is one. */
function reportRemediation(
  record: Readonly<{ taskId: TaskId; terminalReceiptId: string; remediationReceiptId: string; observedAt: string; reason: string }>,
  endedScope: EndedScopeHint | null,
): void {
  process.stdout.write(`${JSON.stringify({ kind: "escalation-remediated", ...record }, null, 2)}\n`);
  process.stdout.write(
    `Task ${record.taskId}'s terminal implementation escalation is retired; the next orchestration status offers a fresh ` +
    "attempt-1 dispatch (initial-implementation) with authority minted on the current tree.\n",
  );
  if (endedScope !== null) process.stdout.write(`${endedScopeNote(endedScope)}.\n`);
}
