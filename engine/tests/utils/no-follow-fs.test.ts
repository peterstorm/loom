/**
 * Symlink-attack coverage for the READ and REMOVE primitives.
 *
 * The write/publish side of `no-follow-fs` has real symlink tests; the read and
 * remove side had none, even though it is the same anchor-then-no-follow dance
 * (`O_NOFOLLOW` on Linux, `O_NOFOLLOW_ANY` on darwin) re-implemented per
 * primitive and it backs `readAuthority`,
 * `readContext`, `readCheckpoint`, and `readReceipt`. A planted symlink at a
 * run-artifact path is precisely the attack these functions exist to refuse, so
 * dropping the flag from any one of them must fail a test rather than silently
 * start following links out of the run directory.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectBrandMintedOnlyBy } from "../fixtures/brand-minting";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { openRunDirectory } from "../../src/orchestration/run-directory-handle";
import {
  anchoredChildPath,
  assertAnchoredFilesystemPlatformSupported,
  closeAnchorGuarded,
  closeAnchoredDirectory,
  ensureDirectoryNoFollow,
  ensureRelativeDirectoryNoFollow,
  ensureResolvedBaseDirectory,
  resolveBaseDirectory,
  resolveDeclaredWorkingDirectory,
  linkDirectoryFileNoFollow,
  listDirectoryNamesNoFollow,
  makeChildDirectoryNoFollow,
  openChildDirectoryNoFollow,
  openDirectoryNoFollow,
  publishStagedRunFile,
  readDirectoryFileNoFollow,
  readRunBytesNoFollow,
  readRunFileNoFollow,
  recoverStaleDirectoryLock,
  removeDirectoryFileNoFollow,
  removeRunFileNoFollow,
  renameDirectoryFileNoFollow,
  statDirectoryEntryNoFollow,
  type AnchoredDirectory,
  withAnchoredDirectoryLock,
  writeDirectoryFileAtomicNoFollow,
  writeDirectoryFileExclusiveNoFollow,
  writeRunFileExclusiveNoFollow,
  writeRunFileNoFollow,
} from "../../src/utils/no-follow-fs";

const cleanup: string[] = [];
const runningAsRoot = typeof process.getuid === "function" && process.getuid() === 0;

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

/**
 * A workspace rooted at the REAL temp path. Production resolves its configured
 * base once for the same reason (`ensureResolvedBaseDirectory`): on macOS
 * `tmpdir()` sits behind the system `/var` → `/private/var` symlink, and the
 * strict no-symlink rule these tests exercise applies BELOW the base, not to
 * the operator's own path to it. On Linux this is an identity.
 */
function workspace(): string {
  const root = canonicalTempDir("loom-no-follow-");
  cleanup.push(root);
  mkdirSync(join(root, "run"), { recursive: true });
  return root;
}

/** The run directory of a fresh workspace, for a test that needs nothing beside it. */
const runDirectory = (): string => join(workspace(), "run");

/** A test body over the run directory of a fresh workspace, open; the body may close its descriptor. */
const inFreshRun = (body: (run: AnchoredDirectory, path: string) => void) => (): void => {
  const path = runDirectory();
  const run = openDirectoryNoFollow(path);
  try {
    body(run, path);
  } finally {
    try { closeAnchoredDirectory(run); } catch { /* the body closed it */ }
  }
};

