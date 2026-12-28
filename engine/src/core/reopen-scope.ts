/**
 * The Reopen Scope (ADR-0093): what a Task Reopening says the Finding needs.
 *
 * A full re-implementation (the default) keeps the Task's Proof as its policy
 * derives it, I6 included. A tests-only reopening is for a Finding that new
 * test rows close (a surviving mutant, an uncovered case): the reopened
 * attempt adds or strengthens tests in the Task's declared test files and
 * leaves every declared implementation file alone. Its Proof owes no I6
 * order, so no cosmetic production edit is needed, and any production write
 * fails it by name (`deriveProofObligations` is the one place that decides).
 *
 * A comments-only reopening (ADR-0149) owes implementation changes that touch
 * only comments since the Review Basis. A refactor reopening (ADR-0151) owes a
 * behaviour-preserving change: an implementation file changed, a green run of
 * the Task's tests before the first implementation write, and passing tests
 * after it, with no I6 order.
 *
 * The scope is protected Task state, `reopen_scope`, present only while a
 * scoped reopening is in force; absent reads as a full re-implementation, so
 * a graph that never asks for one is byte-identical to before. Beside a
 * tests-only or refactor scope, `reopen_baseline` holds the declared-artifact
 * snapshot the first attempt after the reopening registered with, so "changed
 * since the reopening" means the same bytes on every retry; it is absent until
 * that attempt registers. A comments-only scope carries its Review Basis
 * fingerprints instead.
 *
 * Pure. It declares the Task fields it reads instead of importing `Task`: the
 * State File root (`types`) imports this module's types.
 */

