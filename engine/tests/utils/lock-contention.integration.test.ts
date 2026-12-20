/**
 * loom#399 end to end: a spawn batch as wide as the harness allows is that many
 * hook processes contending for one lock at once. Sixteen real processes each
 * hold the lock for 400 ms, so the last one waits behind 6.4 s of queue: past
 * the old fixed 50 × 100 ms spin, inside the queue-bounded wait (ADR-0155).
 * Every contender must get in, one at a time.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";

const CONTENDERS = 16;
const HOLD_MS = 400;

type Exit = Readonly<{ code: number | null; stderr: string }>;

/** Run one contender: a fresh bun process running `script`. */
function contender(script: string): Promise<Exit> {
  return new Promise((resolveExit, rejectExit) => {
    const child = spawn("bun", ["--eval", script], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit({ code, stderr }));
  });
}

/** The log the contenders wrote, as `enter`/`leave` pairs: no two holders may overlap. */
function assertSerialized(log: string): void {
  const events = log.trim().split("\n").map((line) => line.split(" ")[0]);
  expect(events).toHaveLength(CONTENDERS * 2);
  events.forEach((event, index) => expect(event).toBe(index % 2 === 0 ? "enter" : "leave"));
}

/** How one contender takes a lock: the module it imports and the call that wraps the held section. */
type LockEntry = Readonly<{ name: string; module: string; open: (dir: string) => string }>;

const LOCKS: readonly LockEntry[] = [
  {
    name: "the anchored TaskGraph lock",
    module: "../../src/utils/no-follow-fs.ts",
    open: (dir) => `(await import(MODULE)).withAnchoredDirectoryLock(${JSON.stringify(dir)}, ".task_graph", async () => {`,
  },
  {
    name: "the session roster lock",
    module: "../../src/utils/lock.ts",
    open: (dir) => `(await import(MODULE)).withLock(${JSON.stringify(join(dir, "session.cleanup"))}, async () => {`,
  },
];

describe.skipIf(process.platform === "win32")("loom#399: a wide batch of processes contending for one lock", () => {
  let dir: string;

  beforeEach(() => {
    dir = canonicalTempDir("loom-lock-width-");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(LOCKS)("admits every contender for $name, one at a time", async (lock) => {
    const log = join(dir, "held.log");
    const script = [
      `const MODULE = ${JSON.stringify(new URL(lock.module, import.meta.url).href)};`,
      `const { appendFileSync } = await import("node:fs");`,
      `await ${lock.open(dir)}`,
      `  appendFileSync(${JSON.stringify(log)}, "enter " + process.pid + "\\n");`,
      `  await new Promise((resolve) => setTimeout(resolve, ${HOLD_MS}));`,
      `  appendFileSync(${JSON.stringify(log)}, "leave " + process.pid + "\\n");`,
      `});`,
    ].join("\n");

    const exits = await Promise.all(Array.from({ length: CONTENDERS }, () => contender(script)));

    expect(exits.filter(({ code }) => code !== 0)).toEqual([]);
    assertSerialized(readFileSync(log, "utf-8"));
  }, 45_000);
});
