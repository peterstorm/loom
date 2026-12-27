import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acquireLock,
  acquireLockSync,
  LockPlatformUnsupportedError,
  observeStaleLock,
  releaseLock,
  retireObservedStaleLock,
  stealStaleLock,
  withLock,
  withLockSync,
} from "../../src/utils/lock";
import { LockContentionError } from "../../src/utils/lock-contention";
import { FAST_LOCK_WAIT as FAST, pause, SHORT_CEILING_LOCK_WAIT } from "../fixtures/lock-wait";

function makeTmpDir(): string {
  const dir = join(tmpdir(), `lock-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A case that takes the lock: win32 is refused at every acquiring entry point (loom#410). */
const onPosix = it.skipIf(process.platform === "win32");

describe("lock", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  onPosix("acquires and releases lock", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "test");

    await acquireLock(lockFile);
    expect(existsSync(`${lockFile}.lock`)).toBe(true);

    releaseLock(lockFile);
    expect(existsSync(`${lockFile}.lock`)).toBe(false);
  });

  onPosix("holds and releases the same protocol synchronously", () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "sync");

    const observed = withLockSync(lockFile, () => existsSync(`${lockFile}.lock`));

    expect(observed).toBe(true);
    expect(existsSync(`${lockFile}.lock`)).toBe(false);
  });

  onPosix("recovers stale lock from dead process", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "stale");
    const lockDir = `${lockFile}.lock`;

    // Simulate stale lock with dead PID
    mkdirSync(lockDir);
    writeFileSync(`${lockDir}/pid`, "999999999");

    // Should recover and acquire
    await acquireLock(lockFile);
    expect(existsSync(lockDir)).toBe(true);

    releaseLock(lockFile);
  });

  onPosix("recovers stale lock with missing pid file", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "no-pid");
    const lockDir = `${lockFile}.lock`;

    // Simulate stale lock without pid file
    mkdirSync(lockDir);

    await acquireLock(lockFile);
    expect(existsSync(lockDir)).toBe(true);

    releaseLock(lockFile);
  });

  onPosix("a non-EEXIST mkdir failure surfaces immediately instead of spinning through retries", async () => {
    tmpDir = makeTmpDir();
    // Parent dir of the lock does not exist → mkdirSync throws ENOENT,
    // which no amount of retrying can fix. Before the fix this spun through
    // the whole wait and reported a misleading "could not acquire lock".
    const started = Date.now();
    await expect(acquireLock(join(tmpDir, "missing-parent", "test"))).rejects.toThrow(/ENOENT/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not consider lock stale when EPERM (process exists, no permission)", () => {
    tmpDir = makeTmpDir();
    const lockDir = join(tmpDir, "eperm.lock");
    mkdirSync(lockDir);
    // PID 1 (init/launchd) always exists but kill(1,0) throws EPERM for non-root
    writeFileSync(`${lockDir}/pid`, "1");

    // Should NOT be stale — process exists, we just can't signal it
    expect(observeStaleLock(lockDir)).toBeNull();
  });

  it("treats an inaccessible pid path as live instead of reaping its lock", () => {
    tmpDir = makeTmpDir();
    const lockDir = join(tmpDir, "pid-eloop.lock");
    mkdirSync(lockDir);
    symlinkSync("pid", join(lockDir, "pid"));

    expect(observeStaleLock(lockDir)).toBeNull();
  });

  it("preserves a foreign-owned lock on release", () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "foreign");
    const lockDir = `${lockFile}.lock`;
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `999999999:foreign-generation`);

    releaseLock(lockFile);

    expect(existsSync(lockDir)).toBe(true);
  });

  it("surfaces ownership-inspection errors without removing the lock", () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "owner-loop");
    const lockDir = `${lockFile}.lock`;
    mkdirSync(lockDir);
    symlinkSync("pid", join(lockDir, "pid"));

    expect(() => releaseLock(lockFile)).toThrow(/Cannot inspect lock ownership/);
    expect(existsSync(lockDir)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "surfaces removal failure after proving this process owns the lock",
    () => {
      tmpDir = makeTmpDir();
      const lockFile = join(tmpDir, "owned");
      const lockDir = `${lockFile}.lock`;
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}`);
      chmodSync(tmpDir, 0o500);
      try {
        expect(() => releaseLock(lockFile)).toThrow(/Failed to release owned lock/);
        expect(existsSync(lockDir)).toBe(true);
      } finally {
        chmodSync(tmpDir, 0o700);
      }
    },
  );
});