import type { DeclaredArtifactBaseline } from "./artifact-baseline";
import { parseDeclaredArtifactBaseline } from "./artifact-baseline";
import { mapNonEmpty, nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import { fail, isRecord, ok, type ParseResult } from "./panel-kernel";
import {
  commentsOnlyScopeRunsTests,
  frozenRedThenGreenEra,
  type CommentsOnlyProofScope,
  type FrozenRedThenGreenEra,
  type RefactorProofScope,
  type TestsOnlyPassProof,
  type TestsOnlyScope,
} from "./proof-obligations";
import { declaredDeletions, retainedFiles, type DeclaredAsGone } from "./declared-deletions";
import { fingerprintChangeClass, parseCommentFingerprint, reviewedFileClass, type CommentFingerprint } from "./reviewed-file";
import { classifyTaskFiles, testFileClassOf, type TestFileRule } from "./test-file-classification";
import type { FrozenVerificationManifest } from "./verification-manifest";
import type { VerificationPolicy } from "./verification-policy";

/** What `reopen-task --needs` names: the default full re-implementation, tests only, comments only (ADR-0149), or a refactor (ADR-0151). */
export const REOPEN_NEEDS = ["implementation", "tests", "comments", "refactor"] as const;
export type ReopenNeeds = (typeof REOPEN_NEEDS)[number];

/** The needs a reopening audit records: only a scoped one spells its needs out. */
export type RecordedReopenNeeds = Exclude<ReopenNeeds, "implementation">;

/** The scopes a pending reopening with no scope in force can be re-scoped to (`rescope-reopening`, ADR-0149, ADR-0151, ADR-0159). */
export const RESCOPED_REOPEN_NEEDS = ["comments", "refactor"] as const;
export type RescopedReopenNeeds = (typeof RESCOPED_REOPEN_NEEDS)[number];

/** What `rescope-reopening --needs` names: a scope to narrow to, or `implementation`, which widens: it ends the scope in force (ADR-0189). */
export const RESCOPE_NEEDS = ["implementation", ...RESCOPED_REOPEN_NEEDS] as const;
export type RescopeNeeds = (typeof RESCOPE_NEEDS)[number];

/** What a reopening audit says it needed: `implementation` when it records none. */
export const reopeningNeedsOf = (audit: Readonly<{ needs?: RecordedReopenNeeds }>): ReopenNeeds =>
  audit.needs ?? "implementation";

/** One implementation file of a comments-only scope: its path and the fingerprint its Review Basis froze. */
export type CommentScopeFile = Readonly<{ path: string; before: CommentFingerprint }>;

/**
 * A comments-only reopening (ADR-0149): the Task's `file_list` split by the
 * frozen Test-File Classification, each implementation file with the
 * fingerprint of the bytes its Review Basis froze (the bytes the Finding was
 * raised against, and the ones the next Wave Gate narrows against), and the
 * position of the audit that backs it in `task_reopening_history`. Its Proof
 * owes implementation changes that touch only comments, and passing tests.
 */
export type CommentsOnlyScope = Readonly<{
  needs: "comments";
  implementationFiles: NonEmpty<CommentScopeFile>;
  testFiles: readonly string[];
  reopening: number;
}>;

/**
 * A refactor reopening (ADR-0151): the Task's `file_list` split by the frozen
 * Test-File Classification, at least one implementation file to change and
 * at least one test file to show green before the change, and the position
 * of the audit that backs it in `task_reopening_history`. Its Proof owes a
 * changed implementation file, a green baseline before the first
 * implementation write and passing tests, measured from the reopen baseline.
 */
export type RefactorScope = Readonly<{ needs: "refactor" }> & RefactorProofScope;

/** The scope a reopening put a Task under: tests only (ADR-0093), comments only (ADR-0149) or a refactor (ADR-0151). */
export type ReopenScope = TestsOnlyScope | CommentsOnlyScope | RefactorScope;

/** Which scope a reopen scope is, as operators and the brief name it. */
export type ReopenScopeKind = "tests-only" | "comments-only" | "refactor";

/** The kind of `scope`: a tests-only scope is the one that records no needs. */
export function reopenScopeKind(scope: ReopenScope): ReopenScopeKind {
  switch (scope.needs) {
    case undefined:
      return "tests-only";
    case "comments":
      return "comments-only";
    case "refactor":
      return "refactor";
    default:
      return assertNever(scope);
  }
}

/** Whether `scope` is a comments-only one, measured from its Review Basis. */
export const isCommentsOnlyScope = (scope: ReopenScope): scope is CommentsOnlyScope => scope.needs === "comments";

/** Whether a scope is measured from the reopen baseline its first attempt captures: tests-only and refactor are, comments-only is not. */
export const measuredFromReopenBaseline = (scope: ReopenScope): boolean => !isCommentsOnlyScope(scope);

/** What a comments-only scope's Proof is derived from: its files' paths and its reopening. */
export const commentsOnlyProofScope = (scope: CommentsOnlyScope): CommentsOnlyProofScope => Object.freeze({
  implementationFiles: mapNonEmpty(scope.implementationFiles, ({ path }) => path),
  testFiles: scope.testFiles,
  reopening: scope.reopening,
});

/** What a refactor scope's Proof is derived from: its two file lists and its reopening. */
export const refactorProofScope = (scope: RefactorScope): RefactorProofScope => Object.freeze({
  implementationFiles: scope.implementationFiles,
  testFiles: scope.testFiles,
  reopening: scope.reopening,
});

/** The Proof scope a Reopen Scope derives its Proof from, keyed by its kind. */
export type ReopenProofScope =
  | Readonly<{ testsOnly: TestsOnlyScope; commentsOnly?: never; refactor?: never }>
  | Readonly<{ testsOnly?: never; commentsOnly: CommentsOnlyProofScope; refactor?: never }>
  | Readonly<{ testsOnly?: never; commentsOnly?: never; refactor: RefactorProofScope }>;

/** The Proof scope `scope` derives its Proof from. */
export function reopenProofScope(scope: ReopenScope): ReopenProofScope {
  switch (scope.needs) {
    case undefined:
      return { testsOnly: scope };
    case "comments":
      return { commentsOnly: commentsOnlyProofScope(scope) };
    case "refactor":
      return { refactor: refactorProofScope(scope) };
    default:
      return assertNever(scope);
  }
}

/** The kind of a Proof scope, as `reopenScopeKind` names a stored one: each arm checked, so a new one fails to compile here. */
export function reopenProofScopeKind(scope: ReopenProofScope): ReopenScopeKind {
  if (scope.testsOnly !== undefined) return "tests-only";
  if (scope.commentsOnly !== undefined) return "comments-only";
  if (scope.refactor !== undefined) return "refactor";
  return assertNever(scope);
}

/** The `task_reopening_history` position a Proof scope cites. */
export function reopenProofScopeReopening(scope: ReopenProofScope): number {
  if (scope.testsOnly !== undefined) return scope.testsOnly.reopening;
  if (scope.commentsOnly !== undefined) return scope.commentsOnly.reopening;
  if (scope.refactor !== undefined) return scope.refactor.reopening;
  return assertNever(scope);
}

/** The Task fields this module reads and writes; an absent scope is a full re-implementation. */
export type ReopenScopeSource = Readonly<{
  reopen_scope?: ReopenScope;
  /** A tests-only or refactor scope's: absent until the first attempt after the reopening registers. */
  reopen_baseline?: readonly DeclaredArtifactBaseline[];
}>;

/** Why a Task's `file_list` cannot carry a tests-only scope. */
export type TestsOnlyClassificationRefusal =
  /** The TaskGraph froze no Test-File Classification (populated before I6). */
  | Readonly<{ kind: "classification-unfrozen" }>
  /** No `file_list` entry is a test file under the frozen classification. */
  | Readonly<{ kind: "no-test-files" }>;

/**
 * The tests-only scope of `fileList` for the reopening audited at
 * `reopening`: the list split by the TaskGraph's frozen Test-File
 * Classification (INV-2's one classifier), or why it cannot be one. A Test
 * Support File (ADR-0152) is in neither list: the attempt may change it.
 *
 * `deleted` is the Task's Declared Deletions, every one read as gone
 * (`declaredAsGone`, ADR-0134): a scope is planned, nothing is observed. A
 * deleted test file is in neither list: it is gone, so there is nothing in it
 * to change or run. A deleted implementation file stays an implementation
 * file, off limits like the rest, so the attempt cannot bring it back.
 */
export function classifyTestsOnlyScope(
  fileList: readonly string[],
  manifest: FrozenVerificationManifest | undefined,
  reopening: number,
  deleted: DeclaredAsGone,
): DomainResult<TestsOnlyScope, TestsOnlyClassificationRefusal> {
  const classification = frozenClassification(fileList, manifest, deleted);
  if (classification === null) return Object.freeze({ ok: false as const, error: Object.freeze({ kind: "classification-unfrozen" as const }) });
  const tests = nonEmpty(classification.testFiles);
  if (tests === null) return Object.freeze({ ok: false as const, error: Object.freeze({ kind: "no-test-files" as const }) });
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({ testFiles: tests, implementationFiles: classification.implementationFiles, reopening }),
  });
}

