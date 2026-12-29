/**
 * The I6 repair of a retrying Task's implementation files (AD-7, ADR-0127,
 * ADR-0158): what it does with each file, the one Bash call that does it, and
 * how the brief says so (`restorePlan`, then `restoreInstructions`).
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
 *   no readable proof-baseline entry, one the commit's snapshot has no entry
 *   for, or one whose commit bytes the shell could not read.
 *
 * A kept or shared file is never restored, deleted or rewritten wholesale; the
 * retry shows red for it with a new test that fails against its current bytes,
 * which are its attempt-baseline bytes until the attempt writes it.
 *
 * Pure: the shell reads the commit's declared-artifact snapshot of the Task's
 * files (`RestoreSourceRead`) only for a brief that renders the repair
 * (`I6Repair`); the roster is the protected Task roster the brief renders from.
 *
 * An attempt that inherits no I6 failure but finds an unsettled predecessor's
 * work in those files (`changedSinceProofBaseline`, ADR-0210) is given the
 * same repair as one of two ways to show red, when it returns any of them.
 */

import { match } from "ts-pattern";
import { snapshotEquals, type ArtifactBaseline, type ArtifactSnapshot } from "./artifact-baseline";
import type { BaselineRead } from "./attempt-bytes";
import { authoredTasks } from "./distill-task";
import { nonEmpty, type NonEmpty } from "./orchestration-contract/identity";
import type { RedThenGreenFailureKind } from "./red-then-green-types";
import { entryFor } from "./run-scope";
import { quoteShellArgument } from "./shell-quoting";

/** A shared implementation file and the other Tasks that list it, in roster order. */
export type SharedImplementationFile = Readonly<{ path: string; coOwners: readonly string[] }>;

/**
 * The commit the repair restores from, as the shell read it: its revision
 * (the Task's `start_sha`, or, when none was recorded, the commit `HEAD`
 * named then) and the declared-artifact snapshot of the Task's files there,
 * under the scheme `artifact_baseline` is hashed with; or why it could not be
 * read.
 */
export type RestoreSourceRead =
  | Readonly<{ kind: "read"; revision: string; files: ArtifactBaseline<"declared-artifact"> }>
  | Readonly<{ kind: "unread"; reason: string }>;

/**
 * Which I6 repair a brief renders, and all it renders it from. Only
 * `restoreSourceFor` (`implementation-brief.ts`) chooses one.
 */
export type I6Repair =
  /** The brief renders none, so no commit was read. */
  | Readonly<{ kind: "none" }>
  /** The previous attempt failed I6 with these kinds, in receipt order (ADR-0158). */
  | Readonly<{ kind: "after-i6-failure"; failures: NonEmpty<RedThenGreenFailureKind>; source: RestoreSourceRead }>
  /**
   * The attempt inherits no I6 failure, and no earlier attempt of its Task
   * implemented it, but one left work (ADR-0210): `files` are the Task's own
   * implementation files that no longer hold their proof-baseline bytes.
   */
  | Readonly<{ kind: "predecessor-work"; files: NonEmpty<string>; source: RestoreSourceRead }>;

/** The repair of a brief that renders none. */
export const NO_I6_REPAIR: I6Repair = Object.freeze({ kind: "none" });

/** Why the repair leaves one of the Task's own files alone. */
export type KeptReason =
  /** The proof baseline records the file present, and the commit does not hold it. */
  | Readonly<{ kind: "absent-at-source" }>
  /** The proof baseline records the file present, and the commit holds other bytes. */
  | Readonly<{ kind: "differs-at-source" }>
  /** The proof baseline records the file present, and the snapshot read at `revision` has no entry for it. */
  | Readonly<{ kind: "source-unrecorded"; revision: string }>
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

declare const restorePlanBrand: unique symbol;

/**
 * The repair's plan, each list in file-list order and each implementation
 * file in exactly one of them: the files restored from the commit (none
 * when no commit holds a file's proof-baseline bytes, and only from a read
 * source), the files deleted because the proof baseline records them
 * absent, the files kept, and the shared ones. Only `restorePlan` builds
 * one, so no other code can put a file in two lists or restore from a
 * commit it did not read.
 */
export type RestorePlan = Readonly<{
  fromCommit: RestoreFromCommit | null;
  deleted: readonly string[];
  kept: readonly KeptImplementationFile[];
  shared: readonly SharedImplementationFile[];
}> & Readonly<{ [restorePlanBrand]: true }>;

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
  source: RestoreSourceRead;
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
export function ownFileRepair(proof: BaselineRead, source: RestoreSourceRead, path: string): OwnFileRepair {
  const recorded = proofEntryOf(proof, path);
  if (recorded.kind === "untrusted") return KEEP(recorded.reason);
  if (recorded.snapshot.kind === "missing") return DELETE;
  if (source.kind === "unread") return KEEP({ kind: "source-unread", reason: source.reason });
  const atSource = entryFor(source.files, path);
  if (atSource === undefined) return KEEP({ kind: "source-unrecorded", revision: source.revision });
  if (atSource.snapshot.kind === "missing") return KEEP({ kind: "absent-at-source" });
  return snapshotEquals(recorded.snapshot, atSource.snapshot) ? RESTORE : KEEP({ kind: "differs-at-source" });
}

