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
 * The scope is protected Task state, `reopen_scope` (one `TestsOnlyScope`),
 * present only while a tests-only reopening is in force; absent reads as a
 * full re-implementation, so a graph that never asks for one is
 * byte-identical to before. Beside it, `reopen_baseline` holds the
 * declared-artifact snapshot the first attempt after the reopening registered
 * with, so "changed since the reopening" means the same bytes on every retry;
 * it is absent until that attempt registers.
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
  type TestsOnlyPassProof,
  type TestsOnlyScope,
} from "./proof-obligations";
import type { DeclaredAsGone } from "./declared-deletions";
import { fingerprintChangeClass, parseCommentFingerprint, reviewedFileClass, type CommentFingerprint } from "./reviewed-file";
import { classifyTaskFiles } from "./test-file-classification";
import type { FrozenVerificationManifest } from "./verification-manifest";
import type { VerificationPolicy } from "./verification-policy";

/** What `reopen-task --needs` names: the default full re-implementation, tests only, or comments only (ADR-0147). */
export const REOPEN_NEEDS = ["implementation", "tests", "comments"] as const;
export type ReopenNeeds = (typeof REOPEN_NEEDS)[number];

/** The needs a reopening audit records: only a scoped one spells its needs out. */
export type RecordedReopenNeeds = Exclude<ReopenNeeds, "implementation">;

/** What a reopening audit says it needed: `implementation` when it records none. */
export const reopeningNeedsOf = (audit: Readonly<{ needs?: RecordedReopenNeeds }>): ReopenNeeds =>
  audit.needs ?? "implementation";

/** One implementation file of a comments-only scope: its path and the fingerprint its Review Basis froze. */
export type CommentScopeFile = Readonly<{ path: string; before: CommentFingerprint }>;

/**
 * A comments-only reopening (ADR-0147): the Task's `file_list` split by the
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

/** The scope a reopening put a Task under: tests only (ADR-0093) or comments only (ADR-0147). */
export type ReopenScope = TestsOnlyScope | CommentsOnlyScope;

/** Whether `scope` is a comments-only one: the one scope that records its needs. */
export const isCommentsOnlyScope = (scope: ReopenScope): scope is CommentsOnlyScope => scope.needs === "comments";

/** What a comments-only scope's Proof is derived from: its files' paths and its reopening. */
export const commentsOnlyProofScope = (scope: CommentsOnlyScope): CommentsOnlyProofScope => Object.freeze({
  implementationFiles: mapNonEmpty(scope.implementationFiles, ({ path }) => path),
  testFiles: scope.testFiles,
  reopening: scope.reopening,
});

/** The Proof scope a Reopen Scope derives its Proof from, keyed by its kind. */
export type ReopenProofScope = Readonly<{ testsOnly: TestsOnlyScope }> | Readonly<{ commentsOnly: CommentsOnlyProofScope }>;

/** The Proof scope `scope` derives its Proof from. */
export const reopenProofScope = (scope: ReopenScope): ReopenProofScope =>
  isCommentsOnlyScope(scope) ? { commentsOnly: commentsOnlyProofScope(scope) } : { testsOnly: scope };

/** The Task fields this module reads and writes; an absent scope is a full re-implementation. */
export type ReopenScopeSource = Readonly<{
  reopen_scope?: ReopenScope;
  /** A tests-only scope's: absent until the first attempt after the reopening registers. */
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
 * Classification (INV-2's one classifier), or why it cannot be one.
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
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return Object.freeze({ ok: false as const, error: Object.freeze({ kind: "classification-unfrozen" as const }) });
  const classification = classifyTaskFiles(fileList, era.testFiles, undefined, deleted);
  const tests = nonEmpty(classification.testFiles);
  if (tests === null) return Object.freeze({ ok: false as const, error: Object.freeze({ kind: "no-test-files" as const }) });
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({ testFiles: tests, implementationFiles: classification.implementationFiles, reopening }),
  });
}

