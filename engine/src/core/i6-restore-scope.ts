/**
 * What the I6 repair does with each of a retrying Task's implementation files
 * (AD-7, ADR-0127, ADR-0157).
 *
 * The repair returns the Task's own implementation files to its proof
 * baseline (`artifact_baseline`), the bytes its I6 red may show beside the
 * attempt baseline, so the retry can show red afresh. Two facts decide each
 * file, and both are recorded, never guessed:
 *
 * - **Ownership.** A file another authored Task of the roster also lists holds
 *   that Task's work as well: a later Wave's Task often extends a file an
 *   earlier Wave wrote (a shared `package.json`, a report, a harness module),
 *   and that work is usually uncommitted. It is `shared`, and left alone.
 * - **Reachability.** For a file only this Task lists, its proof-baseline
 *   entry against the commit the repair restores from (the Task's
 *   `start_sha`). A file the proof baseline records absent is one the Task
 *   created, so deleting it returns it to the baseline. A file the proof
 *   baseline records present is restored from the commit only when the commit
 *   holds exactly those bytes. Otherwise the commit is not its baseline: the
 *   Task's start commit predates uncommitted work of an earlier Wave (the file
 *   was written after it, or changed since), so restoring would rewrite that
 *   work and deleting would destroy it. Such a file is `kept`, as is one with
 *   no readable proof-baseline entry or whose commit bytes the shell could
 *   not read.
 *
 * A kept or shared file is never restored, deleted or rewritten wholesale; the
 * retry shows red for it with a new test that fails against its current bytes,
 * which are its attempt-baseline bytes until the attempt writes it.
 *
 * Pure: the shell reads the commit's declared-artifact snapshot of the Task's
 * files (`RestoreSource`) before the brief renders; the roster is the
 * protected Task roster the brief renders from.
 */

import { snapshotEquals, type ArtifactBaseline, type ArtifactSnapshot } from "./artifact-baseline";
import type { BaselineRead } from "./attempt-bytes";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import { entryFor } from "./run-scope";

/** A shared implementation file and the other Tasks that list it, in roster order. */
export type SharedImplementationFile = Readonly<{ path: string; coOwners: readonly string[] }>;

/**
 * The commit the repair restores from, as the shell read it before the brief
 * rendered: its revision (the Task's `start_sha`, or, when none was recorded,
 * the commit `HEAD` named then) and the declared-artifact snapshot of the
 * Task's files there, under the scheme `artifact_baseline` is hashed with; or
 * why it could not be read.
 */
export type RestoreSource =
  | Readonly<{ kind: "read"; revision: string; files: ArtifactBaseline<"declared-artifact"> }>
  | Readonly<{ kind: "unread"; reason: string }>;

/** Why the repair leaves one of the Task's own files alone. */
export type KeptReason =
  /** The proof baseline records the file present, and the commit does not hold it. */
  | Readonly<{ kind: "absent-at-source" }>
  /** The proof baseline records the file present, and the commit holds other bytes. */
  | Readonly<{ kind: "differs-at-source" }>
  /** The proof baseline records the file present, and the commit could not be read. */
  | Readonly<{ kind: "source-unread"; reason: string }>
  /** No proof-baseline entry records the file. */
  | Readonly<{ kind: "proof-unrecorded" }>
  /** The proof baseline is recorded but cannot be read. */
  | Readonly<{ kind: "proof-malformed"; reason: string }>;

/** A file only this Task lists that no repair step can return to its proof baseline. */
export type KeptImplementationFile = Readonly<{ path: string; reason: KeptReason }>;

/** The decision for one file only this Task lists. */
export type OwnFileRepair =
  | Readonly<{ kind: "restore" }>
  | Readonly<{ kind: "delete" }>
  | Readonly<{ kind: "keep"; reason: KeptReason }>;

/** The files the repair returns from the commit: the commit's revision and, in file-list order, the files. */
export type RestoreFromCommit = Readonly<{ revision: string; files: NonEmpty<string> }>;

/**
 * The repair's plan, each list in file-list order and each implementation
 * file in exactly one of them: the files restored from the commit (none
 * when no commit holds a file's proof-baseline bytes), the files deleted
 * because the proof baseline records them absent, the files kept, and the
 * shared ones.
 */
export type RestorePlan = Readonly<{
  fromCommit: RestoreFromCommit | null;
  deleted: readonly string[];
  kept: readonly KeptImplementationFile[];
  shared: readonly SharedImplementationFile[];
}>;

type RosterTask = Readonly<{ id: string; file_list?: readonly string[] }>;

