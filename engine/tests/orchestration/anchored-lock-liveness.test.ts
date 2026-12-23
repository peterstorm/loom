/**
 * Lock liveness at the anchored boundary.
 *
 * The State File lock and its recovery guard are mutual exclusion, not leases:
 * nothing expires them. Before the guard could be reclaimed, one SIGKILLed
 * recovery claimant poisoned the State File for every later process, and a lock
 * observed in the instant between creation and its owner token was treated as
 * corrupt rather than as a claim in flight. These are the two shapes that made
 * that permanent.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  closeAnchoredDirectory,
  listDirectoryNamesNoFollow,
  openDirectoryNoFollow,
  recoverStaleDirectoryLock,
  writeDirectoryFileExclusiveNoFollow,
  withAnchoredDirectoryHandleLock,
} from "../../src/utils/no-follow-fs";
import { LockContentionError } from "../../src/utils/lock-contention";
import { FAST_LOCK_WAIT as FAST, pause, SHORT_CEILING_LOCK_WAIT } from "../fixtures/lock-wait";

/** A pid the kernel reports gone, so liveness is decided and not assumed. */
function deadPid(): number {
  for (let candidate = 4_194_303; candidate > 1_000_000; candidate -= 1) {
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return candidate;
    }
  }
  throw new Error("no provably dead pid available on this host");
}

