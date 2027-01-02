/** What a real bash prints for a line that a test hands it. */
import { spawnSync } from "node:child_process";
import { expect } from "vitest";

/** What `bash` prints for `line`, given `input`. It has to end by itself, and to find the programs it names: of one that was
 *  stopped, that never began, or that has no such program (126, 127), "it ran nothing" says nothing. */
export function finished(bash: string, line: string, input: string, cwd?: string): string {
  const { error, signal, status, stdout } = spawnSync(bash, ["-c", line], { encoding: "utf-8", input, cwd, timeout: 10_000, killSignal: "SIGKILL" });
  expect({ line, input, error, signal, isMissing: status === 126 || status === 127 }).toEqual({ line, input, error: undefined, signal: null, isMissing: false });
  return stdout;
}