/** `source` as this Task's restore source: one read at another commit than its recorded start is unread. */
function sourceFor(startSha: string | undefined, source: RestoreSourceRead): RestoreSourceRead {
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

/**
 * The Task's own implementation files that `found`, the bytes its next attempt
 * starts from, holds at other bytes than its proof baseline, in file-list
 * order; null when there is none. A shared file is left out: its bytes may be
 * a co-owner's. So is a file with no readable proof-baseline entry, since
 * nothing then says it changed.
 */
export function changedSinceProofBaseline(
  { taskId, implementationFiles, roster, proofBaseline }: Pick<RestorePlanInput, "taskId" | "implementationFiles" | "roster" | "proofBaseline">,
  found: ArtifactBaseline<"declared-artifact">,
): NonEmpty<string> | null {
  return nonEmpty(ownershipSplit(taskId, implementationFiles, roster).own.filter((path) => {
    const recorded = proofEntryOf(proofBaseline, path);
    const now = entryFor(found, path);
    return recorded.kind === "recorded" && now !== undefined && !snapshotEquals(recorded.snapshot, now.snapshot);
  }));
}

/** The I6 repair's plan for one retrying Task (see the module comment); the only producer of a `RestorePlan`. */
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
  // The brand's minting step: every list above came from one pass over the partition of the Task's files.
  return Object.freeze({
    fromCommit,
    deleted: Object.freeze(deleted),
    kept: Object.freeze(kept),
    shared: Object.freeze(shared),
  }) as RestorePlan;
}

/**
 * What the repair's one Bash call does: restore files from a commit (and
 * perhaps delete others), or only delete. A call that does neither is not
 * representable, so no brief can print an empty one.
 */
export type RestoreSteps =
  | Readonly<{ fromCommit: RestoreFromCommit; deleted: readonly string[] }>
  | Readonly<{ fromCommit: null; deleted: NonEmpty<string> }>;

/** The plan's Bash steps, or null when it restores and deletes nothing. */
function restoreStepsOf(plan: RestorePlan): RestoreSteps | null {
  if (plan.fromCommit !== null) return { fromCommit: plan.fromCommit, deleted: plan.deleted };
  const deleted = nonEmpty(plan.deleted);
  return deleted === null ? null : { fromCommit: null, deleted };
}

/**
 * The one Bash call that carries out `steps` (repository-relative paths):
 * restore each `fromCommit` file from its revision, then delete each
 * `deleted` file. Both lists are decided before the call is printed
 * (`restorePlan`), from the Task's proof baseline and the commit's bytes, so
 * the call itself decides nothing: it never deletes a file the proof baseline
 * records present, and never restores one the commit holds other bytes for.
 *
 * It runs in a subshell from `repositoryRoot` (the paths are root-relative
 * whatever the agent's cwd). When it restores, it first verifies that the
 * revision names a commit (`^0`), so a wrong revision, or a root that is no
 * repository, stops the call before it touches any file; a failed restore
 * stops it too, before any delete. Each file is its own `git restore`, as
 * the `$f` loop the guards read as naming no literal write target. The root,
 * the revision and the paths are shell-quoted literals: a command
 * substitution such as `$(git rev-parse --show-toplevel)` is opaque to the
 * state-file guard, which must assume it could name guarded state and
 * refuses the call (#118).
 */
export function baselineRestoreCommand(steps: RestoreSteps, repositoryRoot: string): string {
  const quoted = (paths: readonly string[]): string => paths.map(quoteShellArgument).join(" ");
  const restore = steps.fromCommit === null ? [] : [
    `git rev-parse --verify --quiet ${quoteShellArgument(`${steps.fromCommit.revision}^0`)}`,
    `for f in ${quoted(steps.fromCommit.files)}; do git restore --source ${quoteShellArgument(steps.fromCommit.revision)} -- "$f" || exit 1; done`,
  ];
  const remove = steps.deleted.length === 0 ? [] : [`for f in ${quoted(steps.deleted)}; do rm -f -- "$f"; done`];
  return `(${[`cd ${quoteShellArgument(repositoryRoot)}`, ...restore, ...remove].join(" && ")})`;
}

