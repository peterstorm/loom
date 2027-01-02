/**
 * A bash >= 4 for differential tests against the real shell, or null when the
 * machine has none. macOS still ships bash 3.2 as `/bin/bash`, which lacks
 * syntax the guard models (brace increments, zero-padded sequences) and
 * mis-parses a here-document inside `$(…)`: it scans the substitution for its
 * closing paren with quote tracking, so an apostrophe in the heredoc body is a
 * syntax error. Pinning against 3.2 would assert those gaps as the contract,
 * so a newer bash is preferred and differential blocks skip when none exists.
 *
 * Versions differ, and a guard has to be right for each. `LOOM_TEST_BASH` names
 * the bash to ask instead of the first one found:
 *
 *   LOOM_TEST_BASH=/path/to/bash-5.2/bin/bash bun x vitest run tests/core/…
 *
 * One that is named and cannot be used is an error: skipped, it would look tested.
 */

import { execFileSync, spawnSync } from "node:child_process";

const majorOf = (bash: string): number =>
  Number(execFileSync(bash, ["-c", 'printf %s "${BASH_VERSINFO[0]}"'], { encoding: "utf-8" }).trim());

function modernBashPath(): string | null {
  const named = process.env["LOOM_TEST_BASH"];
  if (named !== undefined && named !== "") {
    if (majorOf(named) >= 4) return named;
    throw new Error(`LOOM_TEST_BASH is older than bash 4: ${named}`);
  }
  for (const candidate of ["bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/bin/bash"]) {
    try {
      if (majorOf(candidate) >= 4) return candidate;
    } catch {
      // Candidate absent or not executable — try the next one.
    }
  }
  return null;
}

export const MODERN_BASH = modernBashPath();

/** Does `bash` run the command of `${ command; }`? Asked of the shell itself,
 *  not its version: 5.3 does, and every bash before it calls that a bad substitution. */
function runsCommandBraces(bash: string): boolean {
  try {
    return execFileSync(bash, ["-c", 'printf %s "${ printf ran; }"'], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }) === "ran";
  } catch {
    return false;
  }
}

/** Whether `MODERN_BASH` has `${ command; }`; a test that expects it to run one asks this first. */
export const COMMAND_BRACES = MODERN_BASH !== null && runsCommandBraces(MODERN_BASH);

/** What `bash` prints for a script that it parses, or null where it refuses the script. */
function printedOrRefused(bash: string, script: string): string | null {
  const { error, signal, status, stdout } = spawnSync(bash, ["-c", script], { encoding: "utf-8" });
  if (error !== undefined || signal !== null) throw error ?? new Error(`${bash} was stopped by ${signal}`);
  return status === 0 ? stdout : null;
}

/** Whether `MODERN_BASH` drops the braces of a `{…}` that looks like a sequence, is none, and holds a comma: every bash
 *  before 5.3 does (`core/shell-brace-expansion.ts`). */
export const DROPS_RANGE_BRACES = MODERN_BASH !== null && printedOrRefused(MODERN_BASH, "printf %s {x..','}") === "x..,";

/** Whether `MODERN_BASH` takes a `then` right after `[[ … ]]`: bash before 5.2 wants a `;` or a new line there. */
export const THEN_AFTER_CONDITION = MODERN_BASH !== null && printedOrRefused(MODERN_BASH, "if [[ a ]] then printf ran; fi") === "ran";