/** Why a Task's `file_list` cannot be split for a comments-only scope (ADR-0147), whatever the shell observes. */
export type CommentsOnlyPartitionRefusal =
  /** The TaskGraph froze no Test-File Classification (populated before I6). */
  | Readonly<{ kind: "classification-unfrozen" }>
  /** No `file_list` entry is an implementation file under the frozen classification. */
  | Readonly<{ kind: "no-implementation-files" }>
  /** The policy waives regression and no test file is left to prove the tests pass. */
  | Readonly<{ kind: "no-test-files-to-run" }>;

/** A `file_list` split under the frozen Test-File Classification: the files a comments-only scope measures and runs. */
export type CommentsOnlyPartition = Readonly<{ implementationFiles: NonEmpty<string>; testFiles: readonly string[] }>;

/** Why the observed bytes cannot carry a comments-only scope over a partition (ADR-0147). */
export type CommentsOnlyClassificationRefusal =
  /** The shell observed no basis or worktree fingerprint of this implementation file. */
  | Readonly<{ kind: "file-unobserved"; path: string }>
  /** These implementation files already differ from the Review Basis beyond their comments. */
  | Readonly<{ kind: "code-changed"; artifacts: NonEmpty<string> }>;

/** One `file_list` path as the shell observed it: its Review Basis fingerprint and its worktree one now. */
export type ObservedCommentFile = Readonly<{ before: CommentFingerprint; current: CommentFingerprint }>;

/**
 * The implementation files of `files` whose `current` fingerprint differs
 * from the Review Basis beyond their comments, in order: the one judgement a
 * comments-only reopening and its settlement both make (ADR-0147). It is the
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
    return now === undefined || fingerprintChangeClass(path, before, now, []) === "code" ? [path] : [];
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
  const era = frozenRedThenGreenEra(manifest);
  if (era.kind === "not-owed") return refuse({ kind: "classification-unfrozen" });
  const classification = classifyTaskFiles(fileList, era.testFiles, undefined, deleted);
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
 * with no tests-only scope is returned as it is: a comments-only scope is
 * measured from the Review Basis fingerprints it already carries.
 */
export function withCapturedReopenBaseline<T extends ReopenScopeSource>(
  task: T,
  proofBaseline: readonly DeclaredArtifactBaseline[],
): T {
  if (task.reopen_scope === undefined || isCommentsOnlyScope(task.reopen_scope) || task.reopen_baseline !== undefined) return task;
  return { ...task, reopen_baseline: Object.freeze(proofBaseline.map((entry) => Object.freeze({ ...entry }))) };
}

/** Why a tests-only Task's attempt cannot be measured since its reopening. */
export type ReopenBaselineRefusal = Readonly<{ kind: "reopen-baseline-uncaptured"; message: string }>;

/**
 * The baseline a Task's attempt is measured from since its reopening: none
 * for a Task with no tests-only scope, the captured one for a Task with one,
 * or a refusal for a tests-only Task whose registration captured none.
 */
export function attemptReopenBaseline(
  task: ReopenScopeSource,
): DomainResult<readonly DeclaredArtifactBaseline[] | null, ReopenBaselineRefusal> {
  if (task.reopen_scope === undefined || isCommentsOnlyScope(task.reopen_scope)) return Object.freeze({ ok: true as const, value: null });
  return task.reopen_baseline === undefined
    ? Object.freeze({
        ok: false as const,
        error: Object.freeze({
          kind: "reopen-baseline-uncaptured" as const,
          message: "tests-only Task's attempt registered without capturing its reopen baseline",
        }),
      })
    : Object.freeze({ ok: true as const, value: task.reopen_baseline });
}

const bullets = (paths: readonly string[], none: string): string =>
  paths.length === 0 ? `- ${none}` : paths.map((path) => `- \`${path}\``).join("\n");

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
  throw new Error(`unreachable tests-only pass proof: ${JSON.stringify(value)}`);
}

