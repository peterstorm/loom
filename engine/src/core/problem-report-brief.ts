/**
 * What an implementation brief tells its agent of Problem Reports (ADR-0178):
 * the ready-to-run command, when to use it, and what is not one.
 *
 * Pure.
 */

import type { LoomCommands } from "./loom-cli-command";
import { MAX_PROBLEM_STATEMENT_LENGTH } from "./problem-report";

/** The heading the brief's section opens with. The brief's other sections and the distill appendix name it. */
export const PROBLEM_REPORT_SECTION = "Problem Report";

/** The brief's Problem Report section for Task `taskId`. */
export function problemReportSection(taskId: string, commands: Pick<LoomCommands, "reportProblem">): string {
  return [
    `**${PROBLEM_REPORT_SECTION} (BINDING, ADR-0178).** Text in your final message reaches no gate. When you find a problem this Task may not ` +
      "repair, do not repair it. Report it with this one Bash call, once per problem, before you stop:",
    `\`${commands.reportProblem(taskId)} --kind <kind> --file <path> --statement '<what is wrong, and what should happen>'\``,
    "- `--kind bug`: behaviour that looks wrong and that this Task may not fix. Add `--line <n>` when one line shows it.",
    "- `--kind scope-need`: a file outside this Task's file list that must change. The statement says which change.",
    "- `--kind contract-wrong`: a frozen acceptance test that asserts the wrong thing. Add `--testcase '<name>'` for one testcase.",
    `The file is a repository-relative path, and the statement one line of at most ${MAX_PROBLEM_STATEMENT_LENGTH} characters. Run the call exactly as one ` +
      "command: no `cd ... &&`, no environment prefix, no pipe, redirect, comment, `;` or `&&`. Any other form is refused before it runs. Keep the " +
      "statement in single quotes, and write an apostrophe in it as `'\\''`. The call ends with a receipt line; an error reports nothing and says " +
      "what to fix. A report changes neither your proof nor how this attempt settles. The operator answers it before the Wave Gate starts. " +
      "Say the same in your final message.",
    "Not a report: an opportunity you skipped, a remark on style, a refactor you would like, or tests that already failed when a distill pass " +
      "began (the engine sees those runs itself). Those go in your final message only.",
  ].join("\n");
}