describe("on win32 (loom#410)", () => {
  /** What `act` threw or rejected with while this process reads as running on `platform`; null when it succeeded. */
  const failureOn = async (platform: NodeJS.Platform, act: () => unknown): Promise<unknown> => {
    const host = Object.getOwnPropertyDescriptor(process, "platform");
    if (host === undefined) throw new Error("process.platform has no descriptor");
    Object.defineProperty(process, "platform", { ...host, value: platform });
    try {
      await act();
      return null;
    } catch (error) {
      return error;
    } finally {
      Object.defineProperty(process, "platform", host);
    }
  };

  it("every acquiring entry point refuses the platform by type, before anything is created and without entering the locked work", async () => {
    const dir = makeTmpDir();
    const lockFile = join(dir, "refused");
    const work = vi.fn();
    try {
      for (const enter of [
        () => acquireLock(lockFile),
        () => acquireLockSync(lockFile),
        () => withLock(lockFile, work),
        () => withLockSync(lockFile, work),
      ]) {
        const refused = await failureOn("win32", enter);
        expect(refused).toBeInstanceOf(LockPlatformUnsupportedError);
        expect(refused).toMatchObject({
          name: "LockPlatformUnsupportedError",
          platform: "win32",
          message: "Loom orchestration requires POSIX directory-rename locks; platform win32 is unsupported",
        });
      }
      expect(work).not.toHaveBeenCalled();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquireLock rejects rather than throwing", async () => {
    let returned: unknown;
    const thrown = await failureOn("win32", () => {
      returned = acquireLock(join(tmpdir(), "never-created")).then(() => null, (error: unknown) => error);
    });
    expect(thrown).toBeNull();
    expect(await returned).toBeInstanceOf(LockPlatformUnsupportedError);
  });
});

describe.skipIf(process.platform === "win32")("waiting on a held lock (loom#399, ADR-0155)", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("gives up on a live owner that keeps the lock, naming its generation, and leaves the lock alone", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "kept");
    const lockDir = `${lockFile}.lock`;
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `${process.pid}:kept-generation`);

    const refused = await acquireLock(lockFile, FAST).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(LockContentionError);
    expect(refused).toMatchObject({ lock: { kind: "lock-file", path: lockFile }, contention: { kind: "stalled", holder: "kept-generation" } });
    expect(String(refused)).toContain(`Could not acquire lock ${lockFile}`);
    expect(() => acquireLockSync(lockFile, FAST)).toThrow(LockContentionError);
    expect(readFileSync(join(lockDir, "pid"), "utf-8")).toBe(`${process.pid}:kept-generation`);
    expect(existsSync(join(lockDir, "generation-claim"))).toBe(false);
  });

  it("retires the generation of an owner observed gone and acquires, async and sync", async () => {
    tmpDir = makeTmpDir();
    for (const [name, acquire] of [
      ["async", (lockFile: string) => acquireLock(lockFile, FAST)],
      ["sync", async (lockFile: string) => acquireLockSync(lockFile, FAST)],
    ] as const) {
      const lockFile = join(tmpDir, `gone-${name}`);
      const lockDir = `${lockFile}.lock`;
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), "999999999:dead-generation");
      await acquire(lockFile);
      expect(readFileSync(join(lockDir, "pid"), "utf-8")).toMatch(new RegExp(`^${process.pid}:`));
      releaseLock(lockFile);
      expect(existsSync(lockDir)).toBe(false);
    }
  });

  it("gives up at the ceiling, never as stalled, while live owners keep handing the lock on", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "busy");
    const lockDir = `${lockFile}.lock`;
    mkdirSync(lockDir);
    let generation = 0;
    writeFileSync(join(lockDir, "pid"), `${process.pid}:handoff-0`);
    const handOff = setInterval(() => writeFileSync(join(lockDir, "pid"), `${process.pid}:handoff-${++generation}`), 40);
    try {
      const refused = await acquireLock(lockFile, SHORT_CEILING_LOCK_WAIT).then(() => null, (error: unknown) => error);
      expect(refused).toBeInstanceOf(LockContentionError);
      expect(refused).toMatchObject({ contention: { kind: "ceiling", holder: expect.stringMatching(/^handoff-\d+$/) } });
    } finally {
      clearInterval(handOff);
    }
    expect(existsSync(join(lockDir, "generation-claim"))).toBe(false);
  });

  it("a waiter never writes a live owner's lock directory, so the owner's release is never contended", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "queued");
    const lockDir = `${lockFile}.lock`;
    await acquireLock(lockFile);
    const waiter = acquireLock(lockFile);
    await pause(30);
    const before = statSync(lockDir, { bigint: true }).mtimeNs;
    await pause(250);
    const after = statSync(lockDir, { bigint: true }).mtimeNs;
    releaseLock(lockFile);
    await waiter;
    expect(after).toBe(before);
    expect(readFileSync(join(lockDir, "pid"), "utf-8")).toContain(`${process.pid}:`);
    releaseLock(lockFile);
  });
});

