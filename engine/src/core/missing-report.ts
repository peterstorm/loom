/**
 * What a command left at its report path instead of a new report, and what to
 * do about it (loom#240): the one wording of the Wave Gate, the stop checks,
 * `helper run-tests` and critical remediation. Pure.
 */

import { match } from "ts-pattern";

/** `stale-file`: a file that stood there before the run, untouched by it. */
const FOUND_INSTEAD = Object.freeze(["nothing", "stale-file", "not-a-file"] as const);
export type FoundInstead = (typeof FOUND_INSTEAD)[number];

/** A report path without a new report. `found` is absent in a result or an event an earlier engine recorded, which did not say. */
export type MissingReport = Readonly<{ kind: "missing"; path: string; found?: FoundInstead }>;

/** How the command's process ended: null for what it did not end by, both null when that was not observed. */
export type CommandEnd = Readonly<{ exitCode: number | null; signal: string | null }>;

export const parseFoundInstead = (raw: unknown): FoundInstead | null => FOUND_INSTEAD.find((found) => found === raw) ?? null;

/** What stands at the path, as a clause. */
export const missingReportFact = ({ path, found }: MissingReport): string =>
  match(found)
    .with("nothing", () => `nothing is at ${path}`)
    .with("stale-file", () => `the file at ${path} is from before the run`)
    .with("not-a-file", () => `what is at ${path} is not a regular file`)
    .with(undefined, () => `no new report is at ${path}`)
    .exhaustive();

/** The path is the manifest's and Loom makes its directory, so the command is what is left to correct. */
export const REPORT_REMEDY = "the command must write its report to exactly that path, which counts from the repository root and not from the " +
  "command's `cwd`; Loom creates the directory; see docs/verification.md, \"When a report is missing\"";

/** What to look at: the report's path only after a clean exit, because a command that failed may never have come to its report. */
function whatToDo({ exitCode, signal }: CommandEnd): string {
  if (signal !== null) return `the command was ended by ${signal}, and its own output explains it`;
  if (exitCode === null) return "how the command ended was not observed";
  return exitCode === 0 ? REPORT_REMEDY : `the command ended with exit code ${exitCode}, and its own output explains it`;
}

export const describeMissingReport = (missing: MissingReport, end: CommandEnd): string => `${missingReportFact(missing)}; ${whatToDo(end)}`;
