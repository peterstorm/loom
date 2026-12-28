/**
 * Anchored filesystem primitives shared by every run directory.
 *
 * No open below a run's base directory may follow any symlink component.
 * Leaf symlinks may be safely removed or atomically replaced because those
 * pathname operations act on the link itself. The opening guarantee is
 * enforced on both supported platforms through different kernel facilities:
 *
 * - **Linux — anchored to a descriptor.** Each absolute path is opened one
 *   component at a time relative to the descriptor for its parent, addressed
 *   through `/proc/self/fd/<fd>/<child>`, so `O_NOFOLLOW` protects every hop
 *   AND validation and use share one retained descriptor. A component swapped
 *   after validation therefore cannot redirect a later read or pathname
 *   mutation.
 *
 * - **macOS — anchored to a real path.** Darwin has no usable fd→path bridge:
 *   `/dev/fd/<fd>` is an fdesc node, not a directory, and Node exposes no
 *   `openat`. Instead every open carries Darwin's `O_NOFOLLOW_ANY`, which makes
 *   the kernel reject the open with ELOOP if ANY component of the path is a
 *   symlink, evaluated over the whole path in one resolution. The one
 *   guarantee darwin cannot reproduce — binding validation and use to a single
 *   descriptor — is documented at the primitive.
 *
 * The run's BASE directory is trusted configuration: see
 * `ensureResolvedBaseDirectory`, which resolves it once so that everything
 * below it can be held to the strict no-symlink rule. On macOS `/tmp` and
 * `/var` are system symlinks, so a strict rule applied from the filesystem
 * root would refuse every real run directory.
 *
 * These live in `utils/`, the lowest shell layer, importing node builtins,
 * the pure core's result type and lock wait policy (`core/lock-wait.ts`), and
 * the leaf `describe-cause` helper and `lock-contention` wait driver only,
 * because every shell layer needs them: the orchestration adapters (the
 * anchored `RunDirHandle`, panel and report stores, as ADR-0004 assigns), the
 * machine's task-graph pointer, the protected state writer, the CLI and the
 * hook handlers. Placing them here keeps every one of those import edges
 * pointing inward; callers import them rather than recreating no-follow
 * authority at each call site.
 */

import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { LOCK_WAIT_POLICY, type LockHolder, type LockWaitPolicy } from "../core/lock-wait";
import { describeCause } from "./describe-cause";
import { waitForLock, type LockAttempt } from "./lock-contention";

const ANCHORED_DIRECTORY_CAPABILITY: unique symbol = Symbol("loom.anchored-directory");
const LIVE_ANCHORED_DIRECTORIES = new WeakSet<object>();
const REVOKED_ANCHORED_DIRECTORIES = new WeakSet<object>();

declare const anchoredFdBrand: unique symbol;
export type AnchoredDirectoryFd = number & { readonly [anchoredFdBrand]: "anchored-directory-fd" };

/**
 * A live, runtime-authenticated directory capability. Linux addresses children
 * through the retained descriptor; Darwin uses the proven-real path while
 * retaining the descriptor for identity and lifetime authority.
 *
 * `path` is where the directory was when it was opened. On Linux it only names
 * the directory to a reader: no operation goes through it.
 */
export type AnchoredDirectory =
  | Readonly<{
      anchor: "descriptor";
      fd: AnchoredDirectoryFd;
      path: string;
      [ANCHORED_DIRECTORY_CAPABILITY]: true;
    }>
  | Readonly<{
      anchor: "real-path";
      fd: AnchoredDirectoryFd;
      path: string;
      [ANCHORED_DIRECTORY_CAPABILITY]: true;
    }>;

function assertAnchoredDirectory(directory: AnchoredDirectory): void {
  const candidate = directory as unknown as Record<PropertyKey, unknown>;
  const validAnchor = candidate.anchor === "descriptor" ||
    (candidate.anchor === "real-path" && typeof candidate.path === "string" && isAbsolute(candidate.path));
  if (!LIVE_ANCHORED_DIRECTORIES.has(directory) || REVOKED_ANCHORED_DIRECTORIES.has(directory) ||
      candidate[ANCHORED_DIRECTORY_CAPABILITY] !== true || !validAnchor ||
      typeof candidate.fd !== "number" || !Number.isSafeInteger(candidate.fd) || candidate.fd < 0) {
    throw new Error("anchored directory capability was not produced by the no-follow filesystem boundary");
  }
}

/** Stable identity used to reject a pathname that was rebound after capture. */
export type AnchoredDirectoryIdentity = Readonly<{ device: bigint; inode: bigint }>;

export function anchoredDirectoryIdentity(directory: AnchoredDirectory): AnchoredDirectoryIdentity {
  assertAnchoredDirectory(directory);
  const stat = fstatSync(directory.fd, { bigint: true });
  return Object.freeze({ device: stat.dev, inode: stat.ino });
}

export function anchoredDirectoryHasIdentity(
  directory: AnchoredDirectory,
  expected: AnchoredDirectoryIdentity,
): boolean {
  const observed = anchoredDirectoryIdentity(directory);
  return observed.device === expected.device && observed.inode === expected.inode;
}

export function assertAnchoredFilesystemPlatformSupported(
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error(
      `Loom orchestration requires POSIX anchored-filesystem operations; platform ${platform} is unsupported`,
    );
  }
  if (platform === "darwin") assertDarwinNoFollowAnyCapability();
}

/**
 * Darwin kernels first honored `O_NOFOLLOW_ANY` on macOS 13. An older kernel
 * either fails every flagged open (fail-closed breakage) or silently ignores
 * the unknown bit — which would open planted symlinks with NO protection and
 * defeat the guarantee this module exists to enforce. The one-time probe below
 * converts either unknown-kernel behavior into a fail-closed startup error: a
 * planted symlink chain must be refused with ELOOP, and nothing else counts as
 * proof.
 */