/**
 * What the restore call of one Task's brief may name (ADR-0221): the Task's
 * start commit, null when none was recorded, and the files only this Task
 * lists, a superset of the ones its plan restores and deletes.
 */
export type RestorableFiles = Readonly<{ startSha: string | null; files: readonly string[] }>;

/** What the restore call of `task`'s brief may name, among the Tasks of its TaskGraph. */
export const restorableFilesOf = (
  task: Readonly<{ id: string; start_sha?: string; file_list?: readonly string[] }>,
  tasks: readonly (RosterTask & Readonly<{ agent: string }>)[],
): RestorableFiles =>
  Object.freeze({ startSha: task.start_sha ?? null, files: ownershipSplit(task.id, task.file_list ?? [], authoredTasks(tasks)).own });

/** One argument as `quoteShellArgument` writes it. */
const QUOTED = String.raw`'(?:[^']|'\\'')*'`;
const QUOTED_LIST = `${QUOTED}(?: ${QUOTED})*`;
/** Reads the root, the files, the revision and the deleted files out of a call that restores. What the call is, `baselineRestoreCommand` alone says. */
const RESTORE_CALL = new RegExp(
  `^\\(cd (${QUOTED}) && git rev-parse --verify --quiet ${QUOTED} && for f in (${QUOTED_LIST}); do git restore --source (${QUOTED}) -- "\\$f" \\|\\| exit 1; done` +
    `(?: && for f in (${QUOTED_LIST}); do rm -f -- "\\$f"; done)?\\)$`,
);

/** The arguments `quoteShellArgument` wrote. */
const quotedArguments = (list: string | undefined): readonly string[] =>
  [...(list ?? "").matchAll(new RegExp(QUOTED, "g"))].map(([word]) => word.slice(1, -1).replaceAll("'\\''", "'"));

/** Is `revision` the commit the Task's brief restores from: its start commit, or the full id that stands in when none was recorded? */
const isRestoreSource = (revision: string, { startSha }: RestorableFiles): boolean =>
  startSha === null ? /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision) : revision === startSha;

/**
 * The repository root of the restore call `command` is, or null for any other
 * text. Any call of the shape `baselineRestoreCommand` renders is one, when it
 * restores from the Task's start commit and restores and deletes only files in
 * `restorable`: which of them the brief's own plan lists is not checked. What
 * is read is compared with what the renderer makes of it, so the renderer
 * stays the only definition of the call.
 */
export function issuedRestoreRoot(command: string, restorable: RestorableFiles): string | null {
  const text = command.trim();
  const read = RESTORE_CALL.exec(text);
  // A text of another shape gives no files, and an empty revision, which is no source.
  const [root = ""] = quotedArguments(read?.[1]);
  const files = nonEmpty(quotedArguments(read?.[2]));
  const [revision = ""] = quotedArguments(read?.[3]);
  const deleted = quotedArguments(read?.[4]);
  if (files === null || !isRestoreSource(revision, restorable)) return null;
  if (![...files, ...deleted].every((file) => restorable.files.includes(file))) return null;
  return baselineRestoreCommand({ fromCommit: { revision, files }, deleted }, root) === text ? root : null;
}

const codeList = (paths: readonly string[]): string => paths.map((path) => `\`${path}\``).join(", ");

/** `it` for one path, `them` for several. */
const pronoun = (paths: readonly string[]): string => (paths.length === 1 ? "it" : "them");

/** What the call deletes, in words, or null when it deletes nothing. */
function deleteClause(deleted: readonly string[]): string | null {
  return deleted.length === 0
    ? null
    : `deletes ${codeList(deleted)}, which your proof baseline records as absent (your Task creates ${pronoun(deleted)})`;
}

/** What the call does, in words: which files it restores from which commit, and which it deletes. */
function restoreStepsText(steps: RestoreSteps, startSha: string | undefined): string {
  if (steps.fromCommit === null) return `It runs from the repository root and ${deleteClause(steps.deleted)}. `;
  const { revision, files } = steps.fromCommit;
  const deletes = deleteClause(steps.deleted);
  const standIn = startSha === undefined
    ? `No start commit was recorded for this Task, so \`${revision}\`, the commit \`HEAD\` named when this brief was rendered, stands in. `
    : "";
  return `It runs from the repository root, first checks that \`${revision}\` is a commit (if it is not, the call fails and changes nothing), ` +
    `then restores ${codeList(files)} from \`${revision}\`, which holds exactly the bytes your proof baseline records for ${pronoun(files)}` +
    `${deletes === null ? "" : `, and ${deletes}`}. ${standIn}`;
}