/** Why a Task's `file_list` cannot carry a refactor scope (ADR-0151). */
export type RefactorClassificationRefusal =
  /** The TaskGraph froze no Test-File Classification (populated before I6). */
  | Readonly<{ kind: "classification-unfrozen" }>
  /** No `file_list` entry is an implementation file: there is nothing to refactor. */
  | Readonly<{ kind: "no-implementation-files" }>
  /** No `file_list` entry is a test file: no green baseline can run the Task's own tests. */
  | Readonly<{ kind: "no-test-files" }>;

/**
 * The refactor scope of `fileList` for the reopening audited at `reopening`:
 * the list split by the frozen Test-File Classification, deleted test files
 * dropped as a tests-only scope drops them, or why it cannot be one. A
 * deleted implementation file stays in the implementation files: the green
 * baseline binds every one, and its deletion is part of the change.
 */
export function classifyRefactorScope(
  fileList: readonly string[],
  manifest: FrozenVerificationManifest | undefined,
  reopening: number,
  deleted: DeclaredAsGone,
): DomainResult<RefactorScope, RefactorClassificationRefusal> {
  const refuse = (error: RefactorClassificationRefusal) => Object.freeze({ ok: false as const, error: Object.freeze(error) });
  const classification = frozenClassification(fileList, manifest, deleted);
  if (classification === null) return refuse({ kind: "classification-unfrozen" });
  const implementationFiles = nonEmpty(classification.implementationFiles);
  if (implementationFiles === null) return refuse({ kind: "no-implementation-files" });
  const ownTests = nonEmpty(classification.testFiles);
  if (ownTests === null) return refuse({ kind: "no-test-files" });
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({ needs: "refactor" as const, implementationFiles, testFiles: ownTests, reopening }),
  });
}

/** Why a Task's `file_list` cannot be split for a comments-only scope (ADR-0149), whatever the shell observes. */
export type CommentsOnlyPartitionRefusal =
  /** The TaskGraph froze no Test-File Classification (populated before I6). */
  | Readonly<{ kind: "classification-unfrozen" }>
  /** No `file_list` entry is an implementation file under the frozen classification. */
  | Readonly<{ kind: "no-implementation-files" }>
  /** The policy waives regression and no test file is left to prove the tests pass. */
  | Readonly<{ kind: "no-test-files-to-run" }>;

/** A `file_list` split under the frozen Test-File Classification: the files a comments-only scope measures and runs. */
export type CommentsOnlyPartition = Readonly<{ implementationFiles: NonEmpty<string>; testFiles: readonly string[] }>;

/** Why the observed bytes cannot carry a comments-only scope over a partition (ADR-0149). */
export type CommentsOnlyClassificationRefusal =
  /** The shell observed no basis or worktree fingerprint of this implementation file. */
  | Readonly<{ kind: "file-unobserved"; path: string }>
  /** These implementation files already differ from the Review Basis beyond their comments. */
  | Readonly<{ kind: "code-changed"; artifacts: NonEmpty<string> }>;

/** One `file_list` path as the shell observed it: its Review Basis fingerprint and its worktree one now. */
export type ObservedCommentFile = Readonly<{ before: CommentFingerprint; current: CommentFingerprint }>;

/** The rule for files already known to be implementation files. */
const NONE_IS_A_TEST: TestFileRule = Object.freeze({ suffixes: Object.freeze([]), toolchains: Object.freeze([]) });

/**
 * The implementation files of `files` whose `current` fingerprint differs
 * from the Review Basis beyond their comments, in order: the one judgement a
 * comments-only reopening and its settlement both make (ADR-0149). It is the
 * Change Class rule (`fingerprintChangeClass`) applied to files already known
 * to be implementation files, so a comment change and a documentation change
 * are within comments, and a file not observed is beyond them.
 */
export function changedBeyondComments(
  files: readonly CommentScopeFile[],
  current: ReadonlyMap<string, CommentFingerprint>,
): readonly string[] {
  return Object.freeze(files.flatMap(({ path, before }) => {
    const now = current.get(path);
    return now === undefined || fingerprintChangeClass(path, before, now, NONE_IS_A_TEST) === "code" ? [path] : [];
  }));
}

/**
 * The split of `fileList` a comments-only scope measures and runs, or why it
 * has none. The split is the frozen Test-File Classification (deleted test
 * files dropped, as a tests-only scope drops them); it refuses a list with no
 * implementation file and a waived regression with no test file to run. It
 * reads nothing the shell observes, so these refusals come first.
 */