/** The filesystem error `act` throws. */
function thrownBy(act: () => void): NodeJS.ErrnoException & { dest?: string } {
  try {
    act();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("nothing was thrown");
}

/** The file an attacker wants read or deleted, outside the run directory. */
function secretOutsideTheRun(root: string): string {
  const secret = join(root, "outside-the-run.txt");
  writeFileSync(secret, "authority for another run", "utf-8");
  return secret;
}

describe("directory creation refuses symlinked ancestors", () => {
  it("does not create through a symlinked binding directory", () => {
    const root = workspace();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(root, "run", "bindings"));

    expect(() => ensureDirectoryNoFollow(join(root, "run", "bindings", "session")))
      .toThrow(/ELOOP|too many symbolic|ENOTDIR/i);
    expect(() => readFileSync(join(outside, "session"))).toThrow();
  });

  it("refuses a subdirectory target that escapes the run directory before creating anything", () => {
    const root = workspace();
    const runDir = join(root, "run");
    const anchored = openDirectoryNoFollow(runDir);
    try {
      expect(() => ensureRelativeDirectoryNoFollow(anchored, runDir, join(root, "elsewhere", "nested")))
        .toThrow(/run subdirectory escapes run directory/);
      expect(existsSync(join(root, "elsewhere"))).toBe(false);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "Darwin re-proves a swapped parent before mkdir can create through its replacement symlink",
    () => {
      const root = workspace();
      const runDir = join(root, "run");
      const movedRun = join(root, "moved-run");
      const outside = join(root, "outside");
      mkdirSync(outside);
      const anchored = openDirectoryNoFollow(runDir);
      try {
        renameSync(runDir, movedRun);
        symlinkSync(outside, runDir);
        expect(() => ensureRelativeDirectoryNoFollow(anchored, runDir, join(runDir, "child")))
          .toThrow(/ELOOP|too many symbolic|changed identity/i);
        expect(existsSync(join(outside, "child"))).toBe(false);
      } finally {
        closeAnchoredDirectory(anchored);
      }
    },
  );
});

describe("reads refuse to follow a planted symlink", () => {
  it("readRunFileNoFollow refuses a leaf symlink pointing outside the run", () => {
    const root = workspace();
    const secret = secretOutsideTheRun(root);
    symlinkSync(secret, join(root, "run", "authority.json"));

    expect(() => readRunFileNoFollow(join(root, "run", "authority.json"))).toThrow(/ELOOP|too many symbolic/i);
  });

  it("readRunBytesNoFollow refuses the same leaf symlink", () => {
    const root = workspace();
    const secret = secretOutsideTheRun(root);
    symlinkSync(secret, join(root, "run", "transcript.raw"));

    expect(() => readRunBytesNoFollow(join(root, "run", "transcript.raw"))).toThrow(/ELOOP|too many symbolic/i);
  });

  it("readRunFileNoFollow refuses a symlinked ANCESTOR, not only a symlinked leaf", () => {
    const root = workspace();
    const real = join(root, "elsewhere");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "receipt.json"), "{}", "utf-8");
    symlinkSync(real, join(root, "run", "receipts"));

    expect(() => readRunFileNoFollow(join(root, "run", "receipts", "receipt.json")))
      .toThrow(/ELOOP|too many symbolic|ENOTDIR/i);
  });

  it("statDirectoryEntryNoFollow describes the link itself, and a regular file with its mode", inFreshRun((run, path) => {
    writeFileSync(join(path, "file"), "bytes");
    chmodSync(join(path, "file"), 0o640);
    symlinkSync(join(path, "file"), join(path, "link"));

    const file = statDirectoryEntryNoFollow(run, "file");
    expect([file.isFile(), file.mode & 0o777]).toEqual([true, 0o640]);
    const link = statDirectoryEntryNoFollow(run, "link");
    expect([link.isFile(), link.isSymbolicLink()]).toEqual([false, true]);
  }));

  it("still reads a real regular file at the same path", () => {
    const root = workspace();
    writeRunFileNoFollow(join(root, "run", "authority.json"), "{\"runId\":\"run.a\"}");

    expect(readRunFileNoFollow(join(root, "run", "authority.json"))).toBe("{\"runId\":\"run.a\"}");
    expect([...readRunBytesNoFollow(join(root, "run", "authority.json"))])
      .toEqual([...Buffer.from("{\"runId\":\"run.a\"}", "utf-8")]);
  });

  it("reports a missing file as ENOENT, which callers use to mean 'never written'", () => {
    const root = workspace();
    try {
      readRunFileNoFollow(join(root, "run", "absent.json"));
      throw new Error("expected the read to throw");
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
    }
  });
});