let darwinCapabilityVerified = false;
function assertDarwinNoFollowAnyCapability(): void {
  if (darwinCapabilityVerified) return;
  const probeDir = realpathSync.native(mkdtempSync(join(tmpdir(), "loom-anchor-probe-")));
  let primaryError: unknown = null;
  try {
    symlinkSync(".", join(probeDir, "planted-link"));
    let refusedWithEloop = false;
    try {
      const unexpectedFd = openSync(
        join(probeDir, "planted-link"),
        fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | DARWIN_O_NOFOLLOW_ANY,
      );
      const closeError = closeFileDescriptor(unexpectedFd, null, "darwin O_NOFOLLOW_ANY capability probe");
      if (closeError !== null) throw closeError;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") refusedWithEloop = true;
      else {
        throw new Error(
          `darwin O_NOFOLLOW_ANY capability probe failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    if (!refusedWithEloop) {
      throw new Error(
        "darwin kernel did not refuse an anchored open through a symlink with ELOOP — " +
          "O_NOFOLLOW_ANY requires macOS 13 or newer; refusing unsafe anchored filesystem operations",
      );
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      rmSync(probeDir, { recursive: true, force: true });
    } catch (cleanupError) {
      if (primaryError !== null) {
        throw new AggregateError(
          [primaryError, cleanupError],
          `darwin O_NOFOLLOW_ANY capability probe failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}) ` +
            `and its directory could not be cleaned up (${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)})`,
        );
      }
      throw cleanupError;
    }
  }
  darwinCapabilityVerified = true;
}

function noFollowFlag(): number {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) {
    throw new Error("O_NOFOLLOW is unavailable; refusing an unsafe run artifact write");
  }
  return noFollow;
}

/**
 * Darwin's `O_NOFOLLOW_ANY` (`sys/fcntl.h`): refuse the open with ELOOP if any
 * component of the path is a symlink, not merely the last one. Node does not
 * surface it in `fs.constants`, so the platform value is named here.
 */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

/**
 * The no-follow mask for one anchored open.
 *
 * On darwin this is `O_NOFOLLOW_ANY` INSTEAD of `O_NOFOLLOW`, never both: the
 * kernel rejects the pair with EINVAL, and it does not need them — the "any"
 * form already covers the final component as well as every ancestor. On Linux
 * `O_NOFOLLOW` is the whole story, because descriptor anchoring gives each hop
 * its own open and therefore its own leaf check.
 */
function noFollowMask(): number {
  return process.platform === "darwin" ? DARWIN_O_NOFOLLOW_ANY : noFollowFlag();
}

function directoryFlag(): number {
  assertAnchoredFilesystemPlatformSupported();
  const directory = fsConstants.O_DIRECTORY;
  if (typeof directory !== "number" || directory === 0) {
    throw new Error(
      `anchored directory traversal is unavailable on ${process.platform}; refusing an unsafe run artifact write`,
    );
  }
  return directory;
}

/** Open one leaf under an anchor, following no component of its path. */
const leafFlags = (extra: number): number => extra | noFollowMask();

/** Open one directory under an anchor, following no component of its path. */
const dirFlags = (): number => fsConstants.O_RDONLY | directoryFlag() | noFollowMask();

/**
 * The path that addresses an anchored directory's children: the retained
 * descriptor on Linux, the proven-real path on darwin. One enforcement point
 * for the descriptor-versus-real-path addressing decision.
 */
function anchoredDirectoryPath(directory: AnchoredDirectory): string {
  return directory.anchor === "descriptor" ? `/proc/self/fd/${directory.fd}` : directory.path;
}

export function anchoredChildPath(directory: AnchoredDirectory, child: string): string {
  assertAnchoredDirectory(directory);
  assertLeafName(child);
  return join(anchoredDirectoryPath(directory), child);
}

/** The fields of a filesystem error that spell the path it was given. */
const ERROR_PATH_FIELDS = ["message", "stack", "path", "dest"] as const;

/**
 * `error` with `address`, the descriptor path an operation went through,
 * spelled as `path`, the directory it stands for. A descriptor number means
 * nothing to a reader and differs from one process to the next. The error is
 * changed in place, so its class, errno and identity stay what they were.
 */
function namingPath(error: unknown, address: string, path: string): unknown {
  if (!(error instanceof Error) || address === path) return error;
  const addressed = new RegExp(`${address}(?:/|(?=')|$)`, "gu");
  for (const field of ERROR_PATH_FIELDS) {
    const text: unknown = Reflect.get(error, field);
    if (typeof text !== "string") continue;
    Reflect.set(error, field, text.replace(addressed, (found) => found.endsWith("/") ? join(path, "/") : path));
  }
  return error;
}

/** Run one filesystem call on `directory`'s children; `at` addresses a child, and a failure names it by its path. */
function onAnchor<T>(directory: AnchoredDirectory, call: (at: (child: string) => string) => T): T {
  try {
    return call((child) => anchoredChildPath(directory, child));
  } catch (error) {
    throw namingPath(error, anchoredDirectoryPath(directory), directory.path);
  }
}

const openEntry = (directory: AnchoredDirectory, name: string, flags: number, mode?: number): number =>
  onAnchor(directory, (at) => openSync(at(name), flags, mode));

/** `lstat(2)` of one entry: a symlink is described itself, never its target. */
export const statDirectoryEntryNoFollow = (directory: AnchoredDirectory, name: string): Stats =>
  onAnchor(directory, (at) => lstatSync(at(name)));

/** `link(2)` between two entries of one anchored directory: EEXIST when `to` exists, never a replacement. */
export const linkDirectoryFileNoFollow = (directory: AnchoredDirectory, from: string, to: string): void =>
  onAnchor(directory, (at) => linkSync(at(from), at(to)));

/** `rename(2)` between two entries of one anchored directory; it replaces `to`. */
export const renameDirectoryFileNoFollow = (directory: AnchoredDirectory, from: string, to: string): void =>
  onAnchor(directory, (at) => renameSync(at(from), at(to)));

/** `unlink(2)` of one entry, ENOENT included; `removeDirectoryFileNoFollow` accepts an absent one. */
export const unlinkDirectoryFileNoFollow = (directory: AnchoredDirectory, name: string): void =>
  onAnchor(directory, (at) => unlinkSync(at(name)));

/** `mkdir(2)` of one child: EEXIST when anything is there. */
export const makeChildDirectoryNoFollow = (directory: AnchoredDirectory, name: string, mode: number): void =>
  onAnchor(directory, (at) => { mkdirSync(at(name), { mode }); });

/** Release a directory anchor. The descriptor is the only owned resource. */
function revokeAnchoredDirectory(directory: AnchoredDirectory): void {
  assertAnchoredDirectory(directory);
  REVOKED_ANCHORED_DIRECTORIES.add(directory);
  LIVE_ANCHORED_DIRECTORIES.delete(directory);
}

export function closeAnchoredDirectory(directory: AnchoredDirectory): void {
  revokeAnchoredDirectory(directory);
  closeSync(directory.fd);
}

const anchorFor = (fd: number, path: string): AnchoredDirectory => {
  const branded = fd as AnchoredDirectoryFd;
  const directory = process.platform === "darwin"
    ? {
        anchor: "real-path" as const,
        fd: branded,
        path,
        [ANCHORED_DIRECTORY_CAPABILITY]: true as const,
      }
    : {
        anchor: "descriptor" as const,
        fd: branded,
        path,
        [ANCHORED_DIRECTORY_CAPABILITY]: true as const,
      };
  Object.defineProperty(directory, ANCHORED_DIRECTORY_CAPABILITY, { enumerable: false });
  LIVE_ANCHORED_DIRECTORIES.add(directory);
  return Object.freeze(directory);
};

declare const resolvedBaseDirectoryBrand: unique symbol;

/**
 * A base directory resolved to its real path: no component of it is a
 * symlink. Its brand key is a module-private unique symbol, so no other module
 * can spell the type structurally: `parseBaseDirectory` is its one minting
 * point, with one error channel, and every exported resolver is a projection
 * of it (`resolveBaseDirectory` unwraps it, `resolveNamedBaseDirectory` names
 * its failure, `resolveDeclaredWorkingDirectory` types that failure for a
 * declared cwd, `ensureResolvedBaseDirectory` creates the directory first). A
 * function that takes one knows its base was resolved exactly once and holds
 * everything below it to the strict no-follow rule. `no-follow-fs.test.ts`
 * refuses a cast to it in any other production module (`engine/src`, `pi/`).
 */
export type ResolvedBaseDirectory = string & { readonly [resolvedBaseDirectoryBrand]: "resolved-base-directory" };

/**
 * Resolve a configured BASE directory to its real path, creating it if absent.
 *
 * The base is the one place a symlink is legitimate rather than hostile: on
 * macOS `/tmp` and `/var` are system symlinks (`/tmp` → `/private/tmp`), so a
 * strict no-symlink rule applied from the filesystem root would refuse every
 * real run directory. Resolving the base once moves that tolerance to a single
 * documented point — after this returns, every path built under the result can
 * be, and is, held to the strict rule.
 *
 * This canonicalization contract is platform-independent: a configured base
 * may itself contain symlinks and is returned as their real target. Strict
 * no-follow traversal begins below that resolved base.
 */
export function ensureResolvedBaseDirectory(path: string): ResolvedBaseDirectory {
  const absolute = resolve(path);
  mkdirSync(absolute, { recursive: true, mode: 0o700 });
  return resolveBaseDirectory(absolute);
}

/** Why a path has no resolved base: the error resolving it threw (an fs
 *  error, which carries its errno), or the one this module raises for a path
 *  that resolves to something other than a directory. */
type UnresolvableBaseDirectory = Readonly<{ cause: unknown }>;

/**
 * The one minting point of `ResolvedBaseDirectory` (ADR-0116): `path`
 * resolved to its real path without creating it, or the failure that
 * prevented it, on one channel. Every exported resolver projects this, so
 * the base a grant is issued against, consumed against and checked against
 * cannot be minted two ways.
 */
function parseBaseDirectory(path: string): DomainResult<ResolvedBaseDirectory, UnresolvableBaseDirectory> {
  try {
    const real = realpathSync.native(resolve(path));
    if (!lstatSync(real).isDirectory()) {
      return failure({ cause: new Error(`base directory is not a directory: ${real}`) });
    }
    return success(real as ResolvedBaseDirectory);
  } catch (cause) {
    return failure({ cause });
  }
}

/**
 * Resolve a base directory to its real path WITHOUT creating it, minting a
 * `ResolvedBaseDirectory`: an engine-configured base (a run directory, the
 * subagent directory) or the process's own working directory. It is
 * `parseBaseDirectory` unwrapped, rethrowing the failure's own cause.
 *
 * Snapshot and removal callers treat an absent base as the ONE documented
 * absent answer, so unlike `ensureResolvedBaseDirectory` this propagates
 * ENOENT instead of mkdir-ing the base into existence; a path that is not a
 * directory throws too. Everything below the resolved result is still held to
 * the strict no-symlink rule.
 */
export function resolveBaseDirectory(path: string): ResolvedBaseDirectory {
  const parsed = parseBaseDirectory(path);
  if (parsed.ok) return parsed.value;
  throw parsed.error.cause;
}

/**
 * Why a named base cannot be resolved. `absent`: nothing is at the path
 * (ENOENT, which a dangling symlink also answers). `unresolvable`: something is
 * there, or may be, but it does not resolve to a directory (permission denied,
 * a symlink loop, an I/O error, a file). `reason` names the base's role, the
 * path and the thrown cause, whose errno appears once because a Node fs error
 * message already opens with it.
 */
export type NamedBaseFailure = Readonly<{ kind: "absent" | "unresolvable"; reason: string }>;

const errnoCode = (cause: unknown): unknown =>
  cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined;

/**
 * `parseBaseDirectory` with its failure named: the one shape for a shell that
 * resolves a base and reports why it could not, instead of a hand-rolled
 * try/`resolveBaseDirectory`/catch/describe at each site. `role` says what the
 * path is to the caller ("the repository root", "declared working directory").
 */
export function resolveNamedBaseDirectory(
  path: string,
  role: string,
): DomainResult<ResolvedBaseDirectory, NamedBaseFailure> {
  const parsed = parseBaseDirectory(path);
  if (parsed.ok) return parsed;
  const { cause } = parsed.error;
  return failure({
    kind: errnoCode(cause) === "ENOENT" ? "absent" : "unresolvable",
    reason: `${role} ${path} cannot be resolved: ${describeCause(cause)}`,
  });
}

/** Why a declared working directory has no resolved base: `reason` names it and its cause. */
export type UnresolvableWorkingDirectory = Readonly<{ kind: "unresolvable-cwd"; reason: string }>;

/**
 * Parse a working directory a caller or harness declared (a spawn's `cwd`,
 * `CLAUDE_PROJECT_DIR`, the process's own cwd) into its resolved base
 * (ADR-0116). Git's answer for a repository root is parsed through it too.
 *
 * The declared directory is the caller's choice, not an engine-issued path, so
 * a symlink in it is legitimate (macOS `/tmp`, a symlinked `~/dev`). It is
 * resolved here, once, before anything is located from it; the paths the
 * engine then builds below it stay under the strict no-follow rule. A
 * directory that cannot be resolved is a failure naming it and its cause,
 * never a fall-back to its unresolved spelling: `resolveNamedBaseDirectory`'s
 * failure, typed for a declared cwd whether it is absent or unresolvable.
 * `locateDeclaredTaskGraph` (config) composes this with the TaskGraph locator;
 * Pi's write grant mints, re-mints and checks its cwd through the same seam.
 */
export function resolveDeclaredWorkingDirectory(
  path: string,
): DomainResult<ResolvedBaseDirectory, UnresolvableWorkingDirectory> {
  const named = resolveNamedBaseDirectory(path, "declared working directory");
  return named.ok ? named : failure({ kind: "unresolvable-cwd", reason: named.error.reason });
}

function assertLeafName(name: string): void {
  if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw new Error(`anchored directory entry must be one safe leaf name: ${JSON.stringify(name)}`);
  }
}

/**
 * List one anchored directory without resolving its original path again.
 * Linux reads the retained descriptor through `/proc/self/fd`; darwin has no
 * such node, so it reads the proven-real path — whose own components were
 * checked when the anchor was opened.
 */
export function listDirectoryNamesNoFollow(directory: AnchoredDirectory, maximumEntries?: number): readonly string[] {
  assertAnchoredDirectory(directory);
  const address = anchoredDirectoryPath(directory);
  if (maximumEntries === undefined) return Object.freeze(onAnchor(directory, () => readdirSync(address)).sort());
  if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 0) throw new Error("invalid directory entry limit");
  const stream = onAnchor(directory, () => opendirSync(address, { bufferSize: 32 }));
  const names: string[] = [];
  try {
    for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
      if (names.length >= maximumEntries) throw new Error(`directory exceeds ${maximumEntries} entry limit`);
      names.push(entry.name);
    }
  } finally {
    stream.closeSync();
  }
  return Object.freeze(names.sort());
}

