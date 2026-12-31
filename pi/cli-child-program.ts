/**
 * What the process that judges a CLI program as a Pi child needs to know of the
 * program (port of `pi/cli-child-host.ts`). ADR-0184, ADR-0186. Its two adapters
 * are `pi/claude-child-program.ts` and `pi/agy-child-program.ts`.
 */

import type { ChildDialect } from "../engine/src/core/cli-child-dialect";
import type { CliChildJob, CliChildReport } from "../engine/src/core/cli-child-report";
import { programPath } from "../engine/src/utils/cli-login";
import type { CallHookCommand, EndHookCommand } from "./cli-child-bridge";
import { planEnvironment, type CliLineShows, type CliProcessEnd, type CliProcessRequest } from "./cli-process";

export type CliChildSetup = Readonly<{
  /** Its `directory` takes the files the program needs. */
  job: CliChildJob;
  /** Where the program works: an attempt's worktree, or for one that does not implement where a Pi child would. */
  root: string;
  /** The project that folder belongs to. */
  project: string;
  /** What the program is asked, with all the extension tells the child. */
  prompt: string;
  hookCommand: CallHookCommand;
  /** For a program that asks before it ends. */
  endCommand: EndHookCommand;
}>;

/** How the program itself ended: `unable` when it never got to work, which would be so the next time too, with this model or with any. */
export type CliChildVerdict = Readonly<{ kind: "finished" }> | Exclude<CliChildReport, { kind: "messages" }>;

export type CliChildProgram = Readonly<{
  /** Its hooks and stream; the calls are to run in `root`. */
  dialect: (root: string) => ChildDialect;
  /** How it is started, once its files are written. */
  launch: (setup: CliChildSetup) => Pick<CliProcessRequest, "command" | "args" | "env"> & Readonly<{ input: string }>;
  lineShows: (line: string) => CliLineShows;
  verdict: (end: CliProcessEnd) => CliChildVerdict;
}>;

/** The child's own environment, with a shell that reads the file which confines its commands, whatever the user's own is. */
export const childEnvironment = (): ReturnType<typeof planEnvironment> =>
  ({ ...planEnvironment(process.env), SHELL: programPath("bash", process.env) ?? "/bin/bash" });
