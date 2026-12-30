/**
 * A receipt the recorder could not read, and what the agent is told of it.
 *
 * `helper run-tests` and `helper report-problem` print a receipt as their last
 * output line, and the recorder mints a fact from it. A helper that succeeded
 * told its agent so. When its receipt then cannot be read, no fact exists and
 * nobody else would say it: the Task is refused later for a run it did make, or
 * the operator never hears of the problem.
 *
 * Every harness tells the agent in these words: Claude Code as the call's
 * `additionalContext`, Pi in the tool result, which is also what a `claude` or
 * `agy` in the place of a Pi child is told.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

/** The helpers whose last output line is a receipt the recorder mints a fact from. */
export const RECEIPT_HELPERS = ["run-tests", "report-problem"] as const;

export type ReceiptHelper = (typeof RECEIPT_HELPERS)[number];

/** A helper call that succeeded and minted nothing, and why its receipt was refused. */
export type UnreadReceipt = Readonly<{ helper: ReceiptHelper; error: string }>;

/** What the missing fact means for the agent that made the call. */
const WITHOUT_THE_FACT: Readonly<Record<ReceiptHelper, string>> = Object.freeze({
  "run-tests": "The run proves nothing for your Task",
  "report-problem": "The operator is not told of the problem",
});

/**
 * One line for each lost receipt, or null when there is none. The advice is the
 * call's own command: only the bare form reaches here, Loom admitted it a moment
 * ago, and to repeat it is safe (a report made twice is recorded once).
 */
export function unreadReceiptNotice(unread: readonly UnreadReceipt[]): string | null {
  if (unread.length === 0) return null;
  return unread.map(({ helper, error }) =>
    `Loom did not record this \`helper ${helper}\` call: ${error}. ${WITHOUT_THE_FACT[helper]}, although the command succeeded. ` +
    "Run the same command again, unchanged. If Loom says this again, say in your final message that the call was not recorded, and why.").join("\n");
}