// The anchored filesystem refuses win32 by design (POSIX anchored-filesystem
// operations), so none of this runs there.
describe.skipIf(process.platform === "win32")("anchored lock liveness", () => {
  let dir: string;

  beforeEach(() => {
    dir = canonicalTempDir("loom-lock-");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("stands down from a lock whose owner token has not landed yet", async () => {
    // An empty lock is a claim in flight, never a stale lock: recovery stands
    // down instead of deleting it, and the lock survives to be released.
    const anchored = openDirectoryNoFollow(dir);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", "");
      expect(recoverStaleDirectoryLock(anchored, ".task_graph")).toBe(false);
      expect(listDirectoryNamesNoFollow(anchored)).toContain(".task_graph");
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("reclaims an abandoned recovery guard before entering the protected critical section", async () => {
    const anchored = openDirectoryNoFollow(dir);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph.recovery", `${deadPid()}:1:abandon`);
      const entered = await withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => {
        expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
        return "entered";
      });
      expect(entered).toBe("entered");
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([]);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("does not delete a replacement live recovery guard after observing an abandoned one", async () => {
    const anchored = openDirectoryNoFollow(dir);
    const recoveryPath = join(dir, ".task_graph.recovery");
    const abandonedPid = deadPid();
    const replacementToken = `${process.pid}:2:replacementlive`;
    const originalKill = process.kill.bind(process);
    let replacementSurvived = false;
    let swapped = false;
    let cleanupQueued = false;
    let acknowledgeReplacement!: () => void;
    const replacementObserved = new Promise<void>((resolve) => { acknowledgeReplacement = resolve; });
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === abandonedPid && !swapped) {
        swapped = true;
        rmSync(recoveryPath, { force: true });
        writeFileSync(recoveryPath, replacementToken);
        const gone = new Error("gone") as NodeJS.ErrnoException;
        gone.code = "ESRCH";
        throw gone;
      }
      if (pid === process.pid && swapped && !cleanupQueued) {
        cleanupQueued = true;
        // The live-owner probe is the exact synchronization point after which
        // the replacement tomb is restored. The microtask runs before the
        // lock's retry timer, observes that restoration, then releases it.
        queueMicrotask(() => {
          try {
            replacementSurvived = readFileSync(recoveryPath, "utf8") === replacementToken;
          } catch {
            replacementSurvived = false;
          } finally {
            rmSync(recoveryPath, { force: true });
            acknowledgeReplacement();
          }
        });
      }
      return originalKill(pid, signal ?? 0);
    }) as typeof process.kill);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph.recovery", `${abandonedPid}:1:abandon`);
      const acquired = withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered");
      await replacementObserved;
      expect(await acquired).toBe("entered");
      expect(replacementSurvived).toBe(true);
    } finally {
      kill.mockRestore();
      closeAnchoredDirectory(anchored);
    }
  });

  it("never reclaims a malformed recovery guard based only on age", async () => {
    const anchored = openDirectoryNoFollow(dir);
    const recoveryPath = join(dir, ".task_graph.recovery");
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph.recovery", "malformed-owner");
      utimesSync(recoveryPath, new Date(0), new Date(0));

      await expect(withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered"))
        .rejects.toThrow(/recovery guard has malformed owner token/);
      expect(readFileSync(recoveryPath, "utf8")).toBe("malformed-owner");
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("surfaces unexpected process-liveness probe errors and removes its own guard", () => {
    const anchored = openDirectoryNoFollow(dir);
    const stalePid = deadPid();
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
      if (pid === stalePid) {
        const failure = new Error("liveness probe unavailable") as NodeJS.ErrnoException;
        failure.code = "EIO";
        throw failure;
      }
      return true;
    }) as typeof process.kill);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", `${stalePid}:1:stale`);

      expect(() => recoverStaleDirectoryLock(anchored, ".task_graph"))
        .toThrow(/cannot determine whether lock owner pid.*liveness probe unavailable/i);
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
    } finally {
      kill.mockRestore();
      closeAnchoredDirectory(anchored);
    }
  });

  it("treats EPERM from the owner probe as proof the process may still be alive", () => {
    const anchored = openDirectoryNoFollow(dir);
    const ownerPid = deadPid();
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
      if (pid === ownerPid) {
        const denied = new Error("operation not permitted") as NodeJS.ErrnoException;
        denied.code = "EPERM";
        throw denied;
      }
      return true;
    }) as typeof process.kill);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", `${ownerPid}:1:permissiondenied`);

      expect(recoverStaleDirectoryLock(anchored, ".task_graph")).toBe(false);
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
    } finally {
      kill.mockRestore();
      closeAnchoredDirectory(anchored);
    }
  });

  it("obeys a recovery guard whose claimant is still alive, giving up only once it stalls", async () => {
    const anchored = openDirectoryNoFollow(dir);
    const guard = `${process.pid}:1:live`;
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph.recovery", guard);
      const refused = await withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered", undefined, FAST)
        .then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(LockContentionError);
      expect(refused).toMatchObject({ lock: { kind: "anchored", leaf: ".task_graph" }, contention: { kind: "stalled", holder: guard } });
      expect(String(refused)).toContain("Could not acquire anchored lock .task_graph");
      expect(readFileSync(join(dir, ".task_graph.recovery"), "utf-8")).toBe(guard);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("gives up on a live owner that keeps the lock, naming it, without ever moving it", async () => {
    const anchored = openDirectoryNoFollow(dir);
    const owner = `${process.pid}:1:keeps`;
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", owner);
      await expect(withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered", undefined, FAST))
        .rejects.toMatchObject({ contention: { kind: "stalled", holder: owner } });
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("waits on a lock whose owner token has not landed, never recovering it, and gives up naming it as stalled", async () => {
    const anchored = openDirectoryNoFollow(dir);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", "");
      await expect(withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered", undefined, FAST))
        .rejects.toMatchObject({ contention: { kind: "stalled", holder: "" } });
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
      expect(readFileSync(join(dir, ".task_graph"), "utf-8")).toBe("");
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("gives up at the ceiling, never as stalled, while live owners keep handing the lock on", async () => {
    const anchored = openDirectoryNoFollow(dir);
    let generation = 0;
    const lockPath = join(dir, ".task_graph");
    writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", `${process.pid}:0:handoff`);
    const handOff = setInterval(() => writeFileSync(lockPath, `${process.pid}:${++generation}:handoff`), 40);
    try {
      const refused = await withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered", undefined, SHORT_CEILING_LOCK_WAIT)
        .then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(LockContentionError);
      expect(refused).toMatchObject({ contention: { kind: "ceiling" } });
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([".task_graph"]);
    } finally {
      clearInterval(handOff);
      closeAnchoredDirectory(anchored);
    }
  });

  it("recovers a lock whose owner is gone and enters", async () => {
    const anchored = openDirectoryNoFollow(dir);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, ".task_graph", `${deadPid()}:1:gone`);
      expect(await withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => "entered", undefined, FAST)).toBe("entered");
      expect(listDirectoryNamesNoFollow(anchored)).toEqual([]);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("loom#399: a contender waiting on a live holder never writes the lock directory (no recovery guard churn)", async () => {
    const anchored = openDirectoryNoFollow(dir);
    try {
      let releaseHolder!: () => void;
      const holderMayLeave = new Promise<void>((resolve) => { releaseHolder = resolve; });
      const order: string[] = [];
      const first = withAnchoredDirectoryHandleLock(anchored, ".task_graph", async () => {
        order.push("first");
        await holderMayLeave;
      });
      await pause(20);
      const second = withAnchoredDirectoryHandleLock(anchored, ".task_graph", () => { order.push("second"); });
      // A failed exclusive create changes nothing; taking and dropping the
      // recovery guard on every try (the loom#399 amplifier) rewrote the
      // directory each time. Its mtime is the witness.
      await pause(30);
      const before = statSync(dir, { bigint: true }).mtimeNs;
      await pause(250);
      const after = statSync(dir, { bigint: true }).mtimeNs;
      releaseHolder();
      await Promise.all([first, second]);
      expect(after).toBe(before);
      expect(order).toEqual(["first", "second"]);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });
});
