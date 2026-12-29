/**
 * How often each agent's stop was blocked, one count per agent and per thing a
 * stop can block over: every stop check, and a phase agent's artifact
 * (ADR-0202). A count lives in a file beside the other per-agent runtime
 * files, never in the TaskGraph.
 *
 * The shells take their counters as a port: `StopCheckBlockCounters` for the
 * stop checks, `PhaseEndBlockCounter` for a phase end. This module holds three
 * adapters: the file adapter of both; `selfHeldBlockCounters`, the same files
 * for a process that holds its own agent, which also remembers what it counted
 * and never clears; and the one that keeps nothing. `clearAgentBlocks` forgets
 * every count of an agent that has ended.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STOP_CHECK_NAMES, type StopCheckBlockCount, type StopCheckBlockCounters, type StopCheckName } from "../../core/affected-stop-check-types";
import { subagentDir } from "../../config";
import { describeCause } from "../../utils/describe-cause";

/** How often one phase agent's stop was blocked over its artifact. `record` and `clear` throw when the count cannot be kept. */
export type PhaseEndBlockCounter = Readonly<{
  issued: (agentKey: string) => StopCheckBlockCount;
  record: (agentKey: string, blocks: number) => void;
  clear: (agentKey: string) => void;
}>;

/** A counter no block was ever written to: the count every check starts from. */
export const NO_BLOCKS_ISSUED: StopCheckBlockCount = Object.freeze({ kind: "count", blocks: 0 });

type BlockCounterName = StopCheckName | "phase-end";

/** Each counter has its own file, so the caps are independent. */
function counterPath(counter: BlockCounterName, agentKey: string): string {
  return join(subagentDir(), `${agentKey.replace(/[^A-Za-z0-9._-]/g, "_")}.${counter}-stop-check.json`);
}

function readBlocks(counter: BlockCounterName, agentKey: string): StopCheckBlockCount {
  const path = counterPath(counter, agentKey);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? NO_BLOCKS_ISSUED
      : { kind: "unreadable", reason: `${path}: ${describeCause(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: "unreadable", reason: `${path} is not JSON: ${describeCause(error)}` };
  }
  const blocks = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).blocks : undefined;
  return typeof blocks === "number" && Number.isSafeInteger(blocks) && blocks >= 0
    ? { kind: "count", blocks }
    : { kind: "unreadable", reason: `${path} carries no non-negative integer "blocks"` };
}

function writeBlocks(counter: BlockCounterName, agentKey: string, blocks: number): void {
  const path = counterPath(counter, agentKey);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ blocks }), { mode: 0o600 });
}

const clearBlocks = (counter: BlockCounterName, agentKey: string): void => rmSync(counterPath(counter, agentKey), { force: true });

/** The stop checks' counters as files beside the agent's other runtime files. */
export const FILE_BLOCK_COUNTERS: StopCheckBlockCounters = Object.freeze({
  issued: readBlocks,
  record: writeBlocks,
  clear: clearBlocks,
});

/** A phase end's counter, kept as the stop checks' are. */
export const FILE_PHASE_END_BLOCK_COUNTER: PhaseEndBlockCounter = Object.freeze({
  issued: (agentKey: string) => readBlocks("phase-end", agentKey),
  record: (agentKey: string, blocks: number) => writeBlocks("phase-end", agentKey, blocks),
  clear: (agentKey: string) => clearBlocks("phase-end", agentKey),
});

/**
 * The same file counters for a process that holds its own agent open: a Pi
 * child (ADR-0216). It outlives its stops, so it remembers what it counted. A
 * count that reads lower was lost, and is unreadable rather than a smaller
 * number that would hold the agent without end. It never clears one, because
 * another extension may continue an agent this one let go; `clearAgentBlocks`
 * does that once the agent has ended.
 */
export function selfHeldBlockCounters(): Readonly<{ checks: StopCheckBlockCounters; phaseEnd: PhaseEndBlockCounter }> {
  const counted = new Map<string, number>();
  const issued = (counter: BlockCounterName, agentKey: string): StopCheckBlockCount => {
    const read = readBlocks(counter, agentKey);
    const here = counted.get(counterPath(counter, agentKey)) ?? 0;
    return read.kind === "count" && read.blocks < here
      ? { kind: "unreadable", reason: `the count was lost: it reads ${read.blocks} and this process counted ${here}` }
      : read;
  };
  const record = (counter: BlockCounterName, agentKey: string, blocks: number): void => {
    writeBlocks(counter, agentKey, blocks);
    counted.set(counterPath(counter, agentKey), blocks);
  };
  return Object.freeze({
    checks: Object.freeze({ issued, record, clear: () => undefined }),
    phaseEnd: Object.freeze({
      issued: (agentKey: string) => issued("phase-end", agentKey),
      record: (agentKey: string, blocks: number) => record("phase-end", agentKey, blocks),
      clear: () => undefined,
    }),
  });
}

/** Forget every count of an agent that has ended. Why each one that stays could not be removed. */
export function clearAgentBlocks(agentKey: string): readonly string[] {
  const counters: readonly BlockCounterName[] = [...STOP_CHECK_NAMES, "phase-end"];
  return counters.flatMap((counter) => {
    try {
      clearBlocks(counter, agentKey);
      return [];
    } catch (error) {
      return [describeCause(error)];
    }
  });
}

/** Counters that are never kept: every check reads no block issued. */
export const UNKEPT_BLOCK_COUNTERS: StopCheckBlockCounters = Object.freeze({
  issued: () => NO_BLOCKS_ISSUED,
  record: () => undefined,
  clear: () => undefined,
});
