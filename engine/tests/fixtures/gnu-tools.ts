/**
 * Whether the machine's `xargs` and `sed` are GNU's, for tests that run what
 * only those have: `xargs -d`, and the `e` command of `sed`, which runs a shell
 * command. BSD's (macOS) have neither, and refuse both as a usage error, so a
 * test that expects a program to run fails there and one that expects none to
 * run proves nothing.
 *
 * Asked of the tools themselves, not of their versions: once, when a test file
 * loads this.
 */

import { spawnSync } from "node:child_process";

/** Does `program` print exactly `printed` when it is given `input`? No when it is missing or refuses its options. */
function prints(program: string, args: readonly string[], input: string, printed: string): boolean {
  const run = spawnSync(program, args, { encoding: "utf-8", input, timeout: 10_000 });
  return run.error === undefined && run.status === 0 && run.stdout === printed;
}

/** Whether `xargs` splits at a character it is told and `sed` runs a command. */
export const GNU_XARGS_AND_SED: boolean =
  prints("xargs", ["-d", "\\n", "-n1", "echo"], "a b\nc", "a b\nc\n") && prints("sed", ["-n", "1e echo ran"], "x\n", "ran\n");