/** Open one child directory relative to an anchored directory. */
export function openChildDirectoryNoFollow(directory: AnchoredDirectory, name: string): AnchoredDirectory {
  return anchorFor(openEntry(directory, name, dirFlags()), join(directory.path, name));
}

/** ENOENT is the one errno every absence-handling catch below treats as an
 *  expected answer; every other errno is damage an operator must see. */
const isEnoent = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

function closeFileDescriptor(
  fileDescriptor: number | null,
  primaryError: unknown,
  operation: string,
): unknown {
  if (fileDescriptor === null) return primaryError;
  try {
    closeSync(fileDescriptor);
    return primaryError;
  } catch (closeError) {
    return primaryError === null
      ? closeError
      : new AggregateError([primaryError, closeError], `${operation} and descriptor close both failed`);
  }
}

/** Release an anchor without masking a primary failure or leaking its fd. */
export function closeAnchorGuarded(
  directory: AnchoredDirectory,
  primaryError: unknown,
  operation: string,
): unknown {
  revokeAnchoredDirectory(directory);
  return closeFileDescriptor(directory.fd, primaryError, `${operation} and directory close`);
}

/** Read one leaf relative to an anchored directory, following no component. */
export function readDirectoryFileNoFollow(directory: AnchoredDirectory, name: string, maximumBytes?: number): Buffer {
  assertLeafName(name);
  let fileFd: number | null = null;
  let bytes: Buffer | null = null;
  let primaryError: unknown = null;
  try {
    fileFd = openEntry(directory, name, leafFlags(
      fsConstants.O_RDONLY |(maximumBytes === undefined ? 0 : fsConstants.O_NONBLOCK),
    ));
    bytes = maximumBytes === undefined ? readFileSync(fileFd) : readBoundedRegularFile(fileFd, maximumBytes);
  } catch (error) {
    primaryError = error;
  }
  primaryError = closeFileDescriptor(fileFd, primaryError, `read of ${name}`);
  if (primaryError !== null) throw primaryError;
  if (bytes === null) throw new Error(`read of ${name} produced no bytes`);
  return bytes;
}