describe("generation-addressed stale-lock retirement", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not move a live lock", () => {
    tmpDir = makeTmpDir();
    const lockDir = join(tmpDir, "live.lock");
    // A live lock: pid file names THIS (running) process.
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `${process.pid}`);

    expect(stealStaleLock(lockDir)).toBe(false);
    expect(existsSync(lockDir)).toBe(true);
    expect(existsSync(join(lockDir, "pid"))).toBe(true);
    expect(readdirSync(tmpDir).filter((entry) => entry.includes(".retired-"))).toEqual([]);
  });

  it("retires a genuinely stale lock through its exclusive generation claim", () => {
    tmpDir = makeTmpDir();
    const lockDir = join(tmpDir, "stale.lock");
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), "999999999"); // dead pid

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(stealStaleLock(lockDir)).toBe(true);
      expect(existsSync(lockDir)).toBe(false);
      expect(readdirSync(tmpDir).some((entry) => entry.includes(".retiring-"))).toBe(false);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("a lock that vanished before observation is a normal retry", () => {
    tmpDir = makeTmpDir();
    expect(stealStaleLock(join(tmpDir, "never-existed.lock"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "recovers after a claimant process dies immediately after publishing its generation claim",
    async () => {
      tmpDir = makeTmpDir();
      const lockFile = join(tmpDir, "orphaned-claim");
      const lockDir = `${lockFile}.lock`;
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), "999999999:stale-generation");
      const lockModule = new URL("../../src/utils/lock.ts", import.meta.url).href;

      const crashed = spawnSync("bun", ["--eval", [
        `const { observeStaleLock } = await import(${JSON.stringify(lockModule)});`,
        `if (observeStaleLock(${JSON.stringify(lockDir)}) === null) process.exit(2);`,
        `process.kill(process.pid, "SIGKILL");`,
      ].join("\n")], { encoding: "utf-8" });

      expect(crashed.signal).toBe("SIGKILL");
      expect(existsSync(join(lockDir, "generation-claim"))).toBe(true);
      await acquireLock(lockFile);
      expect(readFileSync(join(lockDir, "pid"), "utf-8")).toContain(`${process.pid}:`);
      releaseLock(lockFile);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rechecks an initially-live generation claim and acquires after its claimant exits",
    async () => {
      tmpDir = makeTmpDir();
      const lockFile = join(tmpDir, "claimant-exits-during-wait");
      const lockDir = `${lockFile}.lock`;
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), "999999999:stale-generation");
      const lockModule = new URL("../../src/utils/lock.ts", import.meta.url).href;
      const claimant = spawn("bun", ["--eval", [
        `const { observeStaleLock } = await import(${JSON.stringify(lockModule)});`,
        `if (observeStaleLock(${JSON.stringify(lockDir)}) === null) process.exit(2);`,
        `console.log("claimed");`,
        `setTimeout(() => process.exit(0), 250);`,
      ].join("\n")], { stdio: ["ignore", "pipe", "pipe"] });
      const exited = new Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>((resolveExit) => {
        claimant.once("exit", (code, signal) => resolveExit({ code, signal }));
      });
      await new Promise<void>((resolveClaim, rejectClaim) => {
        let announced = false;
        claimant.once("error", rejectClaim);
        claimant.stdout.on("data", (chunk) => {
          if (!String(chunk).includes("claimed") || announced) return;
          announced = true;
          resolveClaim();
        });
        claimant.once("exit", (code, signal) => {
          if (!announced) rejectClaim(new Error(`claimant exited before announcing its claim: code=${code}, signal=${signal}`));
        });
      });

      await acquireLock(lockFile);

      expect(await exited).toEqual({ code: 0, signal: null });
      expect(readFileSync(join(lockDir, "pid"), "utf-8")).toContain(`${process.pid}:`);
      releaseLock(lockFile);
    },
  );

  it("keeps an unexpired generation claim contended while its claimant is alive", () => {
    tmpDir = makeTmpDir();
    const lockDir = join(tmpDir, "live-claim.lock");
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), "999999999:stale-generation");
    const claim = observeStaleLock(lockDir);
    expect(claim).not.toBeNull();
    if (claim === null) throw new Error("expected this process to own the generation claim");
    const claimBytes = readFileSync(join(lockDir, "generation-claim"), "utf-8");

    expect(stealStaleLock(lockDir)).toBe(false);
    expect(readFileSync(join(lockDir, "generation-claim"), "utf-8")).toBe(claimBytes);

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(retireObservedStaleLock(claim)).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  onPosix("a generation claim rejects replacement between owner read and PID probing", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "release-race");
    const lockDir = `${lockFile}.lock`;
    await acquireLock(lockFile);
    const releasedOwner = readFileSync(join(lockDir, "pid"), "utf-8");
    const releasedGeneration = releasedOwner.split(":")[1];
    expect(releasedGeneration).toBeDefined();

    // Simulate even an uncoordinated actor replacing G with H after the owner
    // snapshot and generation claim but before the PID probe returns ESRCH.
    // Normal release is stricter: it must acquire the same exclusive claim.
    const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      rmSync(lockDir, { recursive: true, force: true });
      acquireLockSync(lockFile);
      throw Object.assign(new Error("observed owner exited"), { code: "ESRCH" });
    });
    try {
      const delayedObservation = observeStaleLock(lockDir);
      expect(delayedObservation?.generation).toBe(releasedGeneration);
      if (delayedObservation === null) return;
      const freshOwner = readFileSync(join(lockDir, "pid"), "utf-8");
      expect(freshOwner).not.toBe(releasedOwner);

      expect(retireObservedStaleLock(delayedObservation)).toBe(false);
      expect(readFileSync(join(lockDir, "pid"), "utf-8")).toBe(freshOwner);
      expect(readdirSync(tmpDir).some((entry) => entry.includes(".retiring-"))).toBe(false);
    } finally {
      probe.mockRestore();
      releaseLock(lockFile);
    }
  });

  onPosix("a delayed third contender cannot displace the fresh holder", async () => {
    tmpDir = makeTmpDir();
    const lockFile = join(tmpDir, "three-contenders");
    const lockDir = `${lockFile}.lock`;
    const staleGeneration = "stale-generation";
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "pid"), `999999999:${staleGeneration}`);

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // Contender A claims and retires the stale generation, then contender B
      // acquires fresh before A's already-consumed proof is replayed.
      const delayedObservation = observeStaleLock(lockDir);
      expect(delayedObservation).not.toBeNull();
      if (delayedObservation === null) return;
      expect(retireObservedStaleLock(delayedObservation)).toBe(true);
      await acquireLock(lockFile);
      const freshOwner = readFileSync(join(lockDir, "pid"), "utf-8");
      expect(freshOwner).not.toContain(staleGeneration);

      // A's claim moved away with its generation, so replaying the proof
      // cannot acquire authority over B's fresh owner record.
      expect(retireObservedStaleLock(delayedObservation)).toBe(false);
      expect(readFileSync(join(lockDir, "pid"), "utf-8")).toBe(freshOwner);
      releaseLock(lockFile);
    } finally {
      stderrSpy.mockRestore();
    }
  });
});

describe("withLockSync with a wait of its own", () => {
  onPosix("gives up when that wait is over, not when the ordinary one is", () => {
    const dir = makeTmpDir();
    const lock = join(dir, "held");
    try {
      withLockSync(lock, () => {
        const started = performance.now();
        expect(() => withLockSync(lock, () => "entered", FAST)).toThrow(LockContentionError);
        expect(performance.now() - started).toBeLessThan(5_000);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
