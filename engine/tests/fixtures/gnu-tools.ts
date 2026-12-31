/**
 * Whether the machine's `xargs` and `sed` are GNU's, for tests that run what
 * only those have: `xargs -d`, and the `e` command of `sed`, which runs a shell
 * command. BSD's (macOS) have neither, and refuse both as a usage error, so a
 * test that expects a program to run fails there and one that expects none to
 * run proves nothing.
 *
 * Asked of the tools themselves, not of their versions: once, when a test file
 * loads this. Only a tool that is missing or that refuses what it is asked is a
 * "no". Any other failure throws, since it would skip those tests unseen.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";

type ToolRun = Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr"> & Readonly<{ error?: NodeJS.ErrnoException }>;

/** How the tools say that they do not know an option, or a command of a `sed` script. */
const REFUSED = /\b(?:illegal|invalid|unknown|unrecognized|unsupported)\b.*\b(?:option|command)\b/i;

/** Did the run print exactly `printed`? No when the tool is missing or refuses what it was asked; anything else throws. */
export function didPrint(run: ToolRun, printed: string): boolean {
  if (run.error?.code === "ENOENT") return false;
  if (run.error === undefined && run.status === 0 && run.stdout === printed) return true;
  if (run.error === undefined && run.status !== null && run.status !== 0 && REFUSED.test(run.stderr)) return false;
  throw new Error(`cannot tell whether the tool is GNU's: ${JSON.stringify({ ...run, error: run.error?.message })}`);
}

const prints = (program: string, args: readonly string[], input: string, printed: string): boolean =>
  didPrint(spawnSync(program, args, { encoding: "utf-8", input, timeout: 10_000 }), printed);

/** Whether `xargs` splits at a character it is told and `sed` runs a command. */
export const GNU_XARGS_AND_SED: boolean =
  prints("xargs", ["-d", "\\n", "-n1", "echo"], "a b\nc", "a b\nc\n") && prints("sed", ["-n", "1e echo ran"], "x\n", "ran\n");
