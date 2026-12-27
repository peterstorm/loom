/**
 * End the engine call of this test process with a signal, without ending the
 * process. The call stays ended: use it in the last test of a file, or after
 * `vi.resetModules()`. `vi.restoreAllMocks()` gives the process back its exit
 * and its stderr.
 */

import { openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import type { CallEnd } from "../../src/orchestration/call-end";
import { canonicalTempDir } from "./canonical-temp-dir";

type ObeyedCall = Readonly<{
  signal: () => void;
  /** What the process would have exited with. */
  status: Promise<unknown>;
  /** The lines the call said as it ended. */
  said: () => readonly unknown[];
}>;

/** Make `callEnd` obey signals. */
export function obeyed(callEnd: CallEnd): ObeyedCall {
  const lines = join(canonicalTempDir("loom-ended-call-"), "stderr");
  const stderr = Object.create(process.stderr, { fd: { value: openSync(lines, "a") } });
  vi.spyOn(process, "stderr", "get").mockReturnValue(stderr);
  const status = new Promise<unknown>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      resolve(code);
      return undefined as never;
    });
  });
  callEnd.obeySignals();
  return {
    signal: () => { process.kill(process.pid, "SIGTERM"); },
    status,
    said: () => readFileSync(lines, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line)),
  };
}