/**
 * What a tests-only attempt is told with its dispatch: the spawn gate binds
 * it, status prints it in the dispatch it owes, and the brief renders it.
 * `passProof` is `testsOnlyPassProof` of the Task's policy, the one answer the
 * Proof derivation reads too.
 */
export function testsOnlyDispatchAppendix(scope: TestsOnlyScope, passProof: TestsOnlyPassProof): string {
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
      "stop and say so in your report: the orchestrator reopens the Task for a full re-implementation.",
    "",
    "Test files (yours to change):",
    bullets(scope.testFiles, "None."),
    "",
    "Implementation files (off limits):",
    bullets(scope.implementationFiles, "None."),
  ].join("\n");
}

/** How the dispatch names one implementation file of a comments-only scope: what may change in it. */
function commentScopeFileLine({ path, before }: CommentScopeFile): string {
  if (reviewedFileClass(path, []) === "doc") return `- \`${path}\` (documentation: its text may change)`;
  return before.kind === "file" && before.stripped !== null
    ? `- \`${path}\` (comments only)`
    : `- \`${path}\` (no comment reading for this file: leave it byte-identical)`;
}

/**
 * What a comments-only attempt is told with its dispatch (ADR-0147): the
 * spawn gate binds it, status prints it in the dispatch it owes, and the
 * brief renders it. `passProof` is `testsOnlyPassProof` of the Task's policy.
 */
export function commentsOnlyDispatchAppendix(scope: CommentsOnlyScope, passProof: TestsOnlyPassProof): string {
  return [
    "## Comments-only reopening (BINDING, ADR-0147)",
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
      "Your test files may change. If the Finding cannot be closed by editing comments, " +
      "stop and say so in your report: the orchestrator reopens the Task for a full re-implementation.",
    "",
    "Implementation files (comments only):",
    ...scope.implementationFiles.map(commentScopeFileLine),
    "",
    "Test files (yours to change):",
    bullets(scope.testFiles, "None."),
  ].join("\n");
}

/** The dispatch appendix of a reopen scope: tests-only (ADR-0093) or comments-only (ADR-0147). */
export function reopenScopeDispatchAppendix(scope: ReopenScope, passProof: TestsOnlyPassProof): string {
  return isCommentsOnlyScope(scope) ? commentsOnlyDispatchAppendix(scope, passProof) : testsOnlyDispatchAppendix(scope, passProof);
}

/**
 * Parse a stored `reopen_scope` against the Task's `file_list` and Declared
 * Deletions: a comments-only scope when it records `needs`, else a tests-only
 * one.
 */
export function parseReopenScope(
  raw: unknown,
  fileList: readonly string[],
  deleted: readonly string[],
  path = "reopen_scope",
): ParseResult<ReopenScope> {
  return isRecord(raw) && raw.needs !== undefined
    ? parseCommentsOnlyScope(raw, fileList, deleted, path)
    : parseTestsOnlyScope(raw, fileList, deleted, path);
}

/**
 * Parse a stored comments-only `reopen_scope`: `needs: "comments"`, its
 * implementation files (each with a parsed Review Basis fingerprint) and test
 * files partitioning `file_list` less its deleted test files, in its order,
 * at least one implementation file, and a `task_reopening_history` position.
 * Whether that position backs a comments-only scope of this Task, and whether
 * the lists are the frozen classification's, is the TaskGraph's to prove.
 */