/** Read at most limit+1 bytes even if the file grows after fstat. Never issue
 * an unbounded fd read; oversize data is rejected before concatenation. */
function readBoundedRegularFile(fd: number, maximumBytes: number): Buffer {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw new Error("invalid file byte limit");
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile()) throw new Error("bounded read requires a regular file");
  if (before.size > BigInt(maximumBytes)) throw new Error(`file exceeds ${maximumBytes} byte limit`);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes - total + 1));
    const count = readSync(fd, chunk, 0, chunk.byteLength, null);
    if (count === 0) break;
    total += count;
    if (total > maximumBytes) throw new Error(`file exceeds ${maximumBytes} byte limit`);
    chunks.push(chunk.subarray(0, count));
  }
  const after = fstatSync(fd, { bigint: true });
  if (before.size !== after.size || before.mode !== after.mode || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("file changed during bounded read");
  }
  return Buffer.concat(chunks, total);
}

function writeDirectoryLeafNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
  flags: number,
  operation: string,
): void {
  assertLeafName(name);
  let fileFd: number | null = null;
  let primaryError: unknown = null;
  try {
    fileFd = openEntry(directory, name, leafFlags(flags), 0o600);
    writeFileSync(fileFd, data);
  } catch (error) {
    primaryError = error;
  }
  primaryError = closeFileDescriptor(fileFd, primaryError, operation);
  if (primaryError !== null) throw primaryError;
}

/** Exclusively publish one leaf relative to an anchored directory. */
export function writeDirectoryFileExclusiveNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
): void {
  writeDirectoryLeafNoFollow(
    directory,
    name,
    data,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    `exclusive write of ${name}`,
  );
}

/**
 * Publish complete prepared bytes without ever exposing a partial final leaf:
 * the bytes land on an exclusively-created prepared name, which is hard-linked
 * to the final name (EEXIST when it already exists — never replaced) and then
 * dropped. An interrupted publish leaves at most the prepared name.
 */
export function publishDirectoryFileExclusiveNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
): void {
  const prepared = `${name}.claim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let primaryError: unknown = null;
  try {
    writeDirectoryFileExclusiveNoFollow(directory, prepared, data);
    linkDirectoryFileNoFollow(directory, prepared, name);
  } catch (error) {
    primaryError = error;
  }
  let cleanupError: unknown = null;
  try {
    removeDirectoryFileNoFollow(directory, prepared);
  } catch (error) {
    cleanupError = error;
  }
  if (primaryError !== null && cleanupError !== null) {
    throw new AggregateError(
      [primaryError, cleanupError],
      `exclusive publication of ${name} and prepared-file cleanup both failed`,
    );
  }
  if (primaryError !== null) throw primaryError;
  if (cleanupError !== null) throw cleanupError;
}

function writeDirectoryFileAtomicPreparedNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
  prepare: (fileDescriptor: number) => void,
): void {
  assertLeafName(name);
  const temporary = `${name}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  assertLeafName(temporary);
  let fileFd: number | null = null;
  let published = false;
  let primaryError: unknown = null;
  try {
    fileFd = openEntry(directory, temporary, leafFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL), 0o600);
    writeFileSync(fileFd, data);
    prepare(fileFd);
    const preparedFd = fileFd;
    fileFd = null;
    closeSync(preparedFd);
    renameDirectoryFileNoFollow(directory, temporary, name);
    published = true;
  } catch (error) {
    primaryError = error;
  } finally {
    primaryError = closeFileDescriptor(fileFd, primaryError, `atomic write of ${name}`);
  }

  let cleanupError: unknown = null;
  if (!published) {
    try {
      unlinkDirectoryFileNoFollow(directory, temporary);
    } catch (error) {
      if (!isEnoent(error)) cleanupError = error;
    }
  }
  if (primaryError !== null && cleanupError !== null) {
    throw new AggregateError(
      [primaryError, cleanupError],
      `atomic write of ${name} and temporary-file cleanup both failed`,
    );
  }
  if (primaryError !== null) throw primaryError;
  if (cleanupError !== null) throw cleanupError;
}

/** Atomically replace one leaf through an exclusively-created no-follow temp. */
export function writeDirectoryFileAtomicNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
): void {
  writeDirectoryFileAtomicPreparedNoFollow(directory, name, data, () => undefined);
}

/**
 * Publish one replacement whose final mode is installed before rename.
 *
 * The target never needs to become writable: bytes and mode are prepared on an
 * exclusively-created leaf, then one anchored pathname rename commits both.
 * Linux addresses that pathname through the retained descriptor; Darwin uses
 * the parent path previously proved with `O_NOFOLLOW_ANY`.
 */
export function writeDirectoryFileAtomicModeNoFollow(
  directory: AnchoredDirectory,
  name: string,
  data: string | Uint8Array,
  mode: number,
): void {
  writeDirectoryFileAtomicPreparedNoFollow(directory, name, data, (fileDescriptor) =>
    fchmodSync(fileDescriptor, mode));
}