/** What `restorePlan` decides from. */
export type RestorePlanInput = Readonly<{
  taskId: string;
  /** The Task's `start_sha`; undefined when none was recorded and the source is a stand-in. */
  startSha: string | undefined;
  implementationFiles: readonly string[];
  /** The authored Tasks of the roster: the ones whose work a restore could discard. */
  roster: readonly RosterTask[];
  proofBaseline: BaselineRead;
  source: RestoreSource;
}>;

const KEEP = (reason: KeptReason): OwnFileRepair => Object.freeze({ kind: "keep", reason });
const RESTORE: OwnFileRepair = Object.freeze({ kind: "restore" });
const DELETE: OwnFileRepair = Object.freeze({ kind: "delete" });

/** The file's proof-baseline snapshot, or why there is none to trust. */
type ProofEntry = Readonly<{ kind: "recorded"; snapshot: ArtifactSnapshot }> | Readonly<{ kind: "untrusted"; reason: KeptReason }>;

function proofEntryOf(proof: BaselineRead, path: string): ProofEntry {
  if (proof.kind === "malformed") return { kind: "untrusted", reason: { kind: "proof-malformed", reason: proof.reason } };
  const entry = proof.kind === "recorded" ? entryFor(proof.baseline, path) : undefined;
  return entry === undefined ? { kind: "untrusted", reason: { kind: "proof-unrecorded" } } : { kind: "recorded", snapshot: entry.snapshot };
}

/**
 * The repair of one file only this Task lists: delete it when the proof
 * baseline records it absent; restore it when the commit holds exactly its
 * proof-baseline bytes; otherwise keep it, saying why.
 */
export function ownFileRepair(proof: BaselineRead, source: RestoreSource, path: string): OwnFileRepair {
  const recorded = proofEntryOf(proof, path);
  if (recorded.kind === "untrusted") return KEEP(recorded.reason);
  if (recorded.snapshot.kind === "missing") return DELETE;
  if (source.kind === "unread") return KEEP({ kind: "source-unread", reason: source.reason });
  const atSource = entryFor(source.files, path);
  if (atSource === undefined) return KEEP({ kind: "source-unread", reason: `the commit's snapshot holds no entry for ${path}` });
  if (atSource.snapshot.kind === "missing") return KEEP({ kind: "absent-at-source" });
  return snapshotEquals(recorded.snapshot, atSource.snapshot) ? RESTORE : KEEP({ kind: "differs-at-source" });
}

/** `source`, unless it read another commit than the Task's recorded start: then it is no source for this Task. */
function sourceFor(startSha: string | undefined, source: RestoreSource): RestoreSource {
  if (source.kind === "unread" || startSha === undefined || source.revision === startSha) return source;
  return { kind: "unread", reason: `the shell read ${source.revision}, not the Task's start commit ${startSha}` };
}

/** Split `implementationFiles` of Task `taskId` by whether any other Task of `roster` lists the same path. */
function ownershipSplit(
  taskId: string,
  implementationFiles: readonly string[],
  roster: readonly RosterTask[],
): Readonly<{ own: readonly string[]; shared: readonly SharedImplementationFile[] }> {
  const others = roster.filter(({ id }) => id !== taskId);
  const coOwnersOf = (path: string): readonly string[] =>
    [...new Set(others.filter(({ file_list }) => (file_list ?? []).includes(path)).map(({ id }) => id))];
  const own: string[] = [];
  const shared: SharedImplementationFile[] = [];
  for (const path of implementationFiles) {
    const coOwners = coOwnersOf(path);
    if (coOwners.length === 0) own.push(path);
    else shared.push(Object.freeze({ path, coOwners: Object.freeze(coOwners) }));
  }
  return { own, shared };
}

/** The I6 repair's plan for one retrying Task (see the module comment). */
export function restorePlan(input: RestorePlanInput): RestorePlan {
  const { own, shared } = ownershipSplit(input.taskId, input.implementationFiles, input.roster);
  const source = sourceFor(input.startSha, input.source);
  const restored: string[] = [];
  const deleted: string[] = [];
  const kept: KeptImplementationFile[] = [];
  for (const path of own) {
    const repair = ownFileRepair(input.proofBaseline, source, path);
    if (repair.kind === "restore") restored.push(path);
    else if (repair.kind === "delete") deleted.push(path);
    else kept.push(Object.freeze({ path, reason: repair.reason }));
  }
  const files = nonEmpty(restored);
  // A file is restored only from a read source, so `files` implies one.
  const fromCommit = files === null || source.kind !== "read" ? null : Object.freeze({ revision: source.revision, files });
  return Object.freeze({
    fromCommit,
    deleted: Object.freeze(deleted),
    kept: Object.freeze(kept),
    shared: Object.freeze(shared),
  });
}