/** Step 1 of the repair: return the files only this Task lists to their proof baseline, or say why there is nothing to do. */
function restoreStep(plan: RestorePlan, startSha: string | undefined, repositoryRoot: string): string {
  if (plan.fromCommit === null && [plan.deleted, plan.kept, plan.shared].every((files) => files.length === 0)) {
    return "1. Your file list declares no implementation file to restore; skip to step 2.";
  }
  const steps = restoreStepsOf(plan);
  if (steps === null) {
    return plan.kept.length === 0
      ? "1. Every implementation file you declare is also another Task's, so there is nothing to restore; skip to step 2."
      : "1. None of your implementation files can be returned to your proof baseline by a restore or a delete, so there is nothing to run; skip to step 2.";
  }
  return `1. Return your implementation files to your proof baseline with one Bash call: \`${baselineRestoreCommand(steps, repositoryRoot)}\`. ` +
    restoreStepsText(steps, startSha) +
    "Read each of these files before you run it: the call discards what they hold now, and Loom keeps no copy. " +
    "Neither the restore nor the delete mints a FileWrite, so neither is your first implementation write. Touch only these files: they are yours, and no sibling's work lives in them. " +
    "This exact command is the one exception to the Constraints' never-`git restore` rule: it restores only your own files. Run it as given; do not rewrite it.";
}

/** The shared implementation files the restore leaves alone, and how the retry shows red for them; empty when none is shared. */
function sharedFilesParagraph(shared: RestorePlan["shared"]): readonly string[] {
  if (shared.length === 0) return [];
  const listed = shared.map(({ path, coOwners }) => `\`${path}\` (also ${coOwners.join(", ")})`).join(", ");
  return [
    `   Shared implementation files: ${listed}. Other Tasks' work lives in them too, so the restore leaves them alone: ` +
      "never restore, delete or rewrite one wholesale. Before your first write to a shared file, add a test that fails against its " +
      "current bytes and that your change to it makes pass.",
  ];
}

/** Why one kept file is not returned to its proof baseline, as the brief says it. */
const keptReasonText = (reason: KeptReason, revision: string | null): string => {
  const commit = revision === null ? "the start commit" : `\`${revision}\``;
  return match(reason)
    .with({ kind: "absent-at-source" }, () => `your proof baseline records it, but ${commit} does not hold it`)
    .with({ kind: "differs-at-source" }, () => `${commit} holds other bytes than your proof baseline records`)
    .with({ kind: "source-unrecorded" }, ({ revision: read }) => `the snapshot read from \`${read}\` has no entry for it`)
    .with({ kind: "source-unread" }, ({ reason: why }) => `the start commit could not be read (${why})`)
    .with({ kind: "proof-unrecorded" }, () => "no proof baseline records it")
    .with({ kind: "proof-malformed" }, ({ reason: why }) => why)
    .exhaustive();
};

/** Each of `kept`, files of `plan`, with why it is not returned to its proof baseline. */
function keptFilesText(kept: readonly KeptImplementationFile[], { fromCommit }: RestorePlan, startSha: string | undefined): string {
  const revision = fromCommit?.revision ?? startSha ?? null;
  return kept.map(({ path, reason }) => `\`${path}\` (${keptReasonText(reason, revision)})`).join(", ");
}

/**
 * Why the plan returns none of `files`, the Task's own, to its proof baseline:
 * each with its reason. Null when it returns any of them.
 */
export function whyNoneReturns(plan: RestorePlan, files: NonEmpty<string>, startSha: string | undefined): string | null {
  const kept = plan.kept.filter(({ path }) => files.includes(path));
  return kept.length < files.length ? null : keptFilesText(kept, plan, startSha);
}

/**
 * The Task's own implementation files the restore leaves alone, and how the
 * retry shows red for them; empty when none is kept. Their bytes may be an
 * earlier Wave's uncommitted work, which neither a restore from the commit
 * nor a delete would preserve.
 */
function keptFilesParagraph(plan: RestorePlan, startSha: string | undefined): readonly string[] {
  if (plan.kept.length === 0) return [];
  return [
    `   Implementation files the restore leaves alone: ${keptFilesText(plan.kept, plan, startSha)}. The restore cannot return them to bytes your proof baseline records, ` +
      "and they may hold work that predates your Task, so never restore, delete or rewrite one wholesale. Before your first write to one, " +
      "add a test that fails against its current bytes and that your change to it makes pass.",
  ];
}

/**
 * The repair's lines in the brief: step 1 (the one Bash call, or why there
 * is nothing to run), then the shared files and the kept files it leaves
 * alone, each with how the retry shows red for them.
 */
export function restoreInstructions(plan: RestorePlan, startSha: string | undefined, repositoryRoot: string): readonly string[] {
  return [
    restoreStep(plan, startSha, repositoryRoot),
    ...sharedFilesParagraph(plan.shared),
    ...keptFilesParagraph(plan, startSha),
  ];
}