export function commentsOnlyPartition(
  fileList: readonly string[],
  manifest: FrozenVerificationManifest | undefined,
  deleted: DeclaredAsGone,
  policy: VerificationPolicy,
): DomainResult<CommentsOnlyPartition, CommentsOnlyPartitionRefusal> {
  const refuse = (error: CommentsOnlyPartitionRefusal) => Object.freeze({ ok: false as const, error: Object.freeze(error) });
  const classification = frozenClassification(fileList, manifest, deleted);
  if (classification === null) return refuse({ kind: "classification-unfrozen" });
  const implementationFiles = nonEmpty(classification.implementationFiles);
  if (implementationFiles === null) return refuse({ kind: "no-implementation-files" });
  if (!commentsOnlyScopeRunsTests({ testFiles: classification.testFiles }, policy)) return refuse({ kind: "no-test-files-to-run" });
  return Object.freeze({ ok: true as const, value: Object.freeze({ implementationFiles, testFiles: classification.testFiles }) });
}

/**
 * The comments-only scope over `partition` for the reopening audited at
 * `reopening`, from the fingerprints the shell observed of each
 * implementation file in the Review Basis and the worktree, or why it cannot
 * be one: a file the basis froze no bytes of, or one that already changed
 * beyond its comments since the basis, which the scope could not tell from
 * the attempt's own change.
 */
export function classifyCommentsOnlyScope(
  partition: CommentsOnlyPartition,
  reopening: number,
  observed: ReadonlyMap<string, ObservedCommentFile>,
): DomainResult<CommentsOnlyScope, CommentsOnlyClassificationRefusal> {
  const refuse = (error: CommentsOnlyClassificationRefusal) => Object.freeze({ ok: false as const, error: Object.freeze(error) });
  const scoped: CommentScopeFile[] = [];
  for (const path of partition.implementationFiles) {
    const seen = observed.get(path);
    if (seen === undefined) return refuse({ kind: "file-unobserved", path });
    scoped.push(Object.freeze({ path, before: seen.before }));
  }
  const [first, ...rest] = scoped;
  if (first === undefined) throw new Error("invariant: a comments-only partition names an implementation file");
  const files: NonEmpty<CommentScopeFile> = [first, ...rest];
  const current = new Map([...observed].map(([path, { current: now }]) => [path, now] as const));
  const changed = nonEmpty([...changedBeyondComments(files, current)]);
  if (changed !== null) return refuse({ kind: "code-changed", artifacts: changed });
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({ needs: "comments" as const, implementationFiles: files, testFiles: partition.testFiles, reopening }),
  });
}

/**
 * The Task with its reopen baseline captured from the first attempt after the
 * reopening: `proofBaseline` is that registration's declared-artifact snapshot
 * of `file_list`. A captured baseline is kept on every later attempt. A Task
 * with no tests-only or refactor scope is returned as it is: a comments-only
 * scope is measured from the Review Basis fingerprints it already carries.
 */
export function withCapturedReopenBaseline<T extends ReopenScopeSource>(
  task: T,
  proofBaseline: readonly DeclaredArtifactBaseline[],
): T {
  if (task.reopen_scope === undefined || !measuredFromReopenBaseline(task.reopen_scope) || task.reopen_baseline !== undefined) return task;
  return { ...task, reopen_baseline: Object.freeze(proofBaseline.map((entry) => Object.freeze({ ...entry }))) };
}

/** Why a tests-only or refactor Task's attempt cannot be measured since its reopening. */
export type ReopenBaselineRefusal = Readonly<{ kind: "reopen-baseline-uncaptured"; message: string }>;

/**
 * The baseline a Task's attempt is measured from since its reopening: none
 * for a Task with no tests-only or refactor scope, the captured one for a Task
 * with one, or a refusal for such a Task whose registration captured none.
 */
export function attemptReopenBaseline(
  task: ReopenScopeSource,
): DomainResult<readonly DeclaredArtifactBaseline[] | null, ReopenBaselineRefusal> {
  if (task.reopen_scope === undefined || !measuredFromReopenBaseline(task.reopen_scope)) return Object.freeze({ ok: true as const, value: null });
  return task.reopen_baseline === undefined
    ? Object.freeze({
        ok: false as const,
        error: Object.freeze({
          kind: "reopen-baseline-uncaptured" as const,
          message: `${reopenScopeKind(task.reopen_scope)} Task's attempt registered without capturing its reopen baseline`,
        }),
      })
    : Object.freeze({ ok: true as const, value: task.reopen_baseline });
}

const pathBullets = (paths: readonly string[]): string => paths.map((path) => `- \`${path}\``).join("\n");

const bullets = (paths: readonly string[], none: string): string =>
  paths.length === 0 ? `- ${none}` : pathBullets(paths);

/**
 * The Test Support Files of `fileList` under the frozen era (ADR-0152): the
 * entries a reopen scope lists as neither a test nor an implementation file,
 * deleted ones included. The stored partition is proven with it. None before I6
 * or under a classification frozen with no support root.
 */