/** Remove one anchored leaf; ENOENT is the only idempotent absence. */
export function removeDirectoryFileNoFollow(directory: AnchoredDirectory, name: string): void {
  try {
    unlinkDirectoryFileNoFollow(directory, name);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
}

type LockOwner = Readonly<{ pid: number }>;

/**
 * The owner-token grammar, in one place: a pid, optionally followed by the
 * claim time and randomness that make a token unique. Canonical guard names
 * are hard-linked only after these complete bytes are prepared, so a token
 * that does not match is corruption, never an incomplete claimant to reclaim.
 */
const OWNER_TOKEN = /^[1-9]\d*(?::\d+:[a-z0-9]+)?$/u;

function ownerPid(rawOwner: string): number | null {
  if (!OWNER_TOKEN.test(rawOwner)) return null;
  const pid = Number(rawOwner.split(":", 1)[0]);
  return Number.isSafeInteger(pid) ? pid : null;
}

function parseLockOwner(rawOwner: string, lockName: string): LockOwner {
  const pid = ownerPid(rawOwner);
  if (pid === null) {
    throw new Error(`lock ${lockName} has malformed owner token: ${JSON.stringify(rawOwner)}`);
  }
  return Object.freeze({ pid });
}

function processIsAlive(owner: LockOwner): boolean {
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw new Error(
      `cannot determine whether lock owner pid ${owner.pid} is alive: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Does `name` exist as a readable file-like entry under `directory`, without
 * following a symlink? ENOENT is the ONE absent answer; every other errno —
 * including EISDIR — is rethrown, so an unreadable entry never reads as missing.
 */
function directoryEntryExistsNoFollow(directory: AnchoredDirectory, name: string): boolean {
  try {
    readDirectoryFileNoFollow(directory, name);
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

/**
 * A recovery guard is mutual exclusion, not a lease. Publication exposes only
 * a complete owner token, so abandonment requires a parsed pid the kernel
 * reports gone. Malformed canonical bytes are corruption and fail closed.
 */
type RecoveryGuardSnapshot = Readonly<{
  token: string;
  device: bigint;
  inode: bigint;
}>;

function readRecoveryGuardSnapshot(
  directory: AnchoredDirectory,
  name: string,
): RecoveryGuardSnapshot {
  let fileFd: number | null = null;
  let snapshot: RecoveryGuardSnapshot | null = null;
  let primaryError: unknown = null;
  try {
    fileFd = openEntry(directory, name, leafFlags(fsConstants.O_RDONLY));
    const stat = fstatSync(fileFd, { bigint: true });
    snapshot = Object.freeze({
      token: readFileSync(fileFd).toString("utf-8"),
      device: stat.dev,
      inode: stat.ino,
    });
  } catch (error) {
    primaryError = error;
  }
  primaryError = closeFileDescriptor(fileFd, primaryError, `read of recovery guard ${name}`);
  if (primaryError !== null) throw primaryError;
  if (snapshot === null) throw new Error(`read of recovery guard ${name} produced no snapshot`);
  return snapshot;
}

function sameRecoveryGuard(left: RecoveryGuardSnapshot, right: RecoveryGuardSnapshot): boolean {
  return left.token === right.token && left.device === right.device && left.inode === right.inode;
}

function recoveryGuardIsAbandoned(snapshot: RecoveryGuardSnapshot): boolean {
  const claimedPid = ownerPid(snapshot.token);
  if (claimedPid === null) {
    throw new Error(`recovery guard has malformed owner token: ${JSON.stringify(snapshot.token)}`);
  }
  return !processIsAlive({ pid: claimedPid });
}

const recoveryTombPrefix = (recoveryName: string): string => `${recoveryName}.tomb-`;

function recoveryTombName(directory: AnchoredDirectory, recoveryName: string, maximumEntries?: number): string | null {
  return listDirectoryNamesNoFollow(directory, maximumEntries)
    .find((name) => name.startsWith(recoveryTombPrefix(recoveryName))) ?? null;
}

/**
 * Finish an atomically claimed recovery guard.
 *
 * The tomb pathname owns one exact inode. A live guard moved by a race is
 * restored with a hard link that cannot replace a newer canonical guard; an
 * abandoned guard is deleted only at its unique tomb name. Acquirers treat a
 * tomb as recovery in progress, so the canonical-name gap cannot admit another
 * stale-lock recovery.
 */
function settleRecoveryGuardTomb(
  directory: AnchoredDirectory,
  recoveryName: string,
  tombName: string,
): boolean {
  let tomb: RecoveryGuardSnapshot;
  try {
    tomb = readRecoveryGuardSnapshot(directory, tombName);
  } catch (error) {
    if (isEnoent(error)) return true;
    throw new Error(
      `cannot inspect recovery guard tomb ${tombName}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!recoveryGuardIsAbandoned(tomb)) {
    try {
      linkDirectoryFileNoFollow(directory, tombName, recoveryName);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error(
          `cannot restore live recovery guard ${recoveryName}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      try {
        const canonical = readRecoveryGuardSnapshot(directory, recoveryName);
        if (!sameRecoveryGuard(canonical, tomb)) return false;
      } catch (readError) {
        if (isEnoent(readError)) return false;
        throw readError;
      }
    }
    removeDirectoryFileNoFollow(directory, tombName);
    return true;
  }

  // Re-read the tomb immediately before unlink. This narrows the pathname race
  // and revalidates the exact abandoned token/inode just before removal; Node
  // exposes no unlinkat-by-retained-fd primitive, so it is not an atomic proof
  // of which inode the following pathname unlink will remove.
  const confirmed = readRecoveryGuardSnapshot(directory, tombName);
  if (!sameRecoveryGuard(confirmed, tomb) || !recoveryGuardIsAbandoned(confirmed)) return false;
  removeDirectoryFileNoFollow(directory, tombName);
  process.stderr.write(
    `loom: reclaimed the recovery guard ${recoveryName} of a dead or vanished claimant; ` +
      "a prior lock recovery was interrupted\n",
  );
  return true;
}

function reclaimAbandonedRecoveryGuard(
  directory: AnchoredDirectory,
  recoveryName: string,
  maximumEntries?: number,
): boolean {
  const existingTomb = recoveryTombName(directory, recoveryName, maximumEntries);
  if (existingTomb !== null) return settleRecoveryGuardTomb(directory, recoveryName, existingTomb);

  let observed: RecoveryGuardSnapshot;
  try {
    observed = readRecoveryGuardSnapshot(directory, recoveryName);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw new Error(
      `cannot inspect recovery guard ${recoveryName}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!recoveryGuardIsAbandoned(observed)) return false;

  const tombName = `${recoveryTombPrefix(recoveryName)}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    renameDirectoryFileNoFollow(directory, recoveryName, tombName);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw new Error(
      `cannot claim abandoned recovery guard ${recoveryName}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return settleRecoveryGuardTomb(directory, recoveryName, tombName);
}

function removeOwnedRecoveryEntry(
  directory: AnchoredDirectory,
  name: string,
  recoveryToken: string,
): void {
  let observed: string;
  try {
    observed = readDirectoryFileNoFollow(directory, name).toString("utf-8");
  } catch (error) {
    if (isEnoent(error)) return;
    throw new Error(
      `cannot inspect recovery guard ${name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (observed !== recoveryToken) return;
  try {
    unlinkDirectoryFileNoFollow(directory, name);
  } catch (error) {
    if (isEnoent(error)) return;
    throw new Error(
      `cannot remove recovery guard ${name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function removeOwnedRecoveryGuard(
  directory: AnchoredDirectory,
  recoveryName: string,
  recoveryToken: string,
  maximumEntries?: number,
): void {
  const ownedNames = [
    recoveryName,
    ...listDirectoryNamesNoFollow(directory, maximumEntries)
      .filter((name) => name.startsWith(recoveryTombPrefix(recoveryName))),
  ];
  const failures: unknown[] = [];
  for (const name of ownedNames) {
    try {
      removeOwnedRecoveryEntry(directory, name, recoveryToken);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `multiple owned recovery entries for ${recoveryName} could not be cleaned up`);
  }
}

/**
 * Recover one stale anchored lock without ever removing a lock that may still
 * have a live owner. Child names are descriptor-relative on Linux and relative
 * to the O_NOFOLLOW_ANY-proven pathname on Darwin. The owner is inspected
 * while the canonical lock name remains occupied; only a proven-dead owner may
 * be moved aside. The
 * tombstone is then re-read to close the release/reacquire race between the
 * first observation and the rename.
 *
 * Stale recovery is serialized by a second exclusive name. Every normal
 * acquirer checks that guard both before and after publishing its owner token,
 * so a contender created just as recovery begins withdraws before entering its
 * critical section. While the guard is held, no new owner can become live and
 * the canonical stale inode cannot be replaced between observation and rename.
 */
export function recoverStaleDirectoryLock(
  directory: AnchoredDirectory,
  lockName: string,
  afterTombstoned: (tombName: string) => void = () => undefined,
  maximumEntries?: number,
): boolean {
  const recoveryName = `${lockName}.recovery`;
  const recoveryToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 12)}`;
  if (recoveryTombName(directory, recoveryName, maximumEntries) !== null) return false;
  try {
    publishDirectoryFileExclusiveNoFollow(directory, recoveryName, recoveryToken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  // A reclaimer may have atomically tombstoned the preceding guard between
  // our pre-check and exclusive publication. Withdraw this exact replacement
  // before it can authorize a concurrent stale-lock recovery.
  if (recoveryTombName(directory, recoveryName, maximumEntries) !== null) {
    removeOwnedRecoveryGuard(directory, recoveryName, recoveryToken, maximumEntries);
    return false;
  }

  let primaryFailed = false;
  let primaryError: unknown;
  try {
    let observedOwner: string;
    try {
      observedOwner = readDirectoryFileNoFollow(directory, lockName).toString("utf-8");
    } catch (error) {
      // A vanished lock is the one expected race — recovery stands down. Any
      // other read failure (EACCES/EPERM, ELOOP, ENOTDIR, EIO, corruption) is
      // an attack or damage an operator must see, not contention.
      if (isEnoent(error)) return false;
      throw new Error(
        `cannot inspect lock ${lockName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // An exclusively-created lock is observable for a moment before its owner
    // token lands. Such a claimant can become live at any instant, so its lock
    // is never stale — recovery stands down and the caller retries.
    if (observedOwner.trim().length === 0) return false;
    if (processIsAlive(parseLockOwner(observedOwner, lockName))) return false;

    const tomb = `${lockName}.tomb-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      renameDirectoryFileNoFollow(directory, lockName, tomb);
      afterTombstoned(tomb);
    } catch (error) {
      if (isEnoent(error)) return false;
      throw new Error(
        `cannot tombstone stale lock ${lockName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let tombOwner: string | null = null;
    try {
      tombOwner = readDirectoryFileNoFollow(directory, tomb).toString("utf-8");
    } catch (error) {
      // Absent tombstone is the expected race (restore below). Anything else
      // (EACCES/EPERM, EIO, ELOOP, ENOTDIR, corrupt contents) is damage an
      // operator must see, not quiet contention.
      if (isEnoent(error)) tombOwner = null;
      else {
        throw new Error(
          `cannot verify tombstoned lock ${tomb}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (tombOwner !== observedOwner || tombOwner === null ||
        processIsAlive(parseLockOwner(tombOwner, tomb))) {
      try {
        renameDirectoryFileNoFollow(directory, tomb, lockName);
      } catch (error) {
        // The recovery guard prevents a new legitimate owner from occupying
        // the canonical name. Failure here is therefore corruption; surface it
        // with the lock name instead of reporting mere contention.
        throw new Error(
          `cannot restore lock ${lockName} after failed tombstone verification: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return false;
    }
    unlinkDirectoryFileNoFollow(directory, tomb);
    return true;
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
    throw error;
  } finally {
    try {
      removeOwnedRecoveryGuard(directory, recoveryName, recoveryToken, maximumEntries);
    } catch (cleanupError) {
      if (primaryFailed) {
        throw new AggregateError(
          [primaryError, cleanupError],
          `stale lock recovery for ${lockName} failed and its recovery guard could not be cleaned up`,
        );
      }
      throw cleanupError;
    }
  }
}

/** One leaf's bytes as text, or null when it is absent; every other read failure is damage and throws. */
function readLeafTextOrNull(directory: AnchoredDirectory, name: string): string | null {
  try {
    return readDirectoryFileNoFollow(directory, name).toString("utf-8");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function recoveryInProgress(directory: AnchoredDirectory, recoveryName: string, maximumEntries?: number): boolean {
  return directoryEntryExistsNoFollow(directory, recoveryName) ||
    recoveryTombName(directory, recoveryName, maximumEntries) !== null;
}

/** Who holds a recovery in progress: its guard's token, else the tomb a reclaimer left. */
const recoveryHolder = (directory: AnchoredDirectory, recoveryName: string, maximumEntries?: number): LockHolder =>
  readLeafTextOrNull(directory, recoveryName) ?? recoveryTombName(directory, recoveryName, maximumEntries);

/**
 * Whether an occupied lock's owner may be stale, so that guarded recovery is
 * worth attempting (ADR-0155): a token naming a pid the kernel reports gone,
 * or a token that names no pid at all (recovery then refuses it as malformed,
 * as it always has). A live owner, a claim whose token has not landed and a
 * lock that has just vanished are waited on, never recovered: recovery takes
 * the guard every other contender must yield to, so running it against a live
 * holder only slows the queue. Recovery re-checks all of this under its guard.
 */
function ownerMayBeStale(owner: string | null): boolean {
  if (owner === null || owner.trim().length === 0) return false;
  const pid = ownerPid(owner);
  return pid === null || !processIsAlive({ pid });
}

/** Publish our owner token as the lock: true when it is now ours, false when another holds it. */
function publishLockToken(directory: AnchoredDirectory, lockName: string, ownerToken: string): boolean {
  try {
    writeDirectoryFileExclusiveNoFollow(directory, lockName, ownerToken);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

const RETRY_NOW: LockAttempt<never> = Object.freeze({ kind: "retry-now" });
const heldBy = (holder: LockHolder): LockAttempt<never> => ({ kind: "held", holder });

/**
 * One anchored acquisition attempt (ADR-0155): ours (its owner token), retried
 * at once after reclaiming an abandoned recovery guard or a stale lock, or
 * held by an observed holder: the recovery guard's token while a recovery is
 * in progress, else the lock's owner token.
 */
function attemptDirectoryLock(
  directory: AnchoredDirectory,
  lockName: string,
  ownerToken: string,
  maximumEntries: number | undefined,
): LockAttempt<string> {
  const recoveryName = `${lockName}.recovery`;
  if (recoveryInProgress(directory, recoveryName, maximumEntries)) {
    if (reclaimAbandonedRecoveryGuard(directory, recoveryName, maximumEntries)) return RETRY_NOW;
    return heldBy(recoveryHolder(directory, recoveryName, maximumEntries));
  }
  if (!publishLockToken(directory, lockName, ownerToken)) {
    const owner = readLeafTextOrNull(directory, lockName);
    if (ownerMayBeStale(owner) && recoverStaleDirectoryLock(directory, lockName, undefined, maximumEntries)) return RETRY_NOW;
    return heldBy(owner);
  }
  // Once published, every post-acquisition refusal must release our token,
  // including directory growth exceeding the enumeration budget.
  let recoveryPending: boolean;
  try {
    recoveryPending = recoveryInProgress(directory, recoveryName, maximumEntries);
  } catch (error) {
    try { releaseDirectoryLock(directory, lockName, ownerToken); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "lock admission and release both failed"); }
    throw error;
  }
  if (!recoveryPending) return { kind: "acquired", value: ownerToken };
  releaseDirectoryLock(directory, lockName, ownerToken);
  return heldBy(recoveryHolder(directory, recoveryName, maximumEntries));
}

function acquireDirectoryLock(
  directory: AnchoredDirectory,
  lockName: string,
  maximumEntries: number | undefined,
  policy: LockWaitPolicy,
): Promise<string> {
  const ownerToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 12)}`;
  return waitForLock(
    { kind: "anchored", leaf: lockName },
    () => attemptDirectoryLock(directory, lockName, ownerToken, maximumEntries),
    policy,
  );
}

function releaseDirectoryLock(directory: AnchoredDirectory, lockName: string, ownerToken: string): void {
  try {
    const observed = readDirectoryFileNoFollow(directory, lockName).toString("utf-8");
    if (observed !== ownerToken) {
      throw new Error(`anchored lock ${lockName} ownership lost: expected ${ownerToken}, found ${observed}`);
    }
    unlinkDirectoryFileNoFollow(directory, lockName);
  } catch (error) {
    throw new Error(
      `cannot release anchored lock ${lockName}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Hold one lock inside an already-retained directory capability. A wait that
 * stays contended (ADR-0155) throws `LockContentionError` before `operation`
 * runs; `policy` is the production one unless a test needs a faster give-up.
 */
export async function withAnchoredDirectoryHandleLock<T>(
  anchored: AnchoredDirectory,
  lockName: string,
  operation: (directory: AnchoredDirectory) => T | Promise<T>,
  maximumEntries?: number,
  policy: LockWaitPolicy = LOCK_WAIT_POLICY,
): Promise<T> {
  assertLeafName(lockName);
  const ownerToken = await acquireDirectoryLock(anchored, lockName, maximumEntries, policy);
  let operationFailed = false;
  let operationError: unknown;
  try {
    return await operation(anchored);
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    try {
      releaseDirectoryLock(anchored, lockName, ownerToken);
    } catch (releaseError) {
      if (operationFailed) {
        throw new AggregateError(
          [operationError, releaseError],
          `anchored operation failed and lock ${lockName} could not be released`,
        );
      }
      throw releaseError;
    }
  }
}

/**
 * Hold a lock and its target directory through one anchored capability.
 *
 * On Linux the retained descriptor is the anchor, so no path swap after
 * acquisition can redirect either the lock or the callback's I/O. On darwin
 * the anchor is the proven-real path; a component swapped after acquisition
 * remains the documented accepted risk (see module header).
 */
export async function withAnchoredDirectoryLock<T>(
  directory: string,
  lockName: string,
  operation: (directory: AnchoredDirectory) => T | Promise<T>,
  maximumEntries?: number,
  policy: LockWaitPolicy = LOCK_WAIT_POLICY,
): Promise<T> {
  const anchored = openDirectoryNoFollow(directory);
  let outcome: AnchoredOperation<T>;
  try {
    outcome = {
      kind: "returned",
      value: await withAnchoredDirectoryHandleLock(anchored, lockName, operation, maximumEntries, policy),
    };
  } catch (error) {
    outcome = { kind: "threw", error };
  }
  return finishAnchoredOperation(anchored, outcome, `anchored lock ${lockName}`);
}

/**
 * Anchor an absolute directory path without following a symlink component.
 *
 * Linux walks each component relative to a retained parent descriptor with
 * `O_NOFOLLOW`. Darwin performs one whole-path open with `O_NOFOLLOW_ANY` and
 * retains both that descriptor and the proven pathname.
 */
export function openDirectoryNoFollow(path: string): AnchoredDirectory {
  const absolute = resolve(path);
  if (process.platform === "darwin") {
    // Darwin has no usable fd→path bridge: `/dev/fd/<fd>` is an fdesc node,
    // not a directory, and Node exposes no `openat`. `O_NOFOLLOW_ANY` asks the
    // kernel for the same whole-path guarantee in ONE resolution — the open
    // fails with ELOOP if ANY component is a symlink. Child operations retain
    // this proven pathname because Node exposes no openat; a component swapped
    // after acquisition remains the accepted Darwin risk documented above.
    return anchorFor(openSync(absolute, dirFlags()), absolute);
  }
  const root = parse(absolute).root;
  let current = openSync(root, dirFlags());
  let walked = root;
  try {
    const components = relative(root, absolute).split(sep).filter(Boolean);
    for (const component of components) {
      const address = `/proc/self/fd/${current}`;
      let next: number;
      try {
        next = openSync(`${address}/${component}`, dirFlags());
      } catch (error) {
        throw namingPath(error, address, walked);
      }
      const previous = current;
      current = next;
      walked = join(walked, component);
      // A throwing close must not replace the walk error nor leak the fd we
      // just opened: `current` is adopted before the close can fail, and the
      // outer catch releases it. The ELOOP diagnostic naming the hostile
      // component is the single most valuable error this primitive produces.
      const closeError = closeFileDescriptor(previous, null, `anchored walk of ${component}`);
      if (closeError !== null) throw closeError;
    }
    return anchorFor(current, absolute);
  } catch (error) {
    throw closeFileDescriptor(current, error, `anchored walk of ${absolute}`);
  }
}

/** Create an absolute directory path without following any existing symlink. */
export function ensureDirectoryNoFollow(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const rootDirectory = openDirectoryNoFollow(root);
  try {
    ensureRelativeDirectoryNoFollow(rootDirectory, root, absolute);
  } finally {
    closeAnchoredDirectory(rootDirectory);
  }
}

/**
 * Create a run subdirectory one anchored component at a time.
 *
 * `mkdirSync(path, { recursive: true })` hands the whole path to the kernel
 * with ordinary symlink-following semantics, so a swapped component would have
 * directories created at the link's TARGET. Walking one component at a time
 * refuses that instead: on Linux both mkdir and open resolve relative to a
 * retained parent descriptor. On Darwin the retained parent identity is
 * re-proved through `O_NOFOLLOW_ANY` immediately before mkdir, and the child is
 * then opened with `O_NOFOLLOW_ANY`. That refuses an ancestor already swapped
 * at either proof; Node exposes no `mkdirat`, so the pathname-only Darwin branch
 * cannot claim descriptor-relative creation between those adjacent checks.
 */
function proveDarwinParentPath(directory: AnchoredDirectory): void {
  if (directory.anchor !== "real-path") return;
  const expected = anchoredDirectoryIdentity(directory);
  let proofFd: number | null = null;
  let primaryError: unknown = null;
  try {
    proofFd = openSync(directory.path, dirFlags());
    const observed = fstatSync(proofFd, { bigint: true });
    if (observed.dev !== expected.device || observed.ino !== expected.inode) {
      throw new Error(`darwin anchored parent path changed identity before directory creation: ${directory.path}`);
    }
  } catch (error) {
    primaryError = error;
  }
  primaryError = closeFileDescriptor(proofFd, primaryError, `darwin parent proof of ${directory.path}`);
  if (primaryError !== null) throw primaryError;
}

export function ensureRelativeDirectoryNoFollow(
  rootDirectory: AnchoredDirectory,
  runDir: string,
  target: string,
): void {
  const fromRun = relative(resolve(runDir), resolve(target));
  if (fromRun === ".." || fromRun.startsWith(`..${sep}`) || isAbsolute(fromRun)) {
    throw new Error(`run subdirectory escapes run directory: ${target}`);
  }
  const components = fromRun.split(sep).filter(Boolean);
  if (components.length === 0) return;
  let current: AnchoredDirectory = rootDirectory;
  let ownsCurrent = false;
  try {
    for (const component of components) {
      proveDarwinParentPath(current);
      try {
        makeChildDirectoryNoFollow(current, component, 0o700);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // The no-follow open checks the created/existing child before it becomes
      // the parent authority for another mkdir. On Darwin it also re-checks
      // every ancestor in the whole pathname after creation.
      const next = openChildDirectoryNoFollow(current, component);
      if (ownsCurrent) closeAnchoredDirectory(current);
      current = next;
      ownsCurrent = true;
    }
  } finally {
    if (ownsCurrent) closeAnchoredDirectory(current);
  }
}

type AnchoredOperation<T> =
  | Readonly<{ kind: "returned"; value: T }>
  | Readonly<{ kind: "threw"; error: unknown }>;

function finishAnchoredOperation<T>(
  directory: AnchoredDirectory,
  outcome: AnchoredOperation<T>,
  operation: string,
): T {
  const failure = closeAnchorGuarded(
    directory,
    outcome.kind === "threw" ? outcome.error : null,
    operation,
  );
  if (failure !== null) throw failure;
  if (outcome.kind === "threw") throw outcome.error;
  return outcome.value;
}

function withOpenedDirectoryNoFollow<T>(
  path: string,
  operation: string,
  use: (directory: AnchoredDirectory) => T,
): T {
  const directory = openDirectoryNoFollow(path);
  let outcome: AnchoredOperation<T>;
  try {
    outcome = { kind: "returned", value: use(directory) };
  } catch (error) {
    outcome = { kind: "threw", error };
  }
  return finishAnchoredOperation(directory, outcome, operation);
}

function writeAnchoredRunFile(path: string, data: string | Uint8Array, exclusive: boolean): void {
  const name = basename(path);
  withOpenedDirectoryNoFollow(dirname(path), `write of ${name}`, (parent) =>
    writeDirectoryLeafNoFollow(
      parent,
      name,
      data,
      fsConstants.O_WRONLY | fsConstants.O_CREAT |
        (exclusive ? fsConstants.O_EXCL : fsConstants.O_TRUNC),
      `write of ${name}`,
    ));
}

export function writeRunFileNoFollow(path: string, data: string): void {
  writeAnchoredRunFile(path, data, false);
}

/** Claim one fresh authority artifact without following or replacing a leaf. */
export function writeRunFileExclusiveNoFollow(path: string, data: string): void {
  writeAnchoredRunFile(path, data, true);
}

/**
 * Claim one fresh immutable byte artifact without following or replacing a leaf.
 *
 * Raw harness transcripts and binary artifacts must survive byte-for-byte, so
 * they never pass through a string encoding on the way in.
 */
export function writeRunBytesExclusiveNoFollow(path: string, bytes: Uint8Array): void {
  writeAnchoredRunFile(path, bytes, true);
}

/**
 * The same claim, whole or not at all: an interrupted write never leaves a
 * partial file under the final name, so an effect repeated after a crash
 * finds either nothing or the very bytes it writes.
 */
export function publishRunBytesExclusiveNoFollow(path: string, bytes: Uint8Array): void {
  const name = basename(path);
  withOpenedDirectoryNoFollow(dirname(path), `publication of ${name}`, (parent) =>
    publishDirectoryFileExclusiveNoFollow(parent, name, bytes));
}

/** Read one run artifact with no component of its path followed. */
export function readRunFileNoFollow(path: string): string {
  return readAnchoredRunFile(path).toString("utf-8");
}

/** Read exact bytes back, without any encoding round trip. */
export function readRunBytesNoFollow(path: string, maximumBytes?: number): Buffer {
  return readAnchoredRunFile(path, maximumBytes);
}

function readAnchoredRunFile(path: string, maximumBytes?: number): Buffer {
  return withOpenedDirectoryNoFollow(dirname(path), `read of ${basename(path)}`, (parent) =>
    readDirectoryFileNoFollow(parent, basename(path), maximumBytes));
}

/**
 * Reset one report artifact relative to an anchored parent, never following a
 * leaf: lstat refuses directories and symlinks, and `unlink(2)` removes the
 * link itself.
 *
 * Linux addresses the leaf through the retained descriptor, so a parent
 * renamed and replaced by a foreign symlink cannot redirect the reset.
 * Darwin has no descriptor-relative unlink: the parent's whole path is
 * RE-PROVED with `O_NOFOLLOW_ANY` plus an identity check immediately before
 * the leaf mutation (the same proof `ensureRelativeDirectoryNoFollow` uses
 * before mkdir), and the unlink goes through that proven pathname. A parent
 * renamed and replaced by a planted symlink is refused by the re-proof; a
 * swap inside the proof-to-unlink gap remains the documented darwin risk —
 * the same one every other anchored leaf mutation accepts on this platform.
 */
export function removeDirectoryRegularFileNoFollow(directory: AnchoredDirectory, name: string): void {
  assertAnchoredDirectory(directory);
  if (directory.anchor === "real-path") {
    try {
      proveDarwinParentPath(directory);
    } catch (error) {
      throw new Error(
        `report reset requires descriptor-anchored unlink; darwin parent re-proof failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  try {
    if (!statDirectoryEntryNoFollow(directory, name).isFile()) {
      throw new Error("report reset requires a regular file, never a directory or symlink");
    }
    // unlink never follows a swapped leaf link and never removes a directory.
    unlinkDirectoryFileNoFollow(directory, name);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
}

/** ENOENT (including an absent parent) is the only idempotent absence. */
export function removeRunRegularFileNoFollow(path: string): void {
  try {
    withOpenedDirectoryNoFollow(dirname(path), `report reset of ${basename(path)}`, (parent) =>
      removeDirectoryRegularFileNoFollow(parent, basename(path)));
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
}

/**
 * Remove a run artifact relative to its anchored parent. The leaf is named
 * relative to the anchored parent — the retained descriptor on Linux, the
 * proven-real path on darwin — so unlinking a planted symlink removes the link
 * itself and never its target (unlink(2) never follows the final component).
 */
export function removeRunFileNoFollow(path: string): void {
  withOpenedDirectoryNoFollow(dirname(path), `remove of ${basename(path)}`, (parent) =>
    unlinkDirectoryFileNoFollow(parent, basename(path)));
}

/**
 * Publish staged bytes through one anchored parent directory. Linux resolves
 * both names through the retained descriptor, so a pathname swap cannot
 * redirect them. Darwin uses the O_NOFOLLOW_ANY-proven parent pathname and
 * retains the documented post-acquisition parent-swap risk.
 */
export function publishStagedRunFile(stagedPath: string, finalPath: string): void {
  if (resolve(dirname(stagedPath)) !== resolve(dirname(finalPath))) {
    throw new Error("staged and final run artifacts must share one run directory");
  }
  withOpenedDirectoryNoFollow(dirname(stagedPath), `publish of ${basename(finalPath)}`, (parent) =>
    renameDirectoryFileNoFollow(parent, basename(stagedPath), basename(finalPath)));
}
