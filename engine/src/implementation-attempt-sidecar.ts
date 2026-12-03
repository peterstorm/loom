/**
 * Claude implementation-attempt correlation sidecars.
 *
 * One exact schema and one no-follow filesystem adapter own the complete
 * lifecycle: atomic publication at SubagentStart, snapshot before cleanup at
 * SubagentStop, exact removal during cleanup/rollback, and the read-only
 * listing of one TaskGraph's sidecars (`helper stop-check-plan`,
 * `helper red-then-green-status`).
 */

import { randomUUID } from "node:crypto";
import { linkSync, unlinkSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { match, P } from "ts-pattern";
import { subagentDir } from "./config";
import {
  CanonicalTaskGraphPath,
  judgeRecordedTaskGraph,
  parseRecordedTaskGraphPath,
  sidecarTaskGraphScope,
  type RecordedTaskGraphFailure,
  type RecordedTaskGraphPath,
  type RecordedTaskGraphResolution,
} from "./core/implementation-sidecar-scope";
import {
  anchoredChildPath,
  closeAnchorGuarded,
  ensureResolvedBaseDirectory,
  listDirectoryNamesNoFollow,
  openDirectoryNoFollow,
  readDirectoryFileNoFollow,
  removeDirectoryFileNoFollow,
  resolveBaseDirectory,
  writeDirectoryFileExclusiveNoFollow,
  type AnchoredDirectory,
} from "./utils/no-follow-fs";
import {
  parseImplementationAttemptAuthority,
  type ImplementationAttemptAuthority,
} from "./core/implementation-completion";
import {
  IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX,
  parseReportedAgentId,
  parseSessionId,
  type AgentId,
  type SessionId,
} from "./machine";

export type ClaudeImplementationAttemptSidecar = Readonly<{
  schemaVersion: 1;
  kind: "claude-implementation-attempt-sidecar";
  sessionId: SessionId;
  agentId: AgentId;
  /** The TaskGraph the publisher resolved, as recorded; a reader judges it again. */
  canonicalTaskGraphPath: RecordedTaskGraphPath;
  authority: ImplementationAttemptAuthority;
}>;

export type ImplementationAuthorityObservation =
  | Readonly<{
      kind: "authority-observed";
      sidecar: ClaudeImplementationAttemptSidecar;
    }>
  | Readonly<{
      kind: "authority-unavailable";
      failure: Readonly<{
        kind: "missing-sidecar" | "malformed-sidecar" | "unreadable-sidecar" | "invalid-sidecar-identity";
        message: string;
      }>;
    }>;

const exactKeys = (raw: Record<string, unknown>, expected: readonly string[]): boolean => {
  const keys = Reflect.ownKeys(raw);
  return keys.length === expected.length && keys.every((key) =>
    typeof key === "string" && expected.includes(key));
};

type SidecarIdentity = Readonly<{ sessionId: SessionId; agentId: AgentId }>;

function parsedIdentity(
  rawSessionId: unknown,
  rawAgentId: unknown,
): SidecarIdentity | null {
  const sessionId = typeof rawSessionId === "string" ? parseSessionId(rawSessionId) : null;
  const agentId = typeof rawAgentId === "string" ? parseReportedAgentId(rawAgentId) : null;
  return sessionId !== null && agentId !== null ? Object.freeze({ sessionId, agentId }) : null;
}

export function parseClaudeImplementationAttemptSidecar(
  raw: unknown,
): Readonly<{ ok: true; value: ClaudeImplementationAttemptSidecar }> |
  Readonly<{ ok: false; error: string }> {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, error: "implementation sidecar must be a plain object" };
    }
    const record = raw as Record<string, unknown>;
    if (!exactKeys(record, [
      "schemaVersion", "kind", "sessionId", "agentId", "canonicalTaskGraphPath", "authority",
    ])) {
      return { ok: false, error: "implementation sidecar must contain exactly schemaVersion/kind/sessionId/agentId/canonicalTaskGraphPath/authority" };
    }
    if (record.schemaVersion !== 1 || record.kind !== "claude-implementation-attempt-sidecar") {
      return { ok: false, error: "implementation sidecar tag is invalid" };
    }
    const identity = parsedIdentity(record.sessionId, record.agentId);
    if (identity === null) return { ok: false, error: "implementation sidecar sessionId/agentId is invalid" };
    const graphPath = parseRecordedTaskGraphPath(record.canonicalTaskGraphPath);
    if (graphPath === null) return { ok: false, error: "implementation sidecar TaskGraph path is not canonical absolute syntax" };
    const authority = parseImplementationAttemptAuthority(record.authority);
    if (!authority.ok) return { ok: false, error: authority.error.errors.join("; ") };
    return {
      ok: true,
      value: Object.freeze({
        schemaVersion: 1,
        kind: "claude-implementation-attempt-sidecar",
        ...identity,
        canonicalTaskGraphPath: graphPath,
        authority: authority.value,
      }),
    };
  } catch (error) {
    return { ok: false, error: `implementation sidecar could not be inspected: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function sidecarLeaf(identity: SidecarIdentity): string {
  return `${identity.sessionId}.${Buffer.from(identity.agentId, "utf8").toString("hex")}${IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX}`;
}

export function implementationAttemptSidecarLeaf(
  rawSessionId: string,
  rawAgentId: string,
): string | null {
  const identity = parsedIdentity(rawSessionId, rawAgentId);
  return identity === null ? null : sidecarLeaf(identity);
}

/** A subagent-directory entry read as a sidecar file name. */
export type SidecarLeafParse =
  | Readonly<{ kind: "sidecar"; sessionId: SessionId; agentId: AgentId }>
  | Readonly<{ kind: "not-a-sidecar" }>
  /** Named like a sidecar, but no session and agent the publisher accepts would be keyed to it. */
  | Readonly<{ kind: "invalid-key" }>;

const NOT_A_SIDECAR: SidecarLeafParse = Object.freeze({ kind: "not-a-sidecar" });
const INVALID_KEY: SidecarLeafParse = Object.freeze({ kind: "invalid-key" });

/** Pure: the inverse of `sidecarLeaf`. A key counts only when the publisher would name exactly this leaf for it. */
export function parseImplementationAttemptSidecarLeaf(leaf: string): SidecarLeafParse {
  if (!leaf.endsWith(IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX)) return NOT_A_SIDECAR;
  const key = leaf.slice(0, -IMPLEMENTATION_ATTEMPT_SIDECAR_SUFFIX.length);
  const separator = key.lastIndexOf(".");
  const hex = key.slice(separator + 1);
  if (separator <= 0 || !/^(?:[0-9a-f]{2})+$/.test(hex)) return INVALID_KEY;
  const identity = parsedIdentity(key.slice(0, separator), Buffer.from(hex, "hex").toString("utf8"));
  return identity !== null && sidecarLeaf(identity) === leaf
    ? Object.freeze({ kind: "sidecar", ...identity })
    : INVALID_KEY;
}

/** Resolve a TaskGraph path, following its links once; throws the filesystem's error. */
export function resolveCanonicalTaskGraphPath(path: string): CanonicalTaskGraphPath {
  const canonical = realpathSync.native(path);
  if (!isAbsolute(canonical) || resolve(canonical) !== canonical) {
    throw new Error(`TaskGraph path did not resolve canonically: ${path}`);
  }
  return CanonicalTaskGraphPath(canonical);
}

export type SidecarPublicationOperations = Readonly<{
  writeStaged: (leaf: string, bytes: Buffer) => void;
  publishNoReplace: (stagedLeaf: string, liveLeaf: string) => void;
  readLive: (leaf: string) => Buffer;
  removeStaged: (leaf: string) => void;
}>;

function sidecarPublicationOperations(
  anchored: AnchoredDirectory,
): SidecarPublicationOperations {
  return Object.freeze({
    writeStaged: (leaf, bytes) => writeDirectoryFileExclusiveNoFollow(anchored, leaf, bytes),
    publishNoReplace: (stagedLeaf, liveLeaf) => {
      // link(2) is atomic and never replaces an existing destination. Unlike
      // rename(2), a racing different authority cannot overwrite the live key.
      linkSync(anchoredChildPath(anchored, stagedLeaf), anchoredChildPath(anchored, liveLeaf));
    },
    readLive: (leaf) => readDirectoryFileNoFollow(anchored, leaf),
    removeStaged: (leaf) => unlinkSync(anchoredChildPath(anchored, leaf)),
  });
}

/**
 * A staged-temporary cleanup that failed after the live sidecar was already
 * published. `code` carries the errno where one exists so callers can
 * distinguish a benign ENOENT race from real corruption.
 */
export type SidecarCleanupFailure = Readonly<{ message: string; code: string | undefined }>;

export type SidecarPublicationResult = Readonly<{
  disposition: "published" | "already-owned";
  cleanupFailure: SidecarCleanupFailure | null;
}>;;

export function publishSidecarBytes(
  leaf: string,
  bytes: Buffer,
  operations: SidecarPublicationOperations,
): SidecarPublicationResult {
  const staged = `${leaf}.tmp-${randomUUID()}`;
  let stagedPresent = false;
  let primaryError: unknown = null;
  let disposition: "published" | "already-owned" = "published";
  try {
    operations.writeStaged(staged, bytes);
    stagedPresent = true;
    try {
      operations.publishNoReplace(staged, leaf);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = operations.readLive(leaf);
      if (!existing.equals(bytes)) {
        throw new Error(`implementation sidecar ${leaf} already binds different bytes`);
      }
      disposition = "already-owned";
    }
  } catch (error) {
    primaryError = error;
  }

  let cleanupError: unknown = null;
  if (stagedPresent) {
    try {
      operations.removeStaged(staged);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupError = error;
    }
  }
  if (primaryError !== null && cleanupError !== null) {
    throw new AggregateError(
      [primaryError, cleanupError],
      `implementation sidecar ${leaf} publication and temporary-file cleanup both failed`,
    );
  }
  if (primaryError !== null) throw primaryError;
  return Object.freeze({
    disposition,
    cleanupFailure: cleanupError === null
      ? null
      : Object.freeze({
          message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          code: (cleanupError as NodeJS.ErrnoException).code,
        }),
  });
}

type PublishedImplementationSidecar = Readonly<{
  sidecar: ClaudeImplementationAttemptSidecar;
  disposition: "published" | "already-owned";
  cleanupFailure: SidecarCleanupFailure | null;
}>;

export function publishImplementationAttemptSidecar(args: Readonly<{
  sessionId: string;
  agentId: string;
  taskGraphPath: string;
  authority: unknown;
}>): PublishedImplementationSidecar {
  const identity = parsedIdentity(args.sessionId, args.agentId);
  if (identity === null) throw new Error("cannot publish implementation sidecar for invalid session/agent identity");
  const authority = parseImplementationAttemptAuthority(args.authority);
  if (!authority.ok) throw new Error(authority.error.errors.join("; "));
  const sidecar = Object.freeze({
    schemaVersion: 1 as const,
    kind: "claude-implementation-attempt-sidecar" as const,
    ...identity,
    canonicalTaskGraphPath: resolveCanonicalTaskGraphPath(args.taskGraphPath),
    authority: authority.value,
  });
  const parsed = parseClaudeImplementationAttemptSidecar(sidecar);
  if (!parsed.ok) throw new Error(parsed.error);

  // The subagent directory is the BASE: its configured path may traverse a
  // system symlink (macOS resolves `/tmp` to `/private/tmp`), so it is resolved
  // once here — the same reason `registerSessionRunBinding` resolves its base.
  // Every anchored open BELOW the resolved base is still held to the strict
  // no-symlink rule by the anchored primitives.
  const directory = ensureResolvedBaseDirectory(subagentDir());
  const anchored = openDirectoryNoFollow(directory);
  const leaf = sidecarLeaf(identity);
  let publication: PublishedImplementationSidecar | null = null;
  let primaryError: unknown = null;
  try {
    publication = Object.freeze({
      sidecar: parsed.value,
      ...publishSidecarBytes(
        leaf,
        Buffer.from(`${JSON.stringify(parsed.value)}\n`, "utf8"),
        sidecarPublicationOperations(anchored),
      ),
    });
  } catch (error) {
    primaryError = error;
  }
  const closeOutcome = closeAnchorGuarded(anchored, primaryError, `publication of implementation sidecar ${leaf}`);
  if (closeOutcome !== null) throw closeOutcome;
  if (publication === null) throw new Error(`publication of implementation sidecar ${leaf} produced no result`);
  return publication;
}

type AuthorityUnavailable = Extract<ImplementationAuthorityObservation, { kind: "authority-unavailable" }>;

type AuthorityFailureKind = AuthorityUnavailable["failure"]["kind"];

const unavailable = (kind: AuthorityFailureKind, message: string): AuthorityUnavailable => Object.freeze({
  kind: "authority-unavailable",
  failure: Object.freeze({ kind, message }),
});

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Why one sidecar's stored record cannot be read as the sidecar its file name keys. */
export type SidecarRecordFailure =
  | Readonly<{ kind: "unreadable"; detail: string }>
  | Readonly<{ kind: "malformed-json"; detail: string }>
  /** Valid JSON that is not a sidecar record; `detail` is the parser's sentence. */
  | Readonly<{ kind: "invalid-record"; detail: string }>
  /** A valid record whose session or agent is not the one its file name keys. */
  | Readonly<{ kind: "key-mismatch" }>;

/** One sidecar's stored record, parsed and matched to its file-name key; its TaskGraph is not consulted yet. */
type SidecarRecordRead =
  | Readonly<{ kind: "record"; sidecar: ClaudeImplementationAttemptSidecar }>
  /** No file at the leaf (ENOENT): removed, or never published. */
  | Readonly<{ kind: "missing" }>
  | SidecarRecordFailure;

type SidecarRecordReadFailure = Exclude<SidecarRecordRead, { kind: "record" }>;

const MISSING: SidecarRecordRead = Object.freeze({ kind: "missing" });
const KEY_MISMATCH: SidecarRecordRead = Object.freeze({ kind: "key-mismatch" });

/**
 * Read and parse one anchored sidecar leaf. Total over its inputs: every
 * failure it can observe is returned as a value.
 */
function readAnchoredSidecarRecord(
  anchored: AnchoredDirectory,
  identity: SidecarIdentity,
  leaf: string,
): SidecarRecordRead {
  let bytes: Buffer;
  try {
    bytes = readDirectoryFileNoFollow(anchored, leaf);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? MISSING
      : Object.freeze({ kind: "unreadable", detail: describe(error) });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return Object.freeze({ kind: "malformed-json", detail: describe(error) });
  }
  const parsed = parseClaudeImplementationAttemptSidecar(raw);
  if (!parsed.ok) return Object.freeze({ kind: "invalid-record", detail: parsed.error });
  if (parsed.value.sessionId !== identity.sessionId || parsed.value.agentId !== identity.agentId) return KEY_MISMATCH;
  return Object.freeze({ kind: "record", sidecar: parsed.value });
}

/** The one wording of a record failure, for the per-Agent snapshot and the scan alike. */
function describeSidecarRecordFailure(leaf: string, failure: SidecarRecordReadFailure): string {
  return match(failure)
    .with({ kind: "missing" }, () => `implementation sidecar ${leaf} is absent`)
    .with({ kind: "unreadable" }, ({ detail }) => `cannot read implementation sidecar ${leaf}: ${detail}`)
    .with({ kind: "malformed-json" }, ({ detail }) => `implementation sidecar JSON is malformed: ${detail}`)
    .with({ kind: "invalid-record" }, ({ detail }) => detail)
    .with({ kind: "key-mismatch" }, () => "implementation sidecar identity does not match its filename key")
    .exhaustive();
}

/** The one wording of a recorded TaskGraph path failure, for the per-Agent snapshot and the scan alike. */
function describeRecordedTaskGraphFailure(failure: RecordedTaskGraphFailure): string {
  return match(failure)
    .with({ kind: "non-canonical" }, () => "implementation sidecar TaskGraph path is not canonical")
    .with({ kind: "unavailable", resolution: { kind: "absent" } }, ({ recorded }) =>
      `implementation sidecar TaskGraph path is unavailable: ${recorded} is absent`)
    .with({ kind: "unavailable", resolution: { kind: "unresolvable" } }, ({ resolution }) =>
      `implementation sidecar TaskGraph path is unavailable: ${resolution.reason}`)
    .exhaustive();
}

/** How the per-Agent snapshot classes each failure; total over both unions. */
const RECORD_FAILURE_KIND = Object.freeze({
  missing: "missing-sidecar",
  unreadable: "unreadable-sidecar",
  "malformed-json": "malformed-sidecar",
  "invalid-record": "malformed-sidecar",
  "key-mismatch": "malformed-sidecar",
} as const satisfies Record<SidecarRecordReadFailure["kind"], AuthorityFailureKind>);

const TASK_GRAPH_FAILURE_KIND = Object.freeze({
  unavailable: "unreadable-sidecar",
  "non-canonical": "malformed-sidecar",
} as const satisfies Record<RecordedTaskGraphFailure["kind"], AuthorityFailureKind>);

/** Resolve one recorded TaskGraph path, following its links once, as the publisher canonicalized it. */
function resolveRecordedTaskGraph(path: RecordedTaskGraphPath): RecordedTaskGraphResolution {
  try {
    return Object.freeze({ kind: "resolved", canonicalPath: resolveCanonicalTaskGraphPath(path) });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? Object.freeze({ kind: "absent" })
      : Object.freeze({ kind: "unresolvable", reason: describe(error) });
  }
}

/** A sidecar's recorded TaskGraph path, judged by where it resolves now. */
const judgeSidecarTaskGraph = ({ canonicalTaskGraphPath: recorded }: ClaudeImplementationAttemptSidecar) =>
  judgeRecordedTaskGraph(recorded, resolveRecordedTaskGraph(recorded));

/**
 * Observe one anchored sidecar leaf as its own Agent's authority: the record,
 * then its TaskGraph path held to the canonical form the publisher wrote.
 * Total over its inputs, so the caller only owes the anchor close.
 */
function observeAnchoredSidecarAuthority(
  anchored: AnchoredDirectory,
  identity: SidecarIdentity,
  leaf: string,
): ImplementationAuthorityObservation {
  const read = readAnchoredSidecarRecord(anchored, identity, leaf);
  if (read.kind !== "record") return unavailable(RECORD_FAILURE_KIND[read.kind], describeSidecarRecordFailure(leaf, read));
  const judgement = judgeSidecarTaskGraph(read.sidecar);
  return judgement.kind === "canonical"
    ? Object.freeze({ kind: "authority-observed", sidecar: read.sidecar })
    : unavailable(TASK_GRAPH_FAILURE_KIND[judgement.kind], describeRecordedTaskGraphFailure(judgement));
}

export function snapshotImplementationAttemptSidecar(
  rawSessionId: string,
  rawAgentId: string,
): ImplementationAuthorityObservation {
  const identity = parsedIdentity(rawSessionId, rawAgentId);
  if (identity === null) {
    return unavailable("invalid-sidecar-identity", "SubagentStop session/agent identity cannot name an implementation sidecar");
  }
  const leaf = sidecarLeaf(identity);
  let anchored;
  try {
    // Absent base is the one absent answer and propagates ENOENT from the
    // resolve; the directory is inspected, never created, on this path.
    anchored = openDirectoryNoFollow(resolveBaseDirectory(subagentDir()));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? unavailable("missing-sidecar", "implementation sidecar directory is absent")
      : unavailable("unreadable-sidecar", `cannot open implementation sidecar directory without following links: ${describe(error)}`);
  }
  let observation: ImplementationAuthorityObservation | null = null;
  let primaryError: unknown = null;
  try {
    observation = observeAnchoredSidecarAuthority(anchored, identity, leaf);
  } catch (error) {
    primaryError = error;
  }
  const closeOutcome = closeAnchorGuarded(anchored, primaryError, `snapshot of implementation sidecar ${leaf}`);
  if (closeOutcome !== null) throw closeOutcome;
  // Unreachable while the observation body stays total over its inputs.
  if (observation === null) throw new Error(`snapshot of implementation sidecar ${leaf} produced no observation`);
  return observation;
}

/** Why a directory entry that may be a sidecar of the TaskGraph in scope cannot be read as one. */
export type UnplaceableSidecarCause =
  /** Named like a sidecar, but its file name keys no session and agent the publisher accepts. */
  | Readonly<{ kind: "invalid-key" }>
  | SidecarRecordFailure
  /** Its recorded TaskGraph path may name this graph, but is not canonical or cannot be resolved. */
  | Readonly<{ kind: "task-graph-path"; failure: RecordedTaskGraphFailure }>;

/** One sidecar that may name the TaskGraph in scope and cannot be read as such. */
export type UnplaceableSidecar = Readonly<{ leaf: string; cause: UnplaceableSidecarCause }>;

/** The one wording of an unplaceable sidecar, in the snapshot's words wherever the two share a cause. */
export function describeUnplaceableSidecar({ leaf, cause }: UnplaceableSidecar): string {
  return match(cause)
    .with({ kind: "invalid-key" }, () => `implementation sidecar ${leaf} has no valid session/agent key`)
    .with({ kind: "task-graph-path" }, ({ failure }) => describeRecordedTaskGraphFailure(failure))
    .with({ kind: P.union("unreadable", "malformed-json", "invalid-record", "key-mismatch") }, (failure) =>
      describeSidecarRecordFailure(leaf, failure))
    .exhaustive();
}

/** The implementation sidecars of one TaskGraph, as a reader scoped to it finds them. */
export type TaskGraphImplementationSidecars = Readonly<{
  /** Every readable sidecar naming the TaskGraph, its recorded path verified canonical. */
  sidecars: readonly ClaudeImplementationAttemptSidecar[];
  /** Each sidecar that may name the TaskGraph and could not be read as one, with why. */
  unplaceable: readonly UnplaceableSidecar[];
}>;

const NO_SIDECARS: TaskGraphImplementationSidecars = Object.freeze({ sidecars: Object.freeze([]), unplaceable: Object.freeze([]) });

/** What one directory entry is to a reader scoped to one TaskGraph. */
type SidecarPlacement =
  | Readonly<{ kind: "skip" }>
  | Readonly<{ kind: "sidecar"; sidecar: ClaudeImplementationAttemptSidecar }>
  | Readonly<{ kind: "unplaceable"; entry: UnplaceableSidecar }>;

const SKIP: SidecarPlacement = Object.freeze({ kind: "skip" });
const INVALID_KEY_CAUSE: UnplaceableSidecarCause = Object.freeze({ kind: "invalid-key" });

const unplaceableAt = (leaf: string, cause: UnplaceableSidecarCause): SidecarPlacement =>
  Object.freeze({ kind: "unplaceable", entry: Object.freeze({ leaf, cause }) });

/** One anchored directory entry, placed against the TaskGraph in scope. Total over its inputs. */
function placeAnchoredSidecar(anchored: AnchoredDirectory, leaf: string, scope: CanonicalTaskGraphPath): SidecarPlacement {
  const key = parseImplementationAttemptSidecarLeaf(leaf);
  if (key.kind === "not-a-sidecar") return SKIP;
  if (key.kind === "invalid-key") return unplaceableAt(leaf, INVALID_KEY_CAUSE);
  const read = readAnchoredSidecarRecord(anchored, key, leaf);
  // A sidecar removed between the listing and the read belongs to an ended attempt.
  if (read.kind === "missing") return SKIP;
  if (read.kind !== "record") return unplaceableAt(leaf, read);
  // The record names its TaskGraph; only then is that graph consulted, so a
  // sidecar of a deleted foreign graph is set aside rather than unreadable.
  const { sidecar } = read;
  return match(sidecarTaskGraphScope(judgeSidecarTaskGraph(sidecar), scope))
    .with({ kind: "this-task-graph" }, (): SidecarPlacement => Object.freeze({ kind: "sidecar", sidecar }))
    .with({ kind: "other-task-graph" }, () => SKIP)
    .with({ kind: "unplaceable" }, ({ failure }) => unplaceableAt(leaf, Object.freeze({ kind: "task-graph-path", failure })))
    .exhaustive();
}

/** The anchored subagent directory's entry names. Production lists them no-follow; a test may add a vanished one. */
export type SubagentDirectoryListing = (anchored: AnchoredDirectory) => readonly string[];

const listSubagentDirectory: SubagentDirectoryListing = (anchored) => listDirectoryNamesNoFollow(anchored);

/**
 * Every implementation sidecar naming the TaskGraph at `scope` (already
 * resolved by the caller), read no-follow from the one machine-global subagent
 * directory. Each entry is placed by the TaskGraph its own record names before
 * anything of that graph is required: a sidecar provably naming another
 * TaskGraph is set aside even when that graph no longer exists, and only one
 * that may name this graph and whose key, record or recorded path cannot be
 * read is reported unplaceable. Read-only; an absent directory holds no
 * sidecars.
 */
export function observeTaskGraphImplementationSidecars(
  scope: CanonicalTaskGraphPath,
  listEntries: SubagentDirectoryListing = listSubagentDirectory,
): TaskGraphImplementationSidecars {
  let anchored;
  try {
    anchored = openDirectoryNoFollow(resolveBaseDirectory(subagentDir()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_SIDECARS;
    throw error;
  }
  let placements: readonly SidecarPlacement[] = [];
  let primaryError: unknown = null;
  try {
    placements = listEntries(anchored).map((leaf) => placeAnchoredSidecar(anchored, leaf, scope));
  } catch (error) {
    primaryError = error;
  }
  const closeOutcome = closeAnchorGuarded(anchored, primaryError, "listing of implementation sidecars");
  if (closeOutcome !== null) throw closeOutcome;
  return Object.freeze({
    sidecars: Object.freeze(placements.flatMap((placed) => placed.kind === "sidecar" ? [placed.sidecar] : [])),
    unplaceable: Object.freeze(placements.flatMap((placed) => placed.kind === "unplaceable" ? [placed.entry] : [])),
  });
}

export function removeImplementationAttemptSidecar(
  rawSessionId: string,
  rawAgentId: string,
): void {
  const identity = parsedIdentity(rawSessionId, rawAgentId);
  if (identity === null) throw new Error("cannot remove implementation sidecar for invalid session/agent identity");
  const leaf = sidecarLeaf(identity);
  let anchored;
  try {
    // ENOENT propagates: an absent base means there is nothing to remove.
    anchored = openDirectoryNoFollow(resolveBaseDirectory(subagentDir()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let primaryError: unknown = null;
  try {
    removeDirectoryFileNoFollow(anchored, leaf);
  } catch (error) {
    primaryError = error;
  }
  const closeOutcome = closeAnchorGuarded(anchored, primaryError, `removal of implementation sidecar ${leaf}`);
  if (closeOutcome !== null) throw closeOutcome;
}