export function testSupportFilesOf(fileList: readonly string[], era: FrozenRedThenGreenEra): readonly string[] {
  return era.kind === "not-owed"
    ? Object.freeze([])
    : Object.freeze(fileList.filter((file) => testFileClassOf(file, era.testFiles) === "test-support"));
}

/**
 * The Test Support Files `task` may change: all of them but its Declared
 * Deletions, which it only deletes (loom#392). What every instruction that
 * tells an implementer to change its support files names: a reopened Task's
 * dispatch and the brief's I6 section.
 */
export const changeableSupportFilesOf = (
  task: Readonly<{ file_list?: readonly string[]; deleted_files?: readonly string[] }>,
  era: FrozenRedThenGreenEra,
): readonly string[] => retainedFiles(testSupportFilesOf(task.file_list ?? [], era), declaredDeletions(task));

/**
 * A Task's `file_list` as a reopen scope partitions it: its entries, its
 * Declared Deletions, and its Test Support Files (ADR-0152), which no scope
 * lists. Named, so a caller cannot transpose two of the lists;
 * `scopedFileListOf` derives the support files from the frozen era.
 */
export type ScopedFileList = Readonly<{
  fileList: readonly string[];
  deleted: readonly string[];
  support: readonly string[];
}>;

/** `fileList` with its Declared Deletions, and its Test Support Files under the frozen era. */
export const scopedFileListOf = (
  fileList: readonly string[],
  deleted: readonly string[],
  era: FrozenRedThenGreenEra,
): ScopedFileList => Object.freeze({ fileList, deleted, support: testSupportFilesOf(fileList, era) });

/** The dispatch section naming a scope's Test Support Files, or nothing when it has none, so a scope without them reads as before. */
const supportFilesSection = (supportFiles: readonly string[]): readonly string[] =>
  supportFiles.length === 0
    ? []
    : ["", "Test support files (yours to change: no run executes them, and a change to one is never an implementation change, ADR-0152):", pathBullets(supportFiles)];

/**
 * What proves a tests-only attempt's tests pass, as its dispatch states it
 * (ADR-0093, ADR-0106): the regression run, or under a regression waiver a
 * passing trusted run of the test files after the last edit to them.
 */
export function testsOnlyPassLine(passProof: TestsOnlyPassProof): string {
  switch (passProof.kind) {
    case "regression-test-pass":
      return "your tests pass, by your final verification run (regression).";
    case "test-files-pass":
      return `your test files pass (\`test-files-pass\`). Regression is waived (\`${passProof.waiver}\`), so the full suite is not owed, ` +
        "but a trusted test run after your last edit to your test files must collect every one of them, run at least one test in each, " +
        "fail none and exit 0. Make that run, over exactly your test files, the last thing you do.";
    default:
      return assertNever(passProof);
  }
}

function assertNever(value: never): never {
  throw new Error(`unreachable reopen scope variant: ${JSON.stringify(value)}`);
}

/**
 * What a tests-only attempt is told with its dispatch: the spawn gate binds
 * it, status prints it in the dispatch it owes, and the brief renders it.
 * `passProof` is `testsOnlyPassProof` of the Task's policy, the one answer the
 * Proof derivation reads too.
 */
export function testsOnlyDispatchAppendix(scope: TestsOnlyScope, passProof: TestsOnlyPassProof, supportFiles: readonly string[]): string {
  return [
    "## Tests-only reopening (BINDING, ADR-0093)",
    "This Task was reopened for tests only: the Finding it fixes needs new or strengthened tests, not new production code. " +
      "Add the tests that kill the named mutant or cover the named gap in your test files, and leave every implementation file exactly as it is.",
    "Settlement proves, against the bytes your files held when the Task was reopened:",
    "1. at least one of your test files changed;",
    "2. none of your implementation files changed: any implementation file whose bytes differ from the reopening's when you finish " +
      "fails the attempt as `implementation-files-changed`. A write you fully revert leaves no difference;",
    `3. ${testsOnlyPassLine(passProof)}`,
    "No red-then-green order is owed, so no production edit is ever needed. If the Finding cannot be closed without changing production code, " +
      "leave the test that shows it failing, change no implementation file, and stop and say so in your report: the orchestrator widens " +
      "the reopening to a full re-implementation, whose red that test already is.",
    "",
    "Test files (yours to change):",
    bullets(scope.testFiles, "None."),
    "",
    "Implementation files (off limits):",
    bullets(scope.implementationFiles, "None."),
    ...supportFilesSection(supportFiles),
  ].join("\n");
}

/** How the dispatch names one implementation file of a comments-only scope: what may change in it. */
function commentScopeFileLine({ path, before }: CommentScopeFile): string {
  if (reviewedFileClass(path, NONE_IS_A_TEST) === "doc") return `- \`${path}\` (documentation: its text may change)`;
  return before.kind === "file" && before.stripped !== null
    ? `- \`${path}\` (comments only)`
    : `- \`${path}\` (no comment reading for this file: leave it byte-identical)`;
}

/**
 * What a comments-only attempt is told with its dispatch (ADR-0149): the
 * spawn gate binds it, status prints it in the dispatch it owes, and the
 * brief renders it. `passProof` is `testsOnlyPassProof` of the Task's policy.
 */
