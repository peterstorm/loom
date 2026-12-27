/**
 * Tells on stderr how a running completion suite goes (loom#257), one JSON line
 * per event, like the gate's other diagnostic lines. Following a suite never
 * changes what it decides: a line that cannot be written is dropped.
 */

import { writeSync } from "node:fs";
import type { OrchestrationRunId } from "../../core/orchestration-contract";
import { suiteProgressLine, type SuiteCheckEnd, type SuiteProgress, type SuiteStep } from "../../core/wave-suite-progress";

/** The clock (epoch milliseconds), and where a line goes; a test hands in fakes. */
export type SuiteFollowerPorts = Readonly<{ now: () => number; writeLine: (line: string) => void }>;

/**
 * Production's ports. The write is synchronous on the descriptor, so a reader
 * that is gone (EPIPE) throws here, where it is dropped, and never becomes an
 * `error` event of `process.stderr` that nobody handles.
 */
export const STDERR_FOLLOWER: SuiteFollowerPorts = Object.freeze({
  now: Date.now,
  writeLine: (line: string) => { writeSync(2, `${line}\n`); },
});

export type SuiteFollower = Readonly<{
  /** Run one check, and tell when it starts and how it ended. */
  run: <T>(step: SuiteStep, check: () => T | Promise<T>, endOf: (observed: T) => SuiteCheckEnd) => Promise<T>;
  /** Tell that the pass of an earlier run answers a check. */
  reused: (step: SuiteStep, reusedFrom: OrchestrationRunId) => void;
}>;

export function followSuite({ now, writeLine }: SuiteFollowerPorts): SuiteFollower {
  const tell = (step: SuiteStep, progress: SuiteProgress, atMs: number): void => {
    // Outside the `try`: building the line is total, so a throw there would be a bug, not a reader that is gone.
    const line = suiteProgressLine(step, progress, atMs);
    try {
      writeLine(line);
    } catch {
      // Nobody reads the progress; the action on stdout still says what the suite decided.
    }
  };
  return Object.freeze({
    run: async <T>(step: SuiteStep, check: () => T | Promise<T>, endOf: (observed: T) => SuiteCheckEnd): Promise<T> => {
      const startedMs = now();
      tell(step, { kind: "wave-suite-check-started" }, startedMs);
      const observed = await check();
      const endedMs = now();
      tell(step, { kind: "wave-suite-check-ended", end: endOf(observed), durationMs: endedMs - startedMs }, endedMs);
      return observed;
    },
    reused: (step: SuiteStep, reusedFrom: OrchestrationRunId): void => { tell(step, { kind: "wave-suite-check-reused", reusedFrom }, now()); },
  });
}