export function parseCommentsOnlyScope(
  raw: unknown,
  fileList: readonly string[],
  deleted: readonly string[],
  path = "reopen_scope",
): ParseResult<CommentsOnlyScope> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  const surplus = Object.keys(raw).filter((key) => !["needs", "implementationFiles", "testFiles", "reopening"].includes(key));
  if (surplus.length > 0) return fail([`${path} contains unexpected field(s): ${surplus.sort().join(", ")}`]);
  if (raw.needs !== "comments") return fail([`${path}.needs must be "comments" when present`]);
  const tests = stringList(raw.testFiles);
  if (tests === null) return fail([`${path}.testFiles must be an array of strings`]);
  if (!Array.isArray(raw.implementationFiles)) return fail([`${path}.implementationFiles must be an array`]);
  const errors: string[] = [];
  const files: CommentScopeFile[] = [];
  raw.implementationFiles.forEach((entry: unknown, index) => {
    const at = `${path}.implementationFiles[${index}]`;
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.length === 0 ||
        Object.keys(entry).some((key) => key !== "path" && key !== "before")) {
      errors.push(`${at} must be exactly {path, before}`);
      return;
    }
    const before = parseCommentFingerprint(entry.before, `${at}.before`);
    if (!before.ok) errors.push(...before.errors);
    else files.push(Object.freeze({ path: entry.path, before: before.value }));
  });
  if (errors.length > 0) return fail(errors);
  const implementationFiles = nonEmpty(files);
  if (implementationFiles === null) return fail([`${path}.implementationFiles must name at least one implementation file`]);
  if (!partitionsFileList(tests, files.map(({ path: file }) => file), fileList, deleted)) {
    return fail([`${path}.testFiles and ${path}.implementationFiles must partition file_list, less its deleted test files, in its order`]);
  }
  const reopening = raw.reopening;
  if (typeof reopening !== "number" || !Number.isSafeInteger(reopening) || reopening < 0) {
    return fail([`${path}.reopening must be a non-negative safe integer (a task_reopening_history position)`]);
  }
  return ok(Object.freeze({ needs: "comments" as const, implementationFiles, testFiles: tests, reopening }));
}

/**
 * Parse a stored `reopen_scope` against the Task's `file_list` and Declared
 * Deletions: the two lists partition `file_list` in its order, less its
 * deleted test files (`partitionsFileList`), at least one test file, and a
 * `task_reopening_history` position. Whether that position audits a
 * tests-only reopening of this Task is the TaskGraph's to prove.
 */
export function parseTestsOnlyScope(
  raw: unknown,
  fileList: readonly string[],
  deleted: readonly string[],
  path = "reopen_scope",
): ParseResult<TestsOnlyScope> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  const surplus = Object.keys(raw).filter((key) => !["testFiles", "implementationFiles", "reopening"].includes(key));
  if (surplus.length > 0) return fail([`${path} contains unexpected field(s): ${surplus.sort().join(", ")}`]);
  const tests = stringList(raw.testFiles);
  const implementations = stringList(raw.implementationFiles);
  if (tests === null || implementations === null) {
    return fail([`${path}.testFiles and ${path}.implementationFiles must be arrays of strings`]);
  }
  const provenTests = nonEmpty(tests);
  if (provenTests === null) return fail([`${path}.testFiles must name at least one test file`]);
  if (!partitionsFileList(tests, implementations, fileList, deleted)) {
    return fail([`${path}.testFiles and ${path}.implementationFiles must partition file_list, less its deleted test files, in its order`]);
  }
  const reopening = raw.reopening;
  if (typeof reopening !== "number" || !Number.isSafeInteger(reopening) || reopening < 0) {
    return fail([`${path}.reopening must be a non-negative safe integer (a task_reopening_history position)`]);
  }
  return ok(Object.freeze({ testFiles: Object.freeze(provenTests), implementationFiles: implementations, reopening }));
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
 * Whether `tests` and `implementations` split `fileList` exactly, less its
 * deleted test files: every other entry in one of them, none in both, each
 * list in `fileList`'s order. A Declared Deletion `implementations` does not
 * hold may be in neither list. This is the shape only: which deletions are
 * test files is the frozen classification's to say, so whether a deleted
 * implementation file was left out is proven against the TaskGraph
 * (`classifyTestsOnlyScope`, through the State File's tests-only link check).
 */
export function partitionsFileList(
  tests: readonly string[],
  implementations: readonly string[],
  fileList: readonly string[],
  deleted: readonly string[],
): boolean {
  const scoped = fileList.filter((file) => !deleted.includes(file) || implementations.includes(file));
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