export function commentsOnlyDispatchAppendix(scope: CommentsOnlyScope, passProof: TestsOnlyPassProof, supportFiles: readonly string[]): string {
  return [
    "## Comments-only reopening (BINDING, ADR-0149)",
    "This Task was reopened for comments only: the Finding it fixes is the text of a comment or a document in your implementation files, " +
      "not their behaviour. Fix that text, and change nothing else in your implementation files.",
    "Settlement proves, against the bytes the Wave Gate reviewed (the Task's Review Basis):",
    "1. every implementation file differs from them only in its comments, and a documentation file only in its text. Any other change " +
      "(code, a string, layout inside a string, or anything in a file whose comments the engine does not read) fails the attempt as " +
      "`implementation-changes-beyond-comments`, naming the files. A change you fully revert leaves no difference;",
    `2. ${testsOnlyPassLine(passProof)}`,
    "No red-then-green order and no new test is owed: a comment edit changes no behaviour, so edit the comment directly, with no red run first, " +
      "and do not write a test that asserts comment text. A failure kind an attempt before this scope recorded (such as " +
      "`red-then-green-unproven`) is not this attempt's to satisfy: only the two proofs above settle it, and no baseline restore is owed. " +
      "Your test files may change. If the Finding cannot be closed by editing comments, send a `bug` Problem Report naming the file whose code must change, and stop: " +
      "an attempt that changes nothing can settle, so only that report shows that the Finding still needs a full re-implementation.",
    "",
    "Implementation files (comments only):",
    ...scope.implementationFiles.map(commentScopeFileLine),
    "",
    "Test files (yours to change):",
    bullets(scope.testFiles, "None."),
    ...supportFilesSection(supportFiles),
  ].join("\n");
}

/**
 * What a refactor attempt is told with its dispatch (ADR-0151): the spawn gate
 * binds it, status prints it in the dispatch it owes, and the brief renders
 * it. `passProof` is `testsOnlyPassProof` of the Task's policy.
 */
export function refactorDispatchAppendix(scope: RefactorScope, passProof: TestsOnlyPassProof, supportFiles: readonly string[]): string {
  return [
    "## Refactor reopening (BINDING, ADR-0151)",
    "This Task was reopened for a refactor: the Finding it fixes needs a change to your implementation files that preserves " +
      "their behaviour (a type narrowing, an exhaustive switch, a renamed local, a comment beside them), not new behaviour. " +
      "Make that change, and keep what your tests see unchanged.",
    "Work in this order. Settlement proves it from your ledger, against the bytes your files held when this attempt began:",
    "1. **Green first.** Before your first write to any implementation file, make a trusted test run over your test files that " +
      "exits 0, in which each of them runs at least one testcase and none fails or fails to collect, over the implementation " +
      "files as they are. A write to an implementation file before that green is refused while you work (ADR-0124's guard); " +
      "one that lands anyway fails the attempt as `green-baseline-unproven:green-missing`; an attempt with no implementation write fails as " +
      "`green-baseline-unproven:implementation-write-missing`;",
    "2. **Change.** At least one implementation file must differ from the reopening's bytes when you finish, or the attempt fails " +
      "as `implementation-not-changed`. A change you fully revert leaves no difference;",
    `3. **Still green.** ${testsOnlyPassLine(passProof)}`,
    "No red-then-green order and no new test is owed: a refactor changes no behaviour, so no run is red before it, and do not " +
      "write a test that only asserts the new shape. A failure kind an attempt before this scope recorded (such as " +
      "`red-then-green-unproven`) is not this attempt's to satisfy: only the proofs above settle it. Your test files may change, " +
      "and the next Wave Gate reads what they assert. If the tests are red before your change, or the Finding cannot be closed " +
      "without changing behaviour, stop and say so in your report: the orchestrator widens the reopening to a full re-implementation.",
    "",
    "Implementation files (yours to change, after the green):",
    bullets(scope.implementationFiles, "None."),
    "",
    "Test files (run them green first):",
    bullets(scope.testFiles, "None."),
    ...supportFilesSection(supportFiles),
  ].join("\n");
}

/**
 * The dispatch appendix of a reopen scope: tests-only (ADR-0093), comments-only
 * (ADR-0149) or refactor (ADR-0151), naming `supportFiles` (ADR-0152) when there
 * are any.
 */
export function reopenScopeDispatchAppendix(scope: ReopenScope, passProof: TestsOnlyPassProof, supportFiles: readonly string[]): string {
  switch (scope.needs) {
    case undefined:
      return testsOnlyDispatchAppendix(scope, passProof, supportFiles);
    case "comments":
      return commentsOnlyDispatchAppendix(scope, passProof, supportFiles);
    case "refactor":
      return refactorDispatchAppendix(scope, passProof, supportFiles);
    default:
      return assertNever(scope);
  }
}

/**
 * Parse a stored `reopen_scope` against the Task's scoped `file_list`
 * (`ScopedFileList`: its Declared Deletions, and its Test Support Files,
 * ADR-0152, which no list holds): a refactor scope when it records
 * `needs: "refactor"`, a comments-only one when it records any other `needs`,
 * else a tests-only one.
 */