describe("anchored lock ownership", () => {
  it("recovers a lock whose recorded owner is provably dead", async () => {
    const root = workspace();
    const directory = join(root, "run");
    writeFileSync(join(directory, "stale.lock"), "999999999");
    let entered = false;

    await withAnchoredDirectoryLock(directory, "stale.lock", () => { entered = true; });

    expect(entered).toBe(true);
    expect(() => readFileSync(join(directory, "stale.lock"))).toThrow();
  });

  it.skipIf(runningAsRoot)(
    "never exposes a canonical recovery guard when prepared publication cannot start",
    () => {
      const directory = runDirectory();
      const lockPath = join(directory, "publication-failure.lock");
      const recoveryPath = `${lockPath}.recovery`;
      writeFileSync(lockPath, "999999999");
      const anchored = openDirectoryNoFollow(directory);
      try {
        chmodSync(directory, 0o500);
        expect(() => recoverStaleDirectoryLock(anchored, "publication-failure.lock"))
          .toThrow(/EACCES|EPERM|permission denied/i);
      } finally {
        chmodSync(directory, 0o700);
        closeAnchoredDirectory(anchored);
      }

      expect(existsSync(recoveryPath)).toBe(false);
      expect(readFileSync(lockPath, "utf8")).toBe("999999999");
    },
  );

  it("refuses stale recovery when the tombstone owner changes after rename", () => {
    const directory = runDirectory();
    writeFileSync(join(directory, "changed.lock"), "999999999");
    const anchored = openDirectoryNoFollow(directory);
    try {
      const recovered = recoverStaleDirectoryLock(anchored, "changed.lock", (tombName) => {
        expect(listDirectoryNamesNoFollow(anchored)).toContain(tombName);
        writeFileSync(anchoredChildPath(anchored, tombName), `${process.pid}:new-live-owner`);
      });

      expect(recovered).toBe(false);
      expect(readFileSync(join(directory, "changed.lock"), "utf-8")).toBe(`${process.pid}:new-live-owner`);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("preserves a lock with a malformed owner instead of treating it as proven dead", () => {
    const directory = runDirectory();
    const lockPath = join(directory, "partial.lock");
    writeFileSync(lockPath, "not-a-pid");
    const anchored = openDirectoryNoFollow(directory);
    try {
      expect(() => recoverStaleDirectoryLock(anchored, "partial.lock"))
        .toThrow(/malformed owner token/i);
      expect(readFileSync(lockPath, "utf-8")).toBe("not-a-pid");
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("surfaces a corrupted lock instead of reporting false from the read", () => {
    const directory = runDirectory();
    // A directory occupying the lock name is a corrupted/attacked lock: the
    // owner read cannot complete (EISDIR). Recovery must name the cause rather
    // than collapsing it into "not recoverable" contention.
    mkdirSync(join(directory, "corrupted.lock"));
    const anchored = openDirectoryNoFollow(directory);
    try {
      expect(() => recoverStaleDirectoryLock(anchored, "corrupted.lock"))
        .toThrow(/cannot inspect lock corrupted\.lock/);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("surfaces recovery-guard cleanup corruption after otherwise successful recovery", () => {
    const directory = runDirectory();
    const lockName = "cleanup.lock";
    const recoveryPath = join(directory, `${lockName}.recovery`);
    writeFileSync(join(directory, lockName), "999999999");
    const anchored = openDirectoryNoFollow(directory);
    try {
      expect(() => recoverStaleDirectoryLock(anchored, lockName, () => {
        rmSync(recoveryPath, { force: true });
        symlinkSync(`${lockName}.recovery`, recoveryPath);
      })).toThrow(/cannot inspect recovery guard cleanup\.lock\.recovery/i);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it("refuses lock release when persisted ownership bytes were padded", async () => {
    const directory = runDirectory();
    const lockPath = join(directory, "padded.lock");

    await expect(withAnchoredDirectoryLock(directory, "padded.lock", () => {
      const owner = readFileSync(lockPath, "utf8");
      writeFileSync(lockPath, `${owner}\n`);
    })).rejects.toThrow(/ownership lost/i);
    expect(readFileSync(lockPath, "utf8")).toMatch(/\n$/u);
  });

  it("surfaces a release failure instead of reporting the protected operation as successful", async () => {
    const directory = runDirectory();
    const lockPath = join(directory, "release.lock");

    await expect(withAnchoredDirectoryLock(directory, "release.lock", () => {
      rmSync(lockPath);
      mkdirSync(lockPath);
    })).rejects.toThrow(/cannot release anchored lock release\.lock/i);
  });

  it("preserves both the operation and release failures", async () => {
    const directory = runDirectory();
    const lockPath = join(directory, "aggregate.lock");

    try {
      await withAnchoredDirectoryLock(directory, "aggregate.lock", () => {
        rmSync(lockPath);
        mkdirSync(lockPath);
        throw new Error("operation exploded");
      });
      throw new Error("expected the anchored operation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      const aggregate = error as AggregateError;
      expect(aggregate.errors).toHaveLength(2);
      expect(String(aggregate.errors[0])).toContain("operation exploded");
      expect(String(aggregate.errors[1])).toContain("cannot release anchored lock aggregate.lock");
    }
  });

  it("aggregates operation, lock-release, and directory-close failures without masking the primary", async () => {
    const directory = runDirectory();
    if (process.platform === "darwin") {
      // Darwin addresses children through the proven-real path, so the release
      // channel is broken by removing the directory itself — pre-closing the
      // retained descriptor is non-deterministic there (fd numbers are reused
      // between the close and the aggregation close, which can mask the EBADF).
      // The retained descriptor stays open, so the close channel succeeds and
      // the aggregate carries exactly the two constructed failures.
      let darwinThrown: unknown;
      try {
        await withAnchoredDirectoryLock(directory, "close-failure.lock", () => {
          rmSync(directory, { recursive: true, force: true });
          throw new Error("primary operation exploded");
        });
      } catch (error) {
        darwinThrown = error;
      }
      expect(darwinThrown).toBeInstanceOf(AggregateError);
      const darwinAggregate = darwinThrown as AggregateError;
      expect(darwinAggregate.errors.map(String)).toEqual([
        "Error: primary operation exploded",
        expect.stringContaining("cannot release anchored lock close-failure.lock"),
      ]);
      return;
    }
    let thrown: unknown;

    try {
      await withAnchoredDirectoryLock(directory, "close-failure.lock", (anchored) => {
        closeSync(anchored.fd);
        throw new Error("primary operation exploded");
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    const closeAggregate = thrown as AggregateError;
    expect(closeAggregate.errors).toHaveLength(2);
    expect(closeAggregate.errors[0]).toBeInstanceOf(AggregateError);
    const operationAndRelease = closeAggregate.errors[0] as AggregateError;
    expect(operationAndRelease.errors.map(String)).toEqual([
      "Error: primary operation exploded",
      expect.stringContaining("cannot release anchored lock close-failure.lock"),
    ]);
    expect(String(closeAggregate.errors[1])).toMatch(/EBADF|bad file descriptor/i);
  });

  it("never overlaps critical sections while the recorded owner is alive", async () => {
    const directory = runDirectory();
    let active = 0;
    let maxActive = 0;
    const critical = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      active -= 1;
    };

    await Promise.all([
      withAnchoredDirectoryLock(directory, "live.lock", critical),
      withAnchoredDirectoryLock(directory, "live.lock", critical),
      withAnchoredDirectoryLock(directory, "live.lock", critical),
    ]);

    expect(maxActive).toBe(1);
  });

  it("surfaces a malformed planted recovery guard without entering", async () => {
    const directory = runDirectory();
    writeFileSync(join(directory, "guarded.lock.recovery"), "planted");

    await expect(withAnchoredDirectoryLock(directory, "guarded.lock", () => undefined))
      .rejects.toThrow(/recovery guard has malformed owner token/);
    expect(existsSync(join(directory, "guarded.lock"))).toBe(false);
  });
});

describe("captured-attempt inspection fails closed", () => {
  it("reports an unreadable transcript slot instead of treating it as empty", () => {
    const root = workspace();
    const runsRoot = join(root, "runs");
    const runDir = join(runsRoot, "run.capture-corrupt");
    mkdirSync(runDir, { recursive: true });
    const opened = openRunDirectory(runsRoot, runDir);
    if (!opened.ok) throw new Error(opened.error.message);
    const outside = join(root, "outside-transcript-slot");
    mkdirSync(outside);
    symlinkSync(outside, join(runDir, "transcripts", "slot-corrupt"));

    const captured = opened.value.readCapturedAttempts();

    expect(captured.ok).toBe(false);
    if (!captured.ok) expect(captured.error.message).toMatch(/slot-corrupt.*ELOOP|slot-corrupt.*ENOTDIR/i);
  });
});

describe("removal refuses to follow a planted symlink", () => {
  it("removeRunFileNoFollow unlinks the LINK, never the file it points at", () => {
    const root = workspace();
    const secret = secretOutsideTheRun(root);
    const link = join(root, "run", "checkpoint.json.staged");
    symlinkSync(secret, link);

    // `unlinkat` on a symlink removes the link itself — the point is that the
    // target survives, so a discarded staged file can never delete a real one.
    removeRunFileNoFollow(link);

    expect(readFileSync(secret, "utf-8")).toBe("authority for another run");
  });

  it("removeRunFileNoFollow refuses a path whose ANCESTOR is a symlink", () => {
    const root = workspace();
    const real = join(root, "elsewhere");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "staged.json"), "{}", "utf-8");
    symlinkSync(real, join(root, "run", "artifacts"));

    expect(() => removeRunFileNoFollow(join(root, "run", "artifacts", "staged.json")))
      .toThrow(/ELOOP|too many symbolic|ENOTDIR/i);
    // The file behind the symlinked ancestor is untouched.
    expect(readFileSync(join(real, "staged.json"), "utf-8")).toBe("{}");
  });

  it("still removes a real regular file at the same path", () => {
    const root = workspace();
    const path = join(root, "run", "staged.json");
    writeRunFileNoFollow(path, "{}");

    removeRunFileNoFollow(path);

    expect(() => readRunFileNoFollow(path)).toThrow();
  });
});

describe("anchored leaf writes", () => {
  it("preserves exclusive first-writer semantics through both write entry points", () => {
    const directory = runDirectory();
    const anchored = openDirectoryNoFollow(directory);
    try {
      writeDirectoryFileExclusiveNoFollow(anchored, "direct.txt", "first-direct");
      expect(() => writeDirectoryFileExclusiveNoFollow(anchored, "direct.txt", "second-direct"))
        .toThrow(/EEXIST|file exists/i);
    } finally {
      closeAnchoredDirectory(anchored);
    }

    const runPath = join(directory, "run.txt");
    writeRunFileExclusiveNoFollow(runPath, "first-run");
    expect(() => writeRunFileExclusiveNoFollow(runPath, "second-run"))
      .toThrow(/EEXIST|file exists/i);
    expect(readFileSync(join(directory, "direct.txt"), "utf8")).toBe("first-direct");
    expect(readFileSync(runPath, "utf8")).toBe("first-run");
  });
});

describe("staged publication", () => {
  it("refuses publication when staged and final artifacts live in different directories", () => {
    const root = workspace();
    const staged = join(root, "run", "staged.json");
    mkdirSync(join(root, "elsewhere"));
    writeRunFileNoFollow(staged, "{}");

    expect(() => publishStagedRunFile(staged, join(root, "elsewhere", "final.json")))
      .toThrow(/staged and final run artifacts must share one run directory/);
    expect(readFileSync(staged, "utf-8")).toBe("{}");
  });
});

describe("platform anchoring", () => {
  it("rejects direct and cloned descriptor capabilities not registered by the boundary", () => {
    expect(() => anchoredChildPath(
      // @ts-expect-error only no-follow constructors can produce the private capability brand
      { anchor: "descriptor", fd: 0 },
      "x",
    )).toThrow("was not produced by the no-follow filesystem boundary");

    const root = workspace();
    const anchored = openDirectoryNoFollow(join(root, "run"));
    try {
      const clone = { ...anchored };
      expect(() => anchoredChildPath(clone, "x"))
        .toThrow("was not produced by the no-follow filesystem boundary");
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });

  it.each(["", ".", "..", "../escaped", "nested/escaped", "nested\\escaped"])(
    "rejects unsafe anchored child %j",
    (child) => {
      const root = workspace();
      const anchored = openDirectoryNoFollow(join(root, "run"));
      try {
        expect(() => anchoredChildPath(anchored, child)).toThrow("one safe leaf name");
      } finally {
        closeAnchoredDirectory(anchored);
      }
    },
  );

  it("revokes a closed capability before its descriptor number can be recycled", () => {
    const root = workspace();
    const closed = openDirectoryNoFollow(join(root, "run"));
    closeAnchoredDirectory(closed);
    const replacement = openDirectoryNoFollow(root);
    try {
      expect(() => anchoredChildPath(closed, "x"))
        .toThrow("was not produced by the no-follow filesystem boundary");
    } finally {
      closeAnchoredDirectory(replacement);
    }
  });

  it("stays revoked when close reports an already-invalid descriptor", () => {
    const root = workspace();
    const anchored = openDirectoryNoFollow(join(root, "run"));
    closeSync(anchored.fd);

    expect(() => closeAnchoredDirectory(anchored)).toThrow(/EBADF|bad file descriptor/i);
    expect(() => anchoredChildPath(anchored, "x"))
      .toThrow("was not produced by the no-follow filesystem boundary");
  });

  it("aggregates a primary operation failure with an anchored-directory close failure", () => {
    const root = workspace();
    const anchored = openDirectoryNoFollow(join(root, "run"));
    closeSync(anchored.fd);

    const failure = closeAnchorGuarded(anchored, new Error("state load failed"), "state load");
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(String)).toEqual([
      "Error: state load failed",
      expect.stringMatching(/EBADF|bad file descriptor/i),
    ]);
  });

  it("rejects unsupported runtimes before orchestration startup", () => {
    expect(() => assertAnchoredFilesystemPlatformSupported("win32"))
      .toThrow(/requires POSIX anchored-filesystem operations.*win32.*unsupported/i);
    expect(() => assertAnchoredFilesystemPlatformSupported("linux")).not.toThrow();
    if (process.platform === "darwin") {
      expect(() => assertAnchoredFilesystemPlatformSupported("darwin")).not.toThrow();
    } else {
      expect(() => assertAnchoredFilesystemPlatformSupported("darwin"))
        .toThrow(/darwin kernel did not refuse.*O_NOFOLLOW_ANY/);
    }
  });

  it("addresses every child through the platform's anchor", () => {
    const root = workspace();
    const anchored = openDirectoryNoFollow(join(root, "run"));
    try {
      // Darwin carries the proven-real path (every child open through it
      // carries O_NOFOLLOW_ANY); linux carries the retained descriptor.
      const expectedAnchor = process.platform === "darwin" ? "real-path" : "descriptor";
      expect(anchored.anchor).toBe(expectedAnchor);
      const childPath = anchoredChildPath(anchored, "x");
      if (anchored.anchor === "real-path") {
        expect(childPath).toBe(join(anchored.path, "x"));
      } else {
        expect(childPath).toMatch(/^\/proc\/self\/fd\/\d+\/x$/);
      }
    } finally {
      closeAnchoredDirectory(anchored);
    }
  });
});

/** A descriptor number means nothing to a reader and differs from one process to the next. */
describe("a failure names the path, never the descriptor it went through", () => {
  const inRun = (use: (run: AnchoredDirectory) => void) => (run: string): void => {
    const anchored = openDirectoryNoFollow(run);
    try {
      use(anchored);
    } finally {
      closeAnchoredDirectory(anchored);
    }
  };

  // Linux opens one directory at a time and names the missing one. macOS opens the whole path in one call and names that.
  const absentOnTheWalk = process.platform === "darwin" ? "blocked/absent/deeper" : "blocked/absent";

  // Every row fails on `run/blocked`, a directory with a file in it, or on `run/absent`.
  it.each<readonly [name: string, act: (run: string) => void, named: string]>([
    ["walking to an absent directory", (run) => { openDirectoryNoFollow(join(run, "blocked", "absent", "deeper")); }, absentOnTheWalk],
    ["opening an absent child", inRun((run) => { openChildDirectoryNoFollow(run, "absent"); }), "absent"],
    ["reading an absent file", (run) => { readRunFileNoFollow(join(run, "absent")); }, "absent"],
    ["describing an absent entry", inRun((run) => { statDirectoryEntryNoFollow(run, "absent"); }), "absent"],
    ["writing over a directory", (run) => writeRunFileNoFollow(join(run, "blocked"), "x"), "blocked"],
    ["claiming a taken name", (run) => writeRunFileExclusiveNoFollow(join(run, "blocked"), "x"), "blocked"],
    ["replacing a directory", inRun((run) => writeDirectoryFileAtomicNoFollow(run, "blocked", "x")), "blocked"],
    ["linking onto a taken name", inRun((run) => linkDirectoryFileNoFollow(run, "file", "blocked")), "blocked"],
    ["renaming an absent file", inRun((run) => renameDirectoryFileNoFollow(run, "absent", "other")), "absent"],
    ["removing a directory", inRun((run) => removeDirectoryFileNoFollow(run, "blocked")), "blocked"],
    ["creating a taken directory", inRun((run) => makeChildDirectoryNoFollow(run, "blocked", 0o700)), "blocked"],
    ["creating below a file", (run) => ensureDirectoryNoFollow(join(run, "file", "below")), "file"],
  ])("%s", (_name, act, named) => {
    const run = runDirectory();
    mkdirSync(join(run, "blocked"));
    writeFileSync(join(run, "blocked", "inside"), "");
    writeFileSync(join(run, "file"), "");
    const thrown = thrownBy(() => act(run));

    expect(thrown.message).toContain(`'${join(run, named)}'`);
    expect([thrown.message, thrown.stack, thrown.path, thrown.dest].join("\n")).not.toContain("/proc/self/fd");
    expect(thrown.code).toMatch(/^E[A-Z]+$/);
    expect(readdirSync(run).sort()).toEqual(["blocked", "file"]);
  });

  it("names a directory opened below another by its whole path", inFreshRun((run, path) => {
    mkdirSync(join(path, "child"));
    const child = openChildDirectoryNoFollow(run, "child");
    try {
      expect(thrownBy(() => readDirectoryFileNoFollow(child, "absent")).message).toContain(`'${join(path, "child", "absent")}'`);
    } finally {
      closeAnchoredDirectory(child);
    }
  }));

  it("names a directory at the filesystem root without a second slash", () => {
    const root = openDirectoryNoFollow("/");
    try {
      expect(thrownBy(() => readDirectoryFileNoFollow(root, "loom-absent-entry")).path).toBe("/loom-absent-entry");
    } finally {
      closeAnchoredDirectory(root);
    }
  });

  it.runIf(process.platform === "linux")("names the directory whose listing fails", inFreshRun((run, path) => {
    closeSync(run.fd);
    expect(thrownBy(() => listDirectoryNamesNoFollow(run)).message).toContain(`'${path}'`);
    // Node's `opendirSync` names no path in its message; `path` may still carry one.
    const bounded = thrownBy(() => listDirectoryNamesNoFollow(run, 4));
    expect([bounded.message, bounded.stack, bounded.path].join("\n")).not.toContain("/proc/self/fd");
  }));
});

/** The configured BASE is the sole trusted path resolved before strict traversal. */
describe("run base resolution", () => {
  it("leaves a symlink-free base exactly as given", () => {
    const root = workspace();
    const base = join(root, "claude-subagents");

    expect(ensureResolvedBaseDirectory(base)).toBe(base);
  });

  it("resolves a symlinked base to its real path rather than refusing it", () => {
    const root = workspace();
    const real = join(root, "real-base");
    mkdirSync(real);
    symlinkSync(real, join(root, "linked-base"));

    expect(ensureResolvedBaseDirectory(join(root, "linked-base"))).toBe(real);
  });

  it("still refuses a symlink planted BELOW the resolved base", () => {
    const root = workspace();
    const base = ensureResolvedBaseDirectory(join(root, "base"));
    const secret = secretOutsideTheRun(root);
    symlinkSync(secret, join(base, "authority.json"));

    expect(() => readRunFileNoFollow(join(base, "authority.json"))).toThrow(/ELOOP|too many symbolic/i);
  });
});

/** A caller-declared working directory is parsed into a resolved base once, before anything is located from it (ADR-0116). */
describe("declared working directory resolution", () => {
  it("property: any chain of symlinks resolves to the real directory, and resolving that again changes nothing", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 4 }), fc.boolean(), (links, viaSubdirectory) => {
      const root = workspace();
      const real = join(root, "real");
      mkdirSync(join(real, "sub"), { recursive: true });
      let spelled = real;
      for (let index = 0; index < links; index += 1) {
        const link = join(root, `link-${index}`);
        symlinkSync(spelled, link, "dir");
        spelled = link;
      }
      const expected = viaSubdirectory ? join(real, "sub") : real;
      const resolved = resolveDeclaredWorkingDirectory(viaSubdirectory ? join(spelled, "sub") : spelled);

      expect(resolved).toEqual({ ok: true, value: expected });
      if (resolved.ok) expect(resolveDeclaredWorkingDirectory(resolved.value)).toEqual(resolved);
    }), { numRuns: 20 });
  });

  it("fails, naming the directory and its errno exactly once, when the directory does not exist", () => {
    const missing = join(workspace(), "missing");

    expect(resolveDeclaredWorkingDirectory(missing)).toEqual({
      ok: false,
      error: {
        kind: "unresolvable-cwd",
        reason: `declared working directory ${missing} cannot be resolved: ENOENT: no such file or directory, realpath '${missing}'`,
      },
    });
  });

  it("fails when the declared path is a file, not a directory", () => {
    const file = join(workspace(), "file.txt");
    writeFileSync(file, "not a directory\n");

    expect(resolveDeclaredWorkingDirectory(file)).toEqual({
      ok: false,
      error: {
        kind: "unresolvable-cwd",
        reason: `declared working directory ${file} cannot be resolved: base directory is not a directory: ${file}`,
      },
    });
  });

  it("fails on a dangling symlink instead of keeping its logical spelling", () => {
    const root = workspace();
    const dangling = join(root, "dangling");
    symlinkSync(join(root, "gone"), dangling, "dir");

    expect(resolveDeclaredWorkingDirectory(dangling)).toMatchObject({ ok: false, error: { kind: "unresolvable-cwd" } });
  });

  // One minting seam, two presentations. The throwing
  // resolver rethrows the seam's own cause, so callers that read its errno
  // (ENOENT meaning "never written") keep working.
  it("is the same resolution as resolveBaseDirectory, which throws the underlying errno instead of a Result", () => {
    const root = workspace();
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(real, join(root, "linked"), "dir");
    const missing = join(root, "missing");

    expect(resolveDeclaredWorkingDirectory(join(root, "linked"))).toEqual({ ok: true, value: resolveBaseDirectory(join(root, "linked")) });
    expect(() => resolveBaseDirectory(missing)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(resolveDeclaredWorkingDirectory(missing)).toMatchObject({ ok: false, error: { reason: expect.stringContaining("ENOENT") } });
  });
});

/** `ResolvedBaseDirectory`'s brand key is a module-private unique symbol, so
 *  no module can spell it structurally; this closes the remaining door, a
 *  cast, so `parseBaseDirectory` in `no-follow-fs` stays its one minting point. */
describe("ResolvedBaseDirectory minting", () => {
  it("is cast to in no production module but its own", () => {
    expectBrandMintedOnlyBy("ResolvedBaseDirectory", "src/utils/no-follow-fs.ts");
  });
});
