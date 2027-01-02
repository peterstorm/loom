/**
 * A helper call that no fact was recorded of, and what the agent is told of it.
 *
 * `helper run-tests` and `helper report-problem` print a receipt as their last
 * output line, and the recorder mints a fact from it. A helper that succeeded
 * told its agent so, and one that went to the background was launched without a
 * complaint. When no fact comes of it, nobody else would say it: the Task is
 * refused later for a run it did make, or the operator never hears of the
 * problem.
 *
 * When the call can be attributed to an agent, that agent is told in these words,
 * on every harness: by Claude Code as the call's `additionalContext`, by Pi in the
 * tool result, which is also how a `claude` or `agy` in the place of a Pi child is
 * told.
 *
 * Pure module: no I/O, no clock, no randomness.
 */

import { match } from "ts-pattern";

/** The helpers whose last output line is a receipt the recorder mints a fact from. */
export const RECEIPT_HELPERS = ["run-tests", "report-problem"] as const;

export type ReceiptHelper = (typeof RECEIPT_HELPERS)[number];

/**
 * Why no fact came of a helper call. Each has a remedy of its own:
 * - `unparsed`: the last output line is no receipt, for `error`.
 * - `output-cut`: the harness kept only the head of a long output, and the rest
 *   could not be read back, for `detail`. The same command prints as much again.
 * - `background`: the call returned before its command ended.
 * - `not-stored`: the recorder failed, for `error`.
 */
export type LostReceiptCause =
  | Readonly<{ kind: "unparsed"; error: string }>
  | Readonly<{ kind: "output-cut"; detail: string }>
  | Readonly<{ kind: "background" }>
  | Readonly<{ kind: "not-stored"; error: string }>;

/** A helper call that did not fail and minted nothing, and why. */
export type UnreadReceipt = Readonly<{ helper: ReceiptHelper; cause: LostReceiptCause }>;

/** `unread` of a call whose output was cut for `detail`: that is then why a receipt did not parse. */
export const withCutOutput = (unread: readonly UnreadReceipt[], detail: string): readonly UnreadReceipt[] =>
  unread.map((lost) => lost.cause.kind === "unparsed" ? { helper: lost.helper, cause: { kind: "output-cut", detail } } : lost);

/** What the missing fact means for the agent that made the call. */
const WITHOUT_THE_FACT: Readonly<Record<ReceiptHelper, string>> = Object.freeze({
  "run-tests": "The run proves nothing for your Task",
  "report-problem": "The operator is not told of the problem",
});

/** How the agent makes the helper print less. */
const TO_PRINT_LESS: Readonly<Record<ReceiptHelper, string>> = Object.freeze({
  "run-tests": "name fewer test files in each call",
  "report-problem": "state the problem in fewer words",
});

const SAY_IT = "say in your final message that the call was not recorded, and why.";
const REPEAT = `Run the same command again, unchanged. If Loom says this again, ${SAY_IT}`;

/** What happened, what it means and what to do. */
function told({ helper, cause }: UnreadReceipt): string {
  const [why, remedy] = match(cause)
    .returnType<readonly [string, string]>()
    .with({ kind: "unparsed" }, ({ error }) => [error, `, although the command succeeded. ${REPEAT}`])
    .with({ kind: "output-cut" }, ({ detail }) => [
      detail,
      `, although the command succeeded. The same command would print as much again, so do not repeat it unchanged: ${TO_PRINT_LESS[helper]}. ` +
        `If that is not possible, or Loom says this again, ${SAY_IT}`,
    ])
    .with({ kind: "background" }, () => [
      "it went to the background, and Loom records only a call that ended in the foreground",
      ". Stop it or let it end, then run the same command in the foreground, with a timeout long enough for it to end.",
    ])
    .with({ kind: "not-stored" }, ({ error }) => [`Loom could not store the record (${error})`, `, although the command succeeded. ${REPEAT}`])
    .exhaustive();
  return `Loom did not record this \`helper ${helper}\` call: ${why}. ${WITHOUT_THE_FACT[helper]}${remedy}`;
}

/**
 * One line for each lost receipt, or null when there is none. Where the advice
 * is the call's own command, only the bare form reaches here, Loom admitted it a
 * moment ago, and to repeat it is safe (a report made twice is recorded once).
 */
export const unreadReceiptNotice = (unread: readonly UnreadReceipt[]): string | null =>
  unread.length === 0 ? null : unread.map(told).join("\n");