export function parseReopenScope(
  raw: unknown,
  files: ScopedFileList,
  path = "reopen_scope",
): ParseResult<ReopenScope> {
  if (isRecord(raw) && raw.needs === "refactor") return parseRefactorScope(raw, files, path);
  return isRecord(raw) && raw.needs !== undefined
    ? parseCommentsOnlyScope(raw, files, path)
    : parseTestsOnlyScope(raw, files, path);
}

/**
 * Parse a stored refactor `reopen_scope` (ADR-0151): `needs: "refactor"`, its
 * implementation and test files partitioning `file_list` less its deleted
 * test files and its Test Support Files, in its order, each list non-empty, and a
 * `task_reopening_history` position. Whether that position backs a refactor
 * scope of this Task, and whether the lists are the frozen classification's,
 * is the TaskGraph's to prove.
 */
export function parseRefactorScope(
  raw: unknown,
  files: ScopedFileList,
  path = "reopen_scope",
): ParseResult<RefactorScope> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  const surplus = surplusFieldsError(raw, SCOPED_FIELDS, path);
  if (surplus !== null) return fail([surplus]);
  if (raw.needs !== "refactor") return fail([`${path}.needs must be "refactor"`]);
  const lists = parseFileLists(raw, path);
  if (!lists.ok) return lists;
  const { tests, implementations } = lists.value;
  const provenTests = nonEmpty(tests);
  const implementationFiles = nonEmpty(implementations);
  if (provenTests === null || implementationFiles === null) {
    return fail([`${path}.testFiles and ${path}.implementationFiles must each name at least one file`]);
  }
  if (!partitionsFileList(tests, implementations, files)) return fail([partitionError(path)]);
  const reopening = parseReopeningPosition(raw.reopening, path);
  if (!reopening.ok) return reopening;
  return ok(Object.freeze({ needs: "refactor" as const, implementationFiles, testFiles: provenTests, reopening: reopening.value }));
}

/**
 * Parse a stored comments-only `reopen_scope`: `needs: "comments"`, its
 * implementation files (each with a parsed Review Basis fingerprint) and test
 * files partitioning `file_list` less its deleted test files and its Test
 * Support Files, in its order, at least one implementation file, and a
 * `task_reopening_history` position.
 * Whether that position backs a comments-only scope of this Task, and whether
 * the lists are the frozen classification's, is the TaskGraph's to prove.
 */
export function parseCommentsOnlyScope(
  raw: unknown,
  files: ScopedFileList,
  path = "reopen_scope",
): ParseResult<CommentsOnlyScope> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  const surplus = surplusFieldsError(raw, SCOPED_FIELDS, path);
  if (surplus !== null) return fail([surplus]);
  if (raw.needs !== "comments") return fail([`${path}.needs must be "comments" when present`]);
  const tests = stringList(raw.testFiles);
  if (tests === null) return fail([`${path}.testFiles must be an array of strings`]);
  if (!Array.isArray(raw.implementationFiles)) return fail([`${path}.implementationFiles must be an array`]);
  const errors: string[] = [];
  const scopeFiles: CommentScopeFile[] = [];
  raw.implementationFiles.forEach((entry: unknown, index) => {
    const at = `${path}.implementationFiles[${index}]`;
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.length === 0 ||
        Object.keys(entry).some((key) => key !== "path" && key !== "before")) {
      errors.push(`${at} must be exactly {path, before}`);
      return;
    }
    const before = parseCommentFingerprint(entry.before, `${at}.before`);
    if (!before.ok) errors.push(...before.errors);
    else scopeFiles.push(Object.freeze({ path: entry.path, before: before.value }));
  });
  if (errors.length > 0) return fail(errors);
  const implementationFiles = nonEmpty(scopeFiles);
  if (implementationFiles === null) return fail([`${path}.implementationFiles must name at least one implementation file`]);
  if (!partitionsFileList(tests, implementationFiles.map(({ path: file }) => file), files)) return fail([partitionError(path)]);
  const reopening = parseReopeningPosition(raw.reopening, path);
  if (!reopening.ok) return reopening;
  return ok(Object.freeze({ needs: "comments" as const, implementationFiles, testFiles: tests, reopening: reopening.value }));
}

/**
 * Parse a stored `reopen_scope` against the Task's `file_list` and Declared
 * Deletions: the two lists partition `file_list` in its order, less its
 * deleted test files and its Test Support Files (`partitionsFileList`), at
 * least one test file, and a
 * `task_reopening_history` position. Whether that position audits a
 * tests-only reopening of this Task is the TaskGraph's to prove.
 */
