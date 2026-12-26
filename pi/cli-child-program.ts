/**
 * What the process that judges a CLI program as a Pi child needs to know of the
 * program (port of `pi/cli-child-host.ts`). ADR-0184, ADR-0186. Its two adapters
 * are `pi/claude-child-program.ts` and `pi/agy-child-program.ts`.
 */

import type { JudgedWork } from "../engine/src/core/cli-backend";
import type { ChildDialect } from "../engine/src/core/cli-child-dialect";
import type { CliChildJob } from "../engine/src/core/cli-child-report";
import { programPath } from "../engine/src/utils/cli-login";
import { planEnvironment, type CliLineShows, type CliProcessEnd, type CliProcessRequest } from "./cli-process";

export type CliChildSetup = Readonly<{
  /** Its `directory` takes the files the program needs. */
  job: CliChildJob;
  /** Where the program works: an attempt's worktree, or for one that only reads where a Pi child would. */
  root: string;
  /** The project that folder belongs to. */
  project: string;
  /** What the program is asked, with all the extension tells the child. */
  prompt: string;
  /** The command its hooks run. */
  hookCommand: string;
}>;

/** How the program itself ended: `unable` when it never got to work, which would be so the next time too. */
export type CliChildVerdict = Readonly<{ kind: "finished" }> | Readonly<{ kind: "unable" | "fault"; reason: string }>;

export type CliChildProgram = Readonly<{
  /**
   * Its hooks and stream; the calls are to run in `root`. A long result the program
   * cut short is put back whole for an implementer, whose tests it proves. For work
   * that reads it stays as the model saw it, since it proves what was read.
   */
  dialect: (root: string, work: JudgedWork) => ChildDialect;
  /** How it is started, once its files are written. */
  launch: (setup: CliChildSetup) => Pick<CliProcessRequest, "command" | "args" | "env"> & Readonly<{ input: string }>;
  lineShows: (line: string) => CliLineShows;
  verdict: (end: CliProcessEnd) => CliChildVerdict;
}>;

/** The child's own environment, with a shell that reads the file which confines its commands, whatever the user's own is. */
export const childEnvironment = (): ReturnType<typeof planEnvironment> =>
  ({ ...planEnvironment(process.env), SHELL: programPath("bash", process.env) ?? "/bin/bash" });