export function parseTestsOnlyScope(
  raw: unknown,
  files: ScopedFileList,
  path = "reopen_scope",
): ParseResult<TestsOnlyScope> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  const surplus = surplusFieldsError(raw, TESTS_ONLY_FIELDS, path);
  if (surplus !== null) return fail([surplus]);
  const lists = parseFileLists(raw, path);
  if (!lists.ok) return lists;
  const { tests, implementations } = lists.value;
  const provenTests = nonEmpty(tests);
  if (provenTests === null) return fail([`${path}.testFiles must name at least one test file`]);
  if (!partitionsFileList(tests, implementations, files)) return fail([partitionError(path)]);
  const reopening = parseReopeningPosition(raw.reopening, path);
  if (!reopening.ok) return reopening;
  return ok(Object.freeze({ testFiles: Object.freeze(provenTests), implementationFiles: implementations, reopening: reopening.value }));
}

/** The fields a stored scope that records its `needs` may hold (comments-only, refactor); a tests-only one records none. */
const SCOPED_FIELDS: readonly string[] = Object.freeze(["needs", "implementationFiles", "testFiles", "reopening"]);
const TESTS_ONLY_FIELDS: readonly string[] = Object.freeze(["testFiles", "implementationFiles", "reopening"]);

/** The refusal naming a stored scope's fields outside `allowed`, sorted, or null when it holds none. */
function surplusFieldsError(raw: Record<string, unknown>, allowed: readonly string[], path: string): string | null {
  const surplus = Object.keys(raw).filter((key) => !allowed.includes(key));
  return surplus.length === 0 ? null : `${path} contains unexpected field(s): ${surplus.sort().join(", ")}`;
}

/** A stored scope's two path lists, each an array of non-empty strings. */
function parseFileLists(
  raw: Record<string, unknown>,
  path: string,
): ParseResult<Readonly<{ tests: readonly string[]; implementations: readonly string[] }>> {
  const tests = stringList(raw.testFiles);
  const implementations = stringList(raw.implementationFiles);
  return tests === null || implementations === null
    ? fail([`${path}.testFiles and ${path}.implementationFiles must be arrays of strings`])
    : ok(Object.freeze({ tests, implementations }));
}

const partitionError = (path: string): string =>
  `${path}.testFiles and ${path}.implementationFiles must partition file_list, less its deleted test files and its test support files, in its order`;

/** A stored scope's `reopening`: a `task_reopening_history` position. */
function parseReopeningPosition(raw: unknown, path: string): ParseResult<number> {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? ok(raw)
    : fail([`${path}.reopening must be a non-negative safe integer (a task_reopening_history position)`]);
}

/** `fileList` split by the TaskGraph's frozen Test-File Classification, Declared Deletions read as gone, or null when none is frozen. */
function frozenClassification(
  fileList: readonly string[],
  manifest: FrozenVerificationManifest | undefined,
  deleted: DeclaredAsGone,
): ReturnType<typeof classifyTaskFiles> | null {
  const era = frozenRedThenGreenEra(manifest);
  return era.kind === "not-owed" ? null : classifyTaskFiles(fileList, era.testFiles, undefined, deleted);
}

/** Parse a stored `reopen_baseline`: a declared-artifact snapshot of exactly `file_list`. */
export function parseReopenBaseline(
  raw: unknown,
  fileList: readonly string[],
  path = "reopen_baseline",
): ParseResult<readonly DeclaredArtifactBaseline[]> {
  const entries = parseDeclaredArtifactBaseline(raw, path);
  if (!entries.ok) return entries;
  const artifacts = entries.value.map(({ artifact }) => artifact);
  return artifacts.length === fileList.length && fileList.every((file) => artifacts.includes(file))
    ? entries
    : fail([`${path} must snapshot exactly file_list`]);
}

const stringList = (raw: unknown): readonly string[] | null =>
  Array.isArray(raw) && raw.every((value: unknown) => typeof value === "string" && value.length > 0)
    ? Object.freeze(raw.filter((value: unknown): value is string => typeof value === "string"))
    : null;

/**
 * Whether `tests` and `implementations` split `files.fileList` exactly, less its
 * deleted test files and its Test Support Files (`support`, ADR-0152): every
 * other entry in one of them, none in both, each list in `fileList`'s order.
 * A Declared Deletion `implementations` does not hold may be in neither list;
 * a Test Support File is in neither. This is the shape only: which deletions
 * are test files is the frozen classification's to say, so whether a deleted
 * implementation file was left out is proven against the TaskGraph
 * (`classifyTestsOnlyScope`, through the State File's tests-only link check).
 */
export function partitionsFileList(
  tests: readonly string[],
  implementations: readonly string[],
  { fileList, deleted, support }: ScopedFileList,
): boolean {
  const scoped = fileList.filter((file) => !support.includes(file) && (!deleted.includes(file) || implementations.includes(file)));
  const listed = new Set([...tests, ...implementations]);
  return listed.size === tests.length + implementations.length &&
    listed.size === scoped.length && scoped.every((file) => listed.has(file)) &&
    inOrderOf(tests, scoped) && inOrderOf(implementations, scoped);
}

/** Whether `subset`'s entries appear in `ordered` in the same relative order. */
const inOrderOf = (subset: readonly string[], ordered: readonly string[]): boolean => {
  const positions = subset.map((entry) => ordered.indexOf(entry));
  return positions.every((position, index) => position >= 0 && (index === 0 || position > (positions[index - 1] ?? -1)));
};
