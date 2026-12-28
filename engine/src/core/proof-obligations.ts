import { match, P } from "ts-pattern";
import { parseChangedFileLint, parseLintFailure, type ChangedFileLint, type LintFailure } from "./changed-file-lint";
import { coupledWith } from "./coupled-file-sets";
import { canonicalStructuralEquals, concatNonEmpty, mapNonEmpty, nonEmpty, nonEmptyOf, type NonEmpty } from "./orchestration-contract";
import { samePlanPath } from "./plan-path-match";
import type { RedThenGreenGap, RedThenGreenObservation, RunRef } from "./red-then-green-types";
import {
  CONFORMANCE_NOT_OWED,
  isViolationReason,
  type ConformanceViolation,
  type ContractConformance,
} from "./skeleton/conformance-verdict";
import { declaredAsGone } from "./declared-deletions";
import type { DistillBaselineGap, DistillBaselineObservation } from "./distill-baseline";
import type { GreenBaselineGap, GreenBaselineObservation } from "./green-baseline";
import { classifyTaskFiles, type FrozenTestFiles } from "./test-file-classification";
import type { JudgedTestFilesPassGap, TestFileGap, TestFilesPassGap, TestFilesPassObservation } from "./test-files-pass";
import type { FrozenVerificationManifest } from "./verification-manifest";
import {
  COVERED_BY_ACCEPTANCE_CONTRACT,
  parseVerificationPolicy,
  requiresNewTests,
  requiresRegression,
  verificationPolicyFromLegacy,
  type NewTestWaiverReason,
  type RegressionWaiverReason,
  type VerificationPolicy,
} from "./verification-policy";

/** Pure result used by every parser in this module. */
export type ProofParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

const ok = <T>(value: T): ProofParseResult<T> => ({ ok: true, value });
const fail = <T>(errors: readonly string[]): ProofParseResult<T> => ({ ok: false, errors: [...errors] });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseExactRecordArm<T>(
  raw: Record<string, unknown>,
  path: string,
  allowedKeys: readonly string[],
  parse: () => ProofParseResult<T>,
): ProofParseResult<T> {
  const allowed = new Set(allowedKeys);
  const surplus = Object.keys(raw).filter((key) => !allowed.has(key)).sort();
  return surplus.length === 0
    ? parse()
    : fail([`${path} contains unexpected field(s): ${surplus.join(", ")}`]);
}

/** The engine-authored requirements for one implementation task. */
export type ProofObligation =
  | Readonly<{ kind: "task-completed" }>
  | Readonly<{ kind: "regression-test-pass" }>
  | Readonly<{ kind: "new-tests" }>
  | Readonly<{ kind: "red-then-green" }>
  | Readonly<{ kind: "attempt-scope-attested" }>
  /** `mayStayUnchanged` marks a May-Change File (ADR-0174): leaving it as it was is no failure. Absent on every other artifact. */
  | Readonly<{ kind: "declared-artifact-changed"; artifact: string; mayStayUnchanged?: true }>
  | Readonly<{ kind: "declared-artifact-attested"; artifact: string }>
  | Readonly<{ kind: "behaviour-preserved" }>
  /** A tests-only attempt (ADR-0093): at least one of `testFiles` changed since
   *  the reopening the TaskGraph audits at `reopening` in `task_reopening_history`. */
  | Readonly<{ kind: "test-files-changed"; testFiles: NonEmpty<string>; reopening: number }>
  /** A Test-File Task (ADR-0144): at least one of `testFiles`, its whole kept
   *  `file_list`, changed since its first baseline. No reopening backs it: the
   *  frozen Test-File Classification of `file_list` does. */
  | Readonly<{ kind: "test-file-task-changed"; testFiles: NonEmpty<string> }>
  /** A tests-only attempt (ADR-0093): none of `implementationFiles` changed since the reopening. */
  | Readonly<{ kind: "implementation-files-unchanged"; implementationFiles: readonly string[] }>
  /** A tests-only attempt whose policy waives regression (ADR-0106): a trusted
   *  run after its last write to `testFiles` ran each of them and passed. */
  | Readonly<{ kind: "test-files-pass"; testFiles: NonEmpty<string> }>
  /** A comments-only attempt (ADR-0149): no `implementationFiles` entry changed
   *  since the Review Basis beyond its comments (a documentation file may
   *  change), for the reopening the TaskGraph audits at `reopening`. */
  | Readonly<{ kind: "implementation-changes-comment-only"; implementationFiles: NonEmpty<string>; reopening: number }>
  /** A refactor attempt (ADR-0151): at least one of `implementationFiles`
   *  changed since the reopening the TaskGraph audits at `reopening`. */
  | Readonly<{ kind: "implementation-changed"; implementationFiles: NonEmpty<string>; reopening: number }>
  /** A refactor attempt (ADR-0151): a qualifying green run of `testFiles`, over
   *  the pre-implementation bytes, before the epoch's first implementation write. */
  | Readonly<{ kind: "green-before-implementation-write"; testFiles: NonEmpty<string> }>;

type ArtifactChangedObligation = Extract<ProofObligation, { kind: "declared-artifact-changed" }>;
type ImplementationChangedObligation = Extract<ProofObligation, { kind: "implementation-changed" }>;
type GreenBeforeWriteObligation = Extract<ProofObligation, { kind: "green-before-implementation-write" }>;

type CommentOnlyObligation = Extract<ProofObligation, { kind: "implementation-changes-comment-only" }>;

type TestFilesPassObligation = Extract<ProofObligation, { kind: "test-files-pass" }>;
type TestFilesChangedObligation = Extract<ProofObligation, { kind: "test-files-changed" }>;
type TestFileTaskChangedObligation = Extract<ProofObligation, { kind: "test-file-task-changed" }>;

/**
 * Which obligation proves that a tests-only attempt's tests pass (ADR-0093,
 * ADR-0106): the regression pass its policy requires, or, under a regression
 * waiver, a passing run of the scope's own test files. The waiver takes away
 * the full suite, never the proof. One answer, read by the Proof derivation,
 * the dispatch's tests-only appendix and the brief, so the three cannot
 * disagree.
 */
export type TestsOnlyPassProof =
  | Readonly<{ kind: "regression-test-pass" }>
  | Readonly<{ kind: "test-files-pass"; waiver: RegressionWaiverReason }>;

const REGRESSION_PASS_PROOF: TestsOnlyPassProof = Object.freeze({ kind: "regression-test-pass" });

export function testsOnlyPassProof(policy: VerificationPolicy): TestsOnlyPassProof {
  if (requiresRegression(policy)) return REGRESSION_PASS_PROOF;
  // `requiresRegression` decides, as it does for every Proof; the discriminant below only reads the waiver's reason.
  const { regression } = policy;
  return regression.kind === "waived" ? Object.freeze({ kind: "test-files-pass", waiver: regression.reason }) : REGRESSION_PASS_PROOF;
}

/**
 * A tests-only reopening (ADR-0093): the reopened Task's `file_list` split by
 * the frozen Test-File Classification (at least one test file, every other
 * entry an implementation file) and `reopening`, the 0-based position of the
 * reopening's audit in `task_reopening_history`. Its Proof owes new or
 * strengthened tests in the test files and no change to the implementation
 * files, and owes no I6 order. The one value the Task's `reopen_scope`, the
 * Proof derivation and the settled Proof's record share.
 */
export type TestsOnlyScope = Readonly<{
  /** Absent: a tests-only scope is the reopen scope that records no needs (ADR-0149). */
  needs?: never;
  testFiles: NonEmpty<string>;
  implementationFiles: readonly string[];
  reopening: number;
}>;

/**
 * What a comments-only reopening's Proof is derived from (ADR-0149): the
 * reopened Task's `file_list` split by the frozen Test-File Classification
 * (at least one implementation file; test files may be none), and
 * `reopening`, the position of the reopening's audit in
 * `task_reopening_history`. Its Proof owes comment-only implementation changes
 * and passing tests, and no I6 order. The Task's `reopen_scope` carries this
 * with the Review Basis fingerprint of each implementation file.
 */
export type CommentsOnlyProofScope = Readonly<{
  implementationFiles: NonEmpty<string>;
  testFiles: readonly string[];
  reopening: number;
}>;

/**
 * What a refactor reopening's Proof is derived from (ADR-0151): the reopened
 * Task's `file_list` split by the frozen Test-File Classification, at least
 * one implementation file to change and at least one test file to show green
 * before the change, and `reopening`, the position of the reopening's audit
 * in `task_reopening_history`. Its Proof owes a changed implementation file,
 * a green baseline before the first implementation write and passing tests,
 * and no I6 order.
 */
export type RefactorProofScope = Readonly<{
  implementationFiles: NonEmpty<string>;
  testFiles: NonEmpty<string>;
  reopening: number;
}>;

/**
 * The reopen scope a Proof is derived under, tagged by its kind: tests-only
 * (ADR-0093), comments-only (ADR-0149) or refactor (ADR-0151). The stored
 * `reopen_scope` keeps its own shape; `reopenProofScope` tags it.
 */
export type ReopenProofScope =
  | (Readonly<{ kind: "tests-only" }> & TestsOnlyScope)
  | (Readonly<{ kind: "comments-only" }> & CommentsOnlyProofScope)
  | (Readonly<{ kind: "refactor" }> & RefactorProofScope);

/** A scope whose own rule replaces the declared-artifact obligations: a reopening's, or a Test-File Task's test files, the whole of its kept `file_list` (ADR-0144). */
export type ProofScope = ReopenProofScope | Readonly<{ kind: "test-file-task"; testFiles: NonEmpty<string> }>;

/**
 * A TaskGraph's I6 era, with what the era brings. `owed-if-new-tests` marks a
 * TaskGraph populated after I6 existed and carries the test-file
 * classification its manifest froze, the one the judge and the brief split a
 * Task's `file_list` by (INV-2); `not-owed` marks one populated before, which
 * is never newly obligated (FR-005). The era and its classification are one
 * value, so no reader can see an I6-era graph without a classification. Only
 * `frozenRedThenGreenEra` mints it (INV-6).
 */
export type FrozenRedThenGreenEra =
  | Readonly<{ kind: "not-owed" }>
  | Readonly<{ kind: "owed-if-new-tests"; testFiles: FrozenTestFiles }>;

/** The era alone, as obligation derivation and the State File checks take it. */
export type RedThenGreenEra = FrozenRedThenGreenEra["kind"];

const PRE_I6_ERA: FrozenRedThenGreenEra = Object.freeze({ kind: "not-owed" });

/**
 * The one I6-era test (INV-6), and the one reader of a frozen manifest's
 * `testFiles` outside `verification-manifest.ts`, which parses, freezes and
 * digests it: a TaskGraph owes I6 exactly when its frozen verification
 * manifest carries the frozen test-file classification (ADR-0025). Every
 * post-feature freeze carries it (the post-feature freezers' return type
 * requires it), so only a TaskGraph frozen before this feature, or one
 * carrying no manifest at all, reads `not-owed`. The INV-6 lint rule is the
 * backstop against a second reader. Population, the State File obligation-match
 * check and the operator validator ask per Task through `taskRedThenGreenEra`,
 * which exempts Acceptance Contract writers from this era; the scope rules and
 * the Red-Then-Green Status ask the whole duty rule, `redThenGreenOwing`;
 * revalidation takes the graph era alone through `redThenGreenEra` (see
 * `taskRedThenGreenEra` for why that is sound);
 * settlement, the stored-evidence reconcile and the brief ask through
 * `redThenGreenDuty`, which defers to a Task's frozen Proof and takes the
 * classification from here, so none of them can disagree.
 */
export function frozenRedThenGreenEra(manifest: FrozenVerificationManifest | undefined): FrozenRedThenGreenEra {
  const testFiles = manifest?.testFiles;
  return testFiles === undefined ? PRE_I6_ERA : Object.freeze({ kind: "owed-if-new-tests", testFiles });
}

/** `frozenRedThenGreenEra`'s era alone. */
export function redThenGreenEra(manifest: FrozenVerificationManifest | undefined): RedThenGreenEra {
  return frozenRedThenGreenEra(manifest).kind;
}

/**
 * What decides one Task's I6 era: the TaskGraph's era and the Tasks that
 * write an Acceptance Contract, each mapped to the first contract (in
 * contract order) it writes. Built once per graph by `redThenGreenScope` and
 * asked per Task through `writtenContract` and `taskRedThenGreenEra`.
 */
export type RedThenGreenScope = Readonly<{ era: FrozenRedThenGreenEra; contractWriters: ReadonlyMap<string, string> }>;

/**
 * The graph's scope, from its frozen manifest and its Acceptance Contracts.
 * Structural on `id` and `contractTask` alone, so this module never imports
 * the acceptance-contract model (which imports from here).
 */
export function redThenGreenScope(
  manifest: FrozenVerificationManifest | undefined,
  contracts: readonly Readonly<{ id: string; contractTask: string }>[],
): RedThenGreenScope {
  // A later Map entry overwrites an earlier one, so reversing keeps each writer's first contract.
  const writers = [...contracts].reverse().map(({ id, contractTask }) => [contractTask, id] as const);
  return Object.freeze({ era: frozenRedThenGreenEra(manifest), contractWriters: new Map(writers) });
}

/**
 * The Acceptance Contract `taskId` writes (its first, in contract order), or
 * `undefined` for a Task writing none: the one reader of `contractWriters`,
 * so the exemption and the contract Red-Then-Green Status names cannot drift.
 */
export function writtenContract(scope: RedThenGreenScope, taskId: string): string | undefined {
  return scope.contractWriters.get(taskId);
}

/**
 * One Task's I6 era: `not-owed` for an Acceptance Contract writer, the graph's
 * era for every other Task (issue 127).
 *
 * A contract Task writes the contract's frozen acceptance tests, and any types
 * file and stubs, and the contract Wave Gate requires every acceptance
 * testcase collected and FAILING. Its new tests must stay red by contract, so
 * green never happens in its attempt; a test-only contract has no
 * implementation file to write at all. The contract gate's observed RED
 * window is the writer's red evidence, and the claimants that turn the
 * testcases green owe no I6 either (FR-010's covered-by-acceptance-contract
 * waiver). The writer keeps its `new-tests` obligation.
 *
 * Population, the State File obligation-match check (`parseStoredTask`, and
 * through it the operator validator) and the proof-less pending migration ask
 * here, and `deriveProofObligations` applies the duty rule (`redThenGreenRule`)
 * to the answer. Revalidation takes the graph era alone: Acceptance Contracts
 * exist only in TaskGraphs whose population froze every Task's Proof, so a
 * Task revalidation re-derives is never a contract writer.
 */
export function taskRedThenGreenEra(scope: RedThenGreenScope, taskId: string): RedThenGreenEra {
  return eraExemption(scope, taskId) === null ? "owed-if-new-tests" : "not-owed";
}

/** Why a Task owes no red-then-green (I6), in the order `redThenGreenOwing` asks. */
export type RedThenGreenExemption =
  /** Its TaskGraph's frozen manifest carries no test-file classification. */
  | Readonly<{ kind: "predates-i6" }>
  /** It writes this Acceptance Contract (`writtenContract`): the contract gate's red window is its red evidence. */
  | Readonly<{ kind: "contract-writer"; contract: string }>
  /** Every file it declares is a test file (`testFileTaskFiles`): its Proof is the tests-only one (ADR-0144). */
  | Readonly<{ kind: "test-file-task" }>
  /** It claims a Requirement an Acceptance Contract covers: the covered-by-acceptance-contract waiver. */
  | Readonly<{ kind: "claimant" }>
  | Readonly<{ kind: "new-tests-waived"; reason: NewTestWaiverReason }>;

/** Whether one Task owes I6, and the first exemption when it does not. */
export type RedThenGreenOwing =
  | Readonly<{ kind: "owed" }>
  | Readonly<{ kind: "not-owed"; exemption: RedThenGreenExemption }>;

const OWED_RED_THEN_GREEN: RedThenGreenOwing = Object.freeze({ kind: "owed" });
const PREDATES_I6: RedThenGreenExemption = Object.freeze({ kind: "predates-i6" });
const CLAIMANT: RedThenGreenExemption = Object.freeze({ kind: "claimant" });
const TEST_FILE_TASK: RedThenGreenExemption = Object.freeze({ kind: "test-file-task" });

/** The rule's era half: the TaskGraph predates I6, or the Task writes an Acceptance Contract. */
function eraExemption(scope: RedThenGreenScope, taskId: string): RedThenGreenExemption | null {
  if (scope.era.kind === "not-owed") return PREDATES_I6;
  const contract = writtenContract(scope, taskId);
  return contract === undefined ? null : Object.freeze({ kind: "contract-writer", contract });
}

/**
 * What the Test-File Task rule reads of a Task: its id, its whole
 * `file_list`, its Declared Deletions, and the expectation its role and mode
 * give its declared artifacts (`taskArtifactExpectation`).
 */
export type TaskFileScope = Readonly<{
  id: string;
  fileList: readonly string[];
  deleted: readonly string[];
  expectation: DeclaredArtifactExpectation;
}>;

/**
 * The Test-File Task rule (ADR-0144): the test files of a Task every declared
 * file of which is a test file under its era's frozen Test-File
 * Classification, or null for any other Task. Such a Task owns no
 * implementation file, so I6's implementation write can never happen in its
 * attempt; its Proof is the tests-only one (`deriveProofObligations`), as a
 * tests-only reopening's is (ADR-0093, ADR-0106).
 *
 * Null when its declared artifacts owe anything but `changed` (a Distill
 * Task's `preserved`, an attesting Task's `attested`: each keeps the Proof of
 * its own expectation), when its era owes no I6 (a TaskGraph that predates
 * the classification, or an Acceptance Contract writer, whose acceptance
 * tests must stay red), when any entry is an implementation file (a Declared
 * Deletion of one included: removing code is writing it), or when it keeps
 * no test file (each one is a Declared Deletion). The one place this is
 * decided: the Proof derivation's input (`taskArtifactScope`) and the duty
 * rule (`redThenGreenOwing`) both ask here, so they give every Task the same
 * answer.
 */
export function testFileTaskFiles(scope: RedThenGreenScope, task: TaskFileScope): NonEmpty<string> | null {
  if (task.expectation !== "changed" || scope.era.kind === "not-owed" || writtenContract(scope, task.id) !== undefined) return null;
  const classification = classifyTaskFiles(task.fileList, scope.era.testFiles, undefined, declaredAsGone({ deleted_files: task.deleted }));
  return classification.implementationFiles.length === 0 ? nonEmpty(classification.testFiles) : null;
}

/** The rule's new-test half: a Task owes I6 only when it must write new tests. */
function newTestExemption(policy: VerificationPolicy): RedThenGreenExemption | null {
  return match(policy.newTests)
    .returnType<RedThenGreenExemption | null>()
    .with({ kind: "required" }, () => null)
    .with({ kind: "waived", reason: COVERED_BY_ACCEPTANCE_CONTRACT }, () => CLAIMANT)
    .with({ kind: "waived" }, ({ reason }) => Object.freeze({ kind: "new-tests-waived", reason }))
    .exhaustive();
}

/**
 * The one red-then-green duty rule (INV-6), over a Task's era half already
 * decided (`taskRedThenGreenEra`; the graph's era alone at revalidation): a
 * Task owes I6 exactly when that era owes it and its policy grants no
 * new-test exemption (`newTestExemption`, the one reading of the new-test
 * half). Population freezes the answer into the Task's Proof
 * (`deriveProofObligations`); `redThenGreenOwing` is the same rule asked of
 * the graph's scope, with the exemption that explains a not-owed answer. A
 * loaded Task's frozen Proof is then authoritative (`redThenGreenDuty`), and
 * the State File load refuses a Proof that disagrees with this rule.
 */
export function redThenGreenRule(era: RedThenGreenEra, policy: VerificationPolicy): boolean {
  return era === "owed-if-new-tests" && newTestExemption(policy) === null;
}

/**
 * The duty rule (`redThenGreenRule`) asked of one Task in its graph's scope,
 * with the first exemption, era half first, when the Task owes nothing: the
 * scope rules refuse a roster by it, and the Red-Then-Green Status explains a
 * not-owed duty by its exemption. Between the two halves it asks the file
 * half (ADR-0144): a Test-File Task (`testFileTaskFiles`) owes no I6. Its
 * answer is `redThenGreenRule` over `taskRedThenGreenEra` for every other
 * Task by construction: both read the era half through `eraExemption` and the
 * new-test half through `newTestExemption`. The Proof derivation applies the
 * file half through its input (`taskArtifactScope`'s `test-file-task` scope).
 */
export function redThenGreenOwing(scope: RedThenGreenScope, task: TaskFileScope, policy: VerificationPolicy): RedThenGreenOwing {
  const exemption = eraExemption(scope, task.id) ?? fileExemption(scope, task) ?? newTestExemption(policy);
  return exemption === null ? OWED_RED_THEN_GREEN : Object.freeze({ kind: "not-owed", exemption });
}

/** The rule's file half: a Test-File Task owes the tests-only Proof, never I6 (ADR-0144). */
const fileExemption = (scope: RedThenGreenScope, task: TaskFileScope): RedThenGreenExemption | null =>
  testFileTaskFiles(scope, task) === null ? null : TEST_FILE_TASK;

/** Which byte comparison each declared artifact owes.
 *
 * `changed` is the default: the dispatched child itself moves the bytes.
 * `attested` inverts the comparison for a Task whose work predates the
 * attempt: the child must leave the declared bytes EXACTLY as the attempt
 * baseline captured them, and a write is a failure, not a proof.
 * `preserved` is a Distill Task's (ADR-0068): the child may change the
 * declared bytes or leave them alone, and owes one `behaviour-preserved`
 * obligation over the whole scope instead of one obligation per artifact.
 */
export const DECLARED_ARTIFACT_EXPECTATIONS = ["changed", "attested", "preserved"] as const;
export type DeclaredArtifactExpectation = (typeof DECLARED_ARTIFACT_EXPECTATIONS)[number];

const isDeclaredArtifactExpectation = (value: unknown): value is DeclaredArtifactExpectation =>
  DECLARED_ARTIFACT_EXPECTATIONS.some((expectation) => expectation === value);

/**
 * What the declared artifacts owe: one `DeclaredArtifactExpectation`, or a
 * `ProofScope` whose own rule replaces it, exactly one of the two. Neither may
 * be left out, so no derivation can drop a Task's scope by omission.
 * `taskArtifactScope` is the one reader of a Task that builds it.
 */
export type ArtifactScopeInput =
  /** `mayChange`: the May-Change Files among the declared artifacts (ADR-0174). Only the `changed` expectation has any. */
  | Readonly<{ declaredArtifactExpectation: "changed"; mayChange?: readonly string[]; proofScope?: never }>
  | Readonly<{ declaredArtifactExpectation: Exclude<DeclaredArtifactExpectation, "changed">; mayChange?: never; proofScope?: never }>
  | Readonly<{ declaredArtifactExpectation?: never; mayChange?: never; proofScope: ProofScope }>;

/**
 * Small decomposition-owned input from which obligations are deterministically
 * derived. `redThenGreen` is the TaskGraph's I6 era, from `redThenGreenEra`;
 * absent reads as `not-owed`, exactly what every caller derived before I6.
 */
export type ProofObligationInput = ArtifactScopeInput & (
  | Readonly<{
      verificationPolicy: VerificationPolicy;
      newTestsRequired?: never;
      declaredArtifacts: readonly string[];
      redThenGreen?: RedThenGreenEra;
    }>
  | Readonly<{
      verificationPolicy?: never;
      /** Compatibility input for callers not yet holding a Task policy. */
      newTestsRequired: boolean;
      declaredArtifacts: readonly string[];
      redThenGreen?: RedThenGreenEra;
    }>
);

/**
 * Where an untrusted regression verdict came from.
 *
 * `pi-structured` is the ONE provenance the Pi structured-evidence policy may
 * upgrade into a satisfied obligation, and it is a field rather than a
 * convention on `label` because `label` is free operator-facing text: a
 * `pi-structured:` prefix on it was a trust decision any producer could obtain
 * by spelling a string, and no reader could tell a real structured verdict from
 * a transcript-regex one that happened to be labelled that way. Everything else
 * is `unverified`, which is also what an older record with no provenance reads
 * as — absent evidence never upgrades.
 */
export type UntrustedTestProvenance = "pi-structured" | "unverified";

export type ProofTestResult =
  | { readonly verdict: "trusted-pass" }
  | { readonly verdict: "trusted-fail" }
  | {
      readonly verdict: "untrusted";
      readonly passed: boolean;
      readonly label: string;
      readonly provenance: UntrustedTestProvenance;
    };

/**
 * What the shell observed of the attempt's bytes. Either the paths that
 * differ, or (ADR-0068) that it wrote a Distill Task's snapshot back first:
 * `restoredAfter` names the failures the attempt's own bytes would have
 * settled with, and a restored scope has no changed path, so the two cannot
 * be observed together.
 */
export type ObservedArtifactChanges =
  | Readonly<{ filesModified: readonly string[]; restoredAfter?: undefined }>
  | Readonly<{ filesModified: readonly []; restoredAfter: NonEmpty<string> }>;

/** Observations collected by the imperative shell and consumed by this pure core. */
export type ObservedProofEvidence = ObservedProofFacts & ObservedArtifactChanges;

/** Every observation but the byte delta (`ObservedArtifactChanges`). */
export interface ObservedProofFacts {
  readonly taskCompleted: boolean;
  readonly testResult?: ProofTestResult;
  readonly newTestsWritten?: boolean;
  readonly newTestEvidence?: string;
  /**
   * The I6 judgment over the attempt epoch's ledger. Absent when no ledger
   * observation reached proof (the stored-evidence reconcile with nothing to
   * carry forward): a `red-then-green` obligation then fails as
   * `ledger-unavailable`.
   */
  readonly redThenGreen?: RedThenGreenObservation;
  /**
   * The test-files-pass judgment over the attempt epoch's ledger (ADR-0106),
   * present when the Task's Proof owes `test-files-pass` and the settlement
   * shell judged its ledger. Absent, that obligation fails as
   * `ledger-unavailable`.
   */
  readonly testFilesPass?: TestFilesPassObservation;
  /**
   * The green-baseline judgment over the attempt epoch's ledger (ADR-0151),
   * present when the Task's Proof owes `green-before-implementation-write`
   * and the settlement shell judged its ledger. Absent, that obligation fails
   * as `ledger-unavailable`.
   */
  readonly greenBaseline?: GreenBaselineObservation;
  /**
   * The distill-baseline judgment over the attempt epoch's ledger (ADR-0177),
   * present when the Task is a Distill Task and the settlement shell judged
   * its ledger. Absent, `behaviour-preserved` fails as `ledger-unavailable`.
   */
  readonly distillBaseline?: DistillBaselineObservation;
  /**
   * What the settlement shell observed of the Task against the Acceptance
   * Contracts. Required: both settlement paths (the exact settlement and
   * reconcile) decide it through one call to `observeContractTask`, so no path
   * can skip the contract check by omission.
   */
  readonly contractTask: ContractTaskObservation;
  /**
   * What full-tier lint says of the files the Task changed (ADR-0164).
   * Required, so no settlement path can skip it by omission.
   */
  readonly changedFileLint: ChangedFileLint;
}

/** One frozen path of a contract the settling Task writes, present as a regular file. */
export type FreezeHeldArtifact = Readonly<{ artifact: string; contract: string }>;

/**
 * One settlement's observation of a Task against the Acceptance Contracts,
 * made in one read of the repository:
 * - `conformance` (AD-5): `not-owed`, or every violation of the Task's
 *   in-scope files by artifact;
 * - `heldForFreeze` (ADR-0104): the frozen paths of the contracts this Task
 *   writes that hold a regular file. A contract writer re-freezing a revised
 *   contract may leave such a file byte-identical; its
 *   `declared-artifact-changed` obligation is then satisfied as held for the
 *   freeze, whose own check, not this Proof, judges the bytes.
 */
export type ContractTaskObservation = Readonly<{
  conformance: ContractConformance;
  heldForFreeze: readonly FreezeHeldArtifact[];
}>;

/** What the observer yields for a Task that owes no conformance and writes no contract. */
export const NO_CONTRACT_TASK_OBSERVATION: ContractTaskObservation = Object.freeze({
  conformance: CONFORMANCE_NOT_OWED,
  heldForFreeze: Object.freeze([]),
});

/**
 * The default admits only ledger-trusted regression passes. Pi may explicitly
 * select the structured-evidence policy at its boundary. That policy does not
 * relabel the source as ledger evidence: the resulting ProofEvidence retains
 * `provenance: "pi-structured"` and the original untrusted label.
 */
export type ProofEvaluationPolicy = Readonly<{
  untrustedPass: "reject" | "accept-pi-structured";
}>;

export const TRUSTED_LEDGER_ONLY_POLICY: ProofEvaluationPolicy = Object.freeze({
  untrustedPass: "reject",
});
export const PI_STRUCTURED_EVIDENCE_POLICY: ProofEvaluationPolicy = Object.freeze({
  untrustedPass: "accept-pi-structured",
});

/** Expected insufficiencies are values, never exceptions. */
export type ProofFailure =
  | Readonly<{ kind: "task-not-completed" }>
  /** The Task completed, and files it changed fail full-tier lint (ADR-0164). */
  | (Readonly<{ kind: "changed-files-fail-lint" }> & LintFailure)
  | Readonly<{ kind: "test-result-missing" }>
  | Readonly<{ kind: "regression-tests-failed"; provenance: "ledger" }>
  | Readonly<{ kind: "untrusted-regression-tests-failed"; label: string }>
  | Readonly<{ kind: "untrusted-regression-pass"; label: string }>
  | Readonly<{ kind: "new-tests-not-observed" }>
  | Readonly<{ kind: "red-then-green-unproven"; gap: RedThenGreenGap }>
  | Readonly<{ kind: "attempt-scope-drifted" }>
  | Readonly<{ kind: "declared-artifact-not-changed"; artifact: string }>
  | Readonly<{ kind: "declared-artifact-contract-violated"; artifact: string; violations: NonEmpty<ConformanceViolation> }>
  | Readonly<{ kind: "declared-artifact-drifted"; artifact: string }>
  | Readonly<{ kind: "test-files-not-changed" }>
  | Readonly<{ kind: "implementation-files-changed"; artifacts: NonEmpty<string> }>
  /** No trusted run after the last test-file write passed the scope's test files (ADR-0106). */
  | Readonly<{ kind: "test-files-pass-unproven"; gap: TestFilesPassGap }>
  /** Implementation files that changed since the Review Basis beyond their comments (ADR-0149). */
  | Readonly<{ kind: "implementation-changes-beyond-comments"; artifacts: NonEmpty<string> }>
  /** No scope implementation file changed since the refactor reopening (ADR-0151). */
  | Readonly<{ kind: "implementation-not-changed" }>
  /** No qualifying green over the pre-implementation bytes preceded the first implementation write (ADR-0151). */
  | Readonly<{ kind: "green-baseline-unproven"; gap: GreenBaselineGap }>
  /** The tests failed over the code a distill pass started from, or its retry never ran them again (ADR-0177). */
  | Readonly<{ kind: "distill-baseline-unproven"; gap: DistillBaselineGap }>;

/** The base ProofFailure kinds whose minted `proof:` labels mark a retry
 *  receipt as terminal attestation drift. `satisfies` binds each entry to a
 *  real ProofFailure kind, so a rename in the union fails here instead of
 *  silently disconnecting the matchers below. */
const ATTESTATION_DRIFT_BASE_KINDS = Object.freeze([
  "attempt-scope-drifted",
  "declared-artifact-drifted",
] as const satisfies readonly ProofFailure["kind"][]);

/** The `proof:`-prefixed failure kinds implementation-completion's
 *  `proofFailureKind` mints and every attestation-drift matcher consumes.
 *  One membership list: the attestation lineage walk and the escalation
 *  message selector cannot disagree about what counts as drift. Both kinds
 *  co-occur by construction — any declared-artifact write makes the
 *  attempt-scope delta non-empty — but that invariant is now code, not
 *  folklore. */
export type AttestationDriftFailureKind = Extract<
  `proof:${ProofFailure["kind"]}`,
  `proof:${(typeof ATTESTATION_DRIFT_BASE_KINDS)[number]}`
>;

const ATTESTATION_DRIFT_FAILURE_KINDS: NonEmpty<AttestationDriftFailureKind> = mapNonEmpty(
  ATTESTATION_DRIFT_BASE_KINDS,
  (kind) => `proof:${kind}` as AttestationDriftFailureKind,
);

export const isAttestationDriftFailureKind = (kind: string): kind is AttestationDriftFailureKind =>
  (ATTESTATION_DRIFT_FAILURE_KINDS as readonly string[]).includes(kind);

type ContractViolatedFailure = Extract<ProofFailure, { kind: "declared-artifact-contract-violated" }>;

/** The label every contract-violated receipt failure kind starts with; the
 *  canonical JSON body of {@link ContractViolatedReceiptEntry} follows it. */
export const CONTRACT_VIOLATED_FAILURE_KIND_PREFIX =
  "proof:declared-artifact-contract-violated " as const satisfies `proof:${ContractViolatedFailure["kind"]} `;

/**
 * What a settlement receipt keeps of one contract-violated failure (FR-021):
 * the artifact, the longest prefix of its violations that fits the receipt's
 * failure-kind bound, and how many it leaves out. `shown.length + omitted` is
 * the failure's violation count, at least one; the stored Proof keeps them all.
 */
export type ContractViolatedReceiptEntry = Readonly<{
  artifact: string;
  shown: readonly ConformanceViolation[];
  omitted: number;
}>;

const encodeContractViolated = (artifact: string, shown: readonly ConformanceViolation[], omitted: number): string =>
  `${CONTRACT_VIOLATED_FAILURE_KIND_PREFIX}${JSON.stringify({
    artifact,
    omitted,
    violations: shown.map(({ subject, reason, remedy }) => ({ subject, reason, remedy })),
  })}`;

/**
 * The receipt failure kind of one contract-violated failure, at most
 * `maxLength` characters: every violation that fits, in judge order, and the
 * count of the rest. Only an artifact path longer than the bound itself
 * yields a kind cut short, which {@link parseContractViolatedFailureKind}
 * then refuses rather than misreads.
 */
export function contractViolatedFailureKind(failure: ContractViolatedFailure, maxLength: number): string {
  const total = failure.violations.length;
  let shown = total;
  let kind = encodeContractViolated(failure.artifact, failure.violations, 0);
  while (shown > 0 && kind.length > maxLength) {
    shown -= 1;
    kind = encodeContractViolated(failure.artifact, failure.violations.slice(0, shown), total - shown);
  }
  return kind.slice(0, maxLength);
}

/** Parse a receipt failure kind minted by {@link contractViolatedFailureKind}. */
export function parseContractViolatedFailureKind(kind: string): ProofParseResult<ContractViolatedReceiptEntry> {
  const path = "contract-violated failure kind";
  if (!kind.startsWith(CONTRACT_VIOLATED_FAILURE_KIND_PREFIX)) {
    return fail([`${path} must start with ${CONTRACT_VIOLATED_FAILURE_KIND_PREFIX.trim()}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(kind.slice(CONTRACT_VIOLATED_FAILURE_KIND_PREFIX.length));
  } catch (cause) {
    return fail([`${path} body is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`]);
  }
  if (!isRecord(raw)) return fail([`${path} body must be an object`]);
  return parseExactRecordArm<ContractViolatedReceiptEntry>(raw, path, ["artifact", "omitted", "violations"], () => {
    const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
    const omitted = raw.omitted;
    const omittedValid = typeof omitted === "number" && Number.isSafeInteger(omitted) && omitted >= 0;
    const shown = Array.isArray(raw.violations)
      ? raw.violations.map((value: unknown, index) => parseConformanceViolation(value, `${path}.violations[${index}]`))
      : null;
    const errors = [
      ...(artifact.ok ? [] : artifact.errors),
      ...(omittedValid ? [] : [`${path}.omitted must be a non-negative integer`]),
      ...(shown === null ? [`${path}.violations must be an array`] : shown.flatMap((result) => (result.ok ? [] : result.errors))),
    ];
    if (errors.length > 0 || !artifact.ok || !omittedValid || shown === null) return fail(errors);
    const violations = Object.freeze(shown.flatMap((result) => (result.ok ? [result.value] : [])));
    return violations.length + omitted === 0
      ? fail([`${path} must account for at least one violation`])
      : ok(Object.freeze({ artifact: artifact.value, shown: violations, omitted }));
  });
}

/** Evidence remains explicit about where a pass came from. */
export type ProofEvidence =
  | Readonly<{ kind: "task-completed" }>
  | Readonly<{
      kind: "regression-test-pass";
      provenance: "evidence-ledger";
      verdict: "trusted-pass";
    }>
  | Readonly<{
      kind: "regression-test-pass";
      provenance: "pi-structured";
      verdict: "untrusted-pass";
      label: string;
    }>
  | Readonly<{ kind: "new-tests"; detail: string | null }>
  | Readonly<{ kind: "red-then-green"; red: RunRef; implementationWrite: string; green: RunRef }>
  | Readonly<{ kind: "attempt-scope-attested" }>
  /** The artifact's bytes changed, or, with `basis`, it was left byte-identical
   *  for a reason the basis names: a frozen path of a contract the Task writes
   *  (ADR-0104), a member of a coupled file set another declared member of
   *  which changed (ADR-0137), or a May-Change File (ADR-0174). Every record written before ADR-0104 carries no
   *  `basis`. */
  | Readonly<{ kind: "declared-artifact-changed"; artifact: string; basis?: DeclaredArtifactChangedBasis }>
  | Readonly<{ kind: "declared-artifact-attested"; artifact: string }>
  | Readonly<{ kind: "behaviour-preserved"; basis: BehaviourPreservedBasis }>
  /** The declared test files that changed since the reopening, in obligation order. */
  | Readonly<{ kind: "test-files-changed"; changed: NonEmpty<string> }>
  /** A Test-File Task's test files that changed since its first baseline, in obligation order (ADR-0144). */
  | Readonly<{ kind: "test-file-task-changed"; changed: NonEmpty<string> }>
  | Readonly<{ kind: "implementation-files-unchanged" }>
  /** The first passing run after the epoch's last write to a scope test file,
   *  and that file, or null when the epoch wrote none (ADR-0106). */
  | Readonly<{ kind: "test-files-pass"; run: RunRef; lastTestWrite: string | null }>
  /** No implementation file changed beyond its comments since the Review Basis (ADR-0149). */
  | Readonly<{ kind: "implementation-changes-comment-only" }>
  /** The scope implementation files that changed since the refactor reopening, in obligation order (ADR-0151). */
  | Readonly<{ kind: "implementation-changed"; changed: NonEmpty<string> }>
  /** The first qualifying green before the epoch's first implementation write, and that write (ADR-0151). */
  | Readonly<{ kind: "green-before-implementation-write"; green: RunRef; implementationWrite: string }>;

/**
 * Why a Distill Task's attempt is known to have preserved behaviour
 * (ADR-0068). `unchanged`: it left every scope path as its attempt baseline
 * captured it. `restored`: it changed them, could not prove the change, and
 * the engine wrote the snapshot back; `after` keeps what it would have
 * failed with. `tests-passed`: it changed them and the regression verdict is
 * a pass the evaluation policy admits, with the provenance that pass had.
 */
export type BehaviourPreservedBasis =
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "restored"; after: NonEmpty<string> }>
  | Readonly<{ kind: "tests-passed"; provenance: "evidence-ledger" | "pi-structured" }>;

/**
 * Why an unchanged declared artifact still satisfies `declared-artifact-changed`
 * (ADR-0104): it is a frozen path of `contract`, which the settling Task
 * writes, and it was present as a regular file at settlement. The contract's
 * Acceptance Freeze judges its bytes; this Proof does not.
 */
export type FreezeHoldBasis = Readonly<{ kind: "held-for-freeze"; contract: string }>;

/**
 * Why an unchanged declared artifact still satisfies `declared-artifact-changed`
 * (ADR-0137): it is a member of a coupled file set (ADR-0082), and `changed`,
 * another member of the same set that the Task also declares, changed. The
 * coupling puts the whole set on one Task; it owes a change to the set, not to
 * each member, so a script-only `package.json` edit may leave its lockfile
 * byte-identical.
 */
export type CoupledSetChangeBasis = Readonly<{ kind: "coupled-set-changed"; changed: string }>;

/**
 * Why an unchanged declared artifact still satisfies `declared-artifact-changed`
 * (ADR-0174): its obligation marks it a May-Change File, one the Task may
 * write but owes no change to.
 */
export type MayChangeBasis = Readonly<{ kind: "may-stay-unchanged" }>;

/** Every reason an unchanged declared artifact is still satisfied. */
export type DeclaredArtifactChangedBasis = FreezeHoldBasis | CoupledSetChangeBasis | MayChangeBasis;

export type PendingProofResult = Readonly<{
  state: "pending";
  obligation: ProofObligation;
}>;

export type EvaluatedProofResult =
  | Readonly<{
      state: "failed";
      obligation: ProofObligation;
      failure: ProofFailure;
    }>
  | Readonly<{
      state: "satisfied";
      obligation: ProofObligation;
      evidence: ProofEvidence;
    }>;

export type ProofObligationResult = PendingProofResult | EvaluatedProofResult;

/**
 * Immutable proof aggregate. `results` is deliberately present on every arm:
 * each obligation has exactly one result, in obligation order. Parsers re-prove
 * that correspondence whenever the aggregate comes back from unknown JSON.
 */
export type TaskProof =
  | Readonly<{
      state: "pending";
      obligations: NonEmpty<ProofObligation>;
      results: NonEmpty<PendingProofResult>;
    }>
  | Readonly<{
      state: "failed";
      obligations: NonEmpty<ProofObligation>;
      results: NonEmpty<EvaluatedProofResult>;
      failures: NonEmpty<ProofFailure>;
    }>
  | Readonly<{
      state: "satisfied";
      obligations: NonEmpty<ProofObligation>;
      results: NonEmpty<Extract<EvaluatedProofResult, { state: "satisfied" }>>;
      evidence: NonEmpty<ProofEvidence>;
    }>;

export type PendingTaskProof = Extract<TaskProof, { state: "pending" }>;
export type FailedTaskProof = Extract<TaskProof, { state: "failed" }>;
export type SatisfiedTaskProof = Extract<TaskProof, { state: "satisfied" }>;

const obligationKey = (obligation: ProofObligation): string =>
  obligation.kind === "declared-artifact-changed" || obligation.kind === "declared-artifact-attested"
    ? `${obligation.kind}:${obligation.artifact}`
    : obligation.kind;

const freezeObligation = (obligation: ProofObligation): ProofObligation => Object.freeze({ ...obligation });
const normalizedPaths = (paths: readonly string[]): readonly string[] =>
  Object.freeze([...new Set(paths.map((path) => path.trim()).filter(Boolean))]);

/**
 * Completion is always observed. Verification Policy derives regression and
 * new-test obligations independently; either requirement may be explicitly waived.
 *
 * A tests-only scope (ADR-0093) replaces the new-test, I6 and declared-artifact
 * obligations with its two: a test file changed and no implementation file
 * changed since the reopening. Its passing-tests proof is
 * `testsOnlyPassProof`'s: `regression-test-pass` when the policy requires
 * regression, `test-files-pass` over the scope's test files when it waives it
 * (ADR-0106), never both.
 */
export function deriveProofObligations(input: ProofObligationInput): NonEmpty<ProofObligation> {
  const artifacts = normalizedPaths(input.declaredArtifacts);
  const policy = input.verificationPolicy ?? verificationPolicyFromLegacy(input.newTestsRequired);
  if (input.proofScope !== undefined) return proofScopeObligations(input.proofScope, policy);
  const expectation = input.declaredArtifactExpectation;
  const tail: ProofObligation[] = [
    ...(requiresRegression(policy) ? [REGRESSION_OBLIGATION] : []),
    ...(requiresNewTests(policy)
      ? [Object.freeze({ kind: "new-tests" as const })]
      : []),
    // The duty rule (`redThenGreenRule`): `input.redThenGreen` is the Task's era half, already decided.
    ...(input.redThenGreen !== undefined && redThenGreenRule(input.redThenGreen, policy)
      ? [Object.freeze({ kind: "red-then-green" as const })]
      : []),
    ...scopeObligations(expectation, artifacts, normalizedPaths(input.mayChange ?? [])),
  ];
  return nonEmptyOf(Object.freeze({ kind: "task-completed" }), ...tail);
}

/** The Proof each scope owes in place of the declared-artifact obligations. */
function proofScopeObligations(scope: ProofScope, policy: VerificationPolicy): NonEmpty<ProofObligation> {
  switch (scope.kind) {
    case "tests-only":
      return testsOnlyObligations(scope, policy);
    case "comments-only":
      return commentsOnlyObligations(scope, policy);
    case "refactor":
      return refactorObligations(scope, policy);
    case "test-file-task":
      return testFileTaskObligations(scope.testFiles, policy);
    default:
      return assertNever(scope);
  }
}

/** A tests-only scope's Proof: completion, its passing-tests proof, then its two scope obligations. */
function testsOnlyObligations(scope: TestsOnlyScope, policy: VerificationPolicy): NonEmpty<ProofObligation> {
  const testFiles = mapNonEmpty(scope.testFiles, (file) => file);
  return nonEmptyOf<ProofObligation>(
    Object.freeze({ kind: "task-completed" }),
    testsPassObligation(testFiles, policy),
    Object.freeze({ kind: "test-files-changed", testFiles, reopening: scope.reopening }),
    Object.freeze({ kind: "implementation-files-unchanged", implementationFiles: Object.freeze([...scope.implementationFiles]) }),
  );
}

/**
 * A comments-only scope's Proof (ADR-0149): completion, the tests-only
 * passing-tests proof, then `implementation-changes-comment-only`. It owes no
 * new tests and no I6 order: a comment edit changes no behaviour, so no run
 * could be red before it. Under a regression waiver the passing-tests proof
 * runs the scope's test files, so a scope without one under a waiver cannot
 * be derived: Task Reopening and the State File refuse it first.
 */
function commentsOnlyObligations(scope: CommentsOnlyProofScope, policy: VerificationPolicy): NonEmpty<ProofObligation> {
  const comments: ProofObligation = Object.freeze({
    kind: "implementation-changes-comment-only",
    implementationFiles: mapNonEmpty(scope.implementationFiles, (file) => file),
    reopening: scope.reopening,
  });
  if (requiresRegression(policy)) return nonEmptyOf<ProofObligation>(Object.freeze({ kind: "task-completed" }), REGRESSION_OBLIGATION, comments);
  const testFiles = nonEmpty([...scope.testFiles]);
  if (testFiles === null) throw new Error("invariant: a comments-only scope under a regression waiver names a test file to run");
  return nonEmptyOf<ProofObligation>(Object.freeze({ kind: "task-completed" }), testsPassObligation(testFiles, policy), comments);
}

/**
 * A refactor scope's Proof (ADR-0151): completion, the tests-only
 * passing-tests proof, a changed implementation file, and a green baseline
 * before the first implementation write. It owes no new tests and no I6
 * order: a behaviour-preserving change has no red to show, and the green
 * before it is what tells it from a fix.
 */
function refactorObligations(scope: RefactorProofScope, policy: VerificationPolicy): NonEmpty<ProofObligation> {
  const testFiles = mapNonEmpty(scope.testFiles, (file) => file);
  return nonEmptyOf<ProofObligation>(
    Object.freeze({ kind: "task-completed" }),
    testsPassObligation(testFiles, policy),
    Object.freeze({ kind: "implementation-changed", implementationFiles: mapNonEmpty(scope.implementationFiles, (file) => file), reopening: scope.reopening }),
    Object.freeze({ kind: "green-before-implementation-write", testFiles }),
  );
}

/**
 * Whether a comments-only scope can be derived under `policy`: it has a test
 * file to run whenever the policy waives regression (ADR-0106, ADR-0149).
 */
export const commentsOnlyScopeRunsTests = (scope: Pick<CommentsOnlyProofScope, "testFiles">, policy: VerificationPolicy): boolean =>
  requiresRegression(policy) || scope.testFiles.length > 0;

/**
 * A Test-File Task's Proof (ADR-0144): completion, the tests-only
 * passing-tests proof, and a changed test file. It owes no
 * `implementation-files-unchanged`: it declares no implementation file, and a
 * write to any file outside its `file_list` already fails the attempt as a
 * byte-scope violation.
 */
function testFileTaskObligations(files: NonEmpty<string>, policy: VerificationPolicy): NonEmpty<ProofObligation> {
  const testFiles = mapNonEmpty(files, (file) => file);
  return nonEmptyOf<ProofObligation>(
    Object.freeze({ kind: "task-completed" }),
    testsPassObligation(testFiles, policy),
    Object.freeze({ kind: "test-file-task-changed", testFiles }),
  );
}

/** The obligation that proves a tests-only Proof's tests pass, as `testsOnlyPassProof` decides it. */
function testsPassObligation(testFiles: NonEmpty<string>, policy: VerificationPolicy): ProofObligation {
  return testsOnlyPassProof(policy).kind === "regression-test-pass"
    ? REGRESSION_OBLIGATION
    : Object.freeze({ kind: "test-files-pass", testFiles });
}

/** The mark is left out, not false, when there is none, so earlier records stay byte-identical. */
const artifactChangedObligation = (artifact: string, mayStayUnchanged: boolean): ArtifactChangedObligation =>
  Object.freeze({ kind: "declared-artifact-changed", artifact, ...(mayStayUnchanged ? { mayStayUnchanged } : {}) });

/** The obligations the declared artifacts owe under one expectation, in artifact order; `mayChange` marks those that may stay as they were (ADR-0174). */
function scopeObligations(
  expectation: DeclaredArtifactExpectation,
  artifacts: readonly string[],
  mayChange: readonly string[],
): readonly ProofObligation[] {
  switch (expectation) {
    case "changed":
      return artifacts.map((artifact) => artifactChangedObligation(artifact, mayChange.includes(artifact)));
    case "attested":
      return [
        Object.freeze({ kind: "attempt-scope-attested" as const }),
        ...artifacts.map((artifact) => Object.freeze({ kind: "declared-artifact-attested" as const, artifact })),
      ];
    case "preserved":
      return [Object.freeze({ kind: "behaviour-preserved" as const })];
    default: {
      const unreachable: never = expectation;
      return unreachable;
    }
  }
}

/** Derive the initial aggregate; no observation has been interpreted yet. */
export function derivePendingTaskProof(input: ProofObligationInput): PendingTaskProof {
  const obligations = deriveProofObligations(input);
  const results = mapNonEmpty(obligations, (obligation): PendingProofResult =>
    Object.freeze({ state: "pending", obligation }),
  );
  return Object.freeze({ state: "pending", obligations, results });
}

/** A regression verdict: its failure, or the pass with the provenance it had. */
type EvaluatedRegression =
  | Extract<EvaluatedProofResult, { state: "failed" }>
  | Readonly<{
      state: "satisfied";
      obligation: ProofObligation;
      evidence: Extract<ProofEvidence, { kind: "regression-test-pass" }>;
    }>;

const evaluateRegression = (
  obligation: Extract<ProofObligation, { kind: "regression-test-pass" }>,
  result: ProofTestResult | undefined,
  policy: ProofEvaluationPolicy,
): EvaluatedRegression => {
  if (result === undefined) {
    return Object.freeze({
      state: "failed",
      obligation,
      failure: Object.freeze({ kind: "test-result-missing" }),
    });
  }
  if (result.verdict === "trusted-pass") {
    return Object.freeze({
      state: "satisfied",
      obligation,
      evidence: Object.freeze({
        kind: "regression-test-pass",
        provenance: "evidence-ledger",
        verdict: "trusted-pass",
      }),
    });
  }
  if (result.verdict === "trusted-fail") {
    return Object.freeze({
      state: "failed",
      obligation,
      failure: Object.freeze({ kind: "regression-tests-failed", provenance: "ledger" }),
    });
  }
  if (!result.passed) {
    return Object.freeze({
      state: "failed",
      obligation,
      failure: Object.freeze({ kind: "untrusted-regression-tests-failed", label: result.label }),
    });
  }
  if (policy.untrustedPass === "accept-pi-structured" && result.provenance === "pi-structured") {
    return Object.freeze({
      state: "satisfied",
      obligation,
      evidence: Object.freeze({
        kind: "regression-test-pass",
        provenance: "pi-structured",
        verdict: "untrusted-pass",
        label: result.label,
      }),
    });
  }
  return Object.freeze({
    state: "failed",
    obligation,
    failure: Object.freeze({ kind: "untrusted-regression-pass", label: result.label }),
  });
};

const LEDGER_UNAVAILABLE: RedThenGreenObservation = Object.freeze({
  kind: "unproven",
  gap: Object.freeze({ kind: "ledger-unavailable" }),
});

const evaluateRedThenGreen = (
  obligation: Extract<ProofObligation, { kind: "red-then-green" }>,
  observation: RedThenGreenObservation = LEDGER_UNAVAILABLE,
): EvaluatedProofResult =>
  observation.kind === "shown"
    ? Object.freeze({
        state: "satisfied",
        obligation,
        evidence: Object.freeze({
          kind: "red-then-green",
          red: observation.red,
          implementationWrite: observation.implementationWrite,
          green: observation.green,
        }),
      })
    : Object.freeze({
        state: "failed",
        obligation,
        failure: Object.freeze({ kind: "red-then-green-unproven", gap: observation.gap }),
      });

/** The observed changed paths as one list of paths; a restored scope's is empty. */
const changedPaths = (observed: ObservedProofEvidence): readonly string[] => observed.filesModified;

/** The violations the conformance judgment found in one artifact, or none. */
const violationsOf = (conformance: ContractConformance, artifact: string): NonEmpty<ConformanceViolation> | undefined =>
  conformance.kind === "judged" ? conformance.violations.get(artifact) : undefined;

/** The contract that holds `artifact` for its freeze, or undefined; matched by the plan-path rule `contractWriterTask` uses. */
const holdingContract = (observed: ObservedProofEvidence, artifact: string): string | undefined =>
  observed.contractTask.heldForFreeze.find((held) => samePlanPath(held.artifact, artifact))?.contract;

/**
 * Unchanged, the basis that still satisfies the obligation's artifact: a
 * freeze hold first (ADR-0104), then the first of `declared` that is another
 * member of its coupled file set and changed (ADR-0137), then the
 * obligation's own mark that it may stay as it was (ADR-0174).
 */
const unchangedBasis = (
  observed: ObservedProofEvidence,
  { artifact, mayStayUnchanged }: ArtifactChangedObligation,
  declared: readonly string[],
): DeclaredArtifactChangedBasis | undefined => {
  const contract = holdingContract(observed, artifact);
  if (contract !== undefined) return Object.freeze({ kind: "held-for-freeze", contract });
  const changed = declared.find((member) => coupledWith(artifact, member) && changedPaths(observed).includes(member));
  if (changed !== undefined) return Object.freeze({ kind: "coupled-set-changed", changed });
  return mayStayUnchanged === true ? Object.freeze({ kind: "may-stay-unchanged" }) : undefined;
};

/**
 * The `declared-artifact-changed` arm (AD-5): a contract violation is
 * reported ahead of the changed test, so an untouched engine skeleton is
 * refused as `still unimplemented` rather than as `not-changed`. Then the
 * artifact is satisfied when it changed (engine bytes were already
 * subtracted from `filesModified`, FR-012), or, unchanged, when it is a
 * frozen path its contract writer holds for the freeze (ADR-0104), a
 * member of a coupled file set another member of which, among `declared`
 * (the artifact of every such obligation), changed (ADR-0137), or a
 * May-Change File (ADR-0174).
 */
const evaluateDeclaredArtifactChanged = (
  obligation: ArtifactChangedObligation,
  observed: ObservedProofEvidence,
  declared: readonly string[],
): EvaluatedProofResult => {
  const { artifact } = obligation;
  const violations = violationsOf(observed.contractTask.conformance, artifact);
  if (violations !== undefined) {
    return Object.freeze({
      state: "failed",
      obligation,
      failure: Object.freeze({
        kind: "declared-artifact-contract-violated",
        artifact,
        violations: mapNonEmpty(violations, (violation) => Object.freeze({ ...violation })),
      }),
    });
  }
  if (changedPaths(observed).includes(artifact)) {
    return Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "declared-artifact-changed", artifact }) });
  }
  const basis = unchangedBasis(observed, obligation, declared);
  return basis === undefined
    ? Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "declared-artifact-not-changed", artifact }) })
    : Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "declared-artifact-changed", artifact, basis }) });
};

/** The artifacts of a Proof's `declared-artifact-changed` obligations, in order: what a coupled member may be rescued by when it changed (ADR-0137). */
const declaredChangedArtifacts = (obligations: readonly ProofObligation[]): readonly string[] =>
  Object.freeze(obligations.flatMap((obligation) => obligation.kind === "declared-artifact-changed" ? [obligation.artifact] : []));

const REGRESSION_OBLIGATION = Object.freeze({ kind: "regression-test-pass" as const });

/** Why the judgment of the starting code refuses a distill pass, or null when it does not (ADR-0177). No judgment at all is a refusal. */
const distillBaselineGapOf = (observation: DistillBaselineObservation | undefined): DistillBaselineGap | null => {
  if (observation === undefined) return Object.freeze({ kind: "ledger-unavailable" });
  return observation.kind === "unproven" ? observation.gap : null;
};

/**
 * The `behaviour-preserved` arm (ADR-0068). The code the pass started from is
 * judged first (ADR-0177): over a red baseline no later basis counts.
 * Otherwise, an attempt that left the scope as
 * its baseline captured it preserved behaviour trivially, whether it never
 * wrote or the engine restored it. One that changed the scope owes what an
 * implementation attempt owes for the same bytes: no contract violation in a
 * changed path, then a regression pass the policy admits. It fails with those
 * obligations' own failures, so a reader meets no second vocabulary.
 */
const evaluateBehaviourPreserved = (
  obligation: Extract<ProofObligation, { kind: "behaviour-preserved" }>,
  observed: ObservedProofEvidence,
  policy: ProofEvaluationPolicy,
): EvaluatedProofResult => {
  const satisfied = (basis: BehaviourPreservedBasis): EvaluatedProofResult => Object.freeze({
    state: "satisfied",
    obligation,
    evidence: Object.freeze({ kind: "behaviour-preserved", basis: Object.freeze(basis) }),
  });
  const gap = distillBaselineGapOf(observed.distillBaseline);
  if (gap !== null) return Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "distill-baseline-unproven", gap }) });
  if (observed.restoredAfter !== undefined) return satisfied({ kind: "restored", after: observed.restoredAfter });
  if (observed.filesModified.length === 0) return satisfied({ kind: "unchanged" });
  const violated = observed.filesModified.flatMap((artifact) => {
    const violations = violationsOf(observed.contractTask.conformance, artifact);
    return violations === undefined ? [] : [{ artifact, violations }];
  }).at(0);
  if (violated !== undefined) {
    return Object.freeze({
      state: "failed",
      obligation,
      failure: Object.freeze({
        kind: "declared-artifact-contract-violated",
        artifact: violated.artifact,
        violations: mapNonEmpty(violated.violations, (violation) => Object.freeze({ ...violation })),
      }),
    });
  }
  const regression = evaluateRegression(REGRESSION_OBLIGATION, observed.testResult, policy);
  if (regression.state === "failed") return Object.freeze({ state: "failed", obligation, failure: regression.failure });
  return satisfied({ kind: "tests-passed", provenance: regression.evidence.provenance });
};

/**
 * The `test-files-changed` arm (ADR-0093) and the `test-file-task-changed`
 * arm (ADR-0144): satisfied by the declared test files whose bytes differ
 * from the baseline the Task's scope measures from (the reopening's, or a
 * Test-File Task's first), in obligation order, as evidence of the
 * obligation's own kind. Which tests were added is the Wave Gate's to judge;
 * this proves only that the attempt worked in its test files.
 */
const evaluateTestFilesChanged = (
  obligation: TestFilesChangedObligation | TestFileTaskChangedObligation,
  observed: ObservedProofEvidence,
): EvaluatedProofResult => {
  const changed = nonEmpty(obligation.testFiles.filter((file) => changedPaths(observed).includes(file)));
  return changed === null
    ? Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "test-files-not-changed" }) })
    : Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: obligation.kind, changed }) });
};

/**
 * The `implementation-files-unchanged` arm (ADR-0093): any declared
 * implementation file whose bytes differ from the reopening's baseline fails
 * it, named. A tests-only attempt owes no I6 order, so a production write
 * proves nothing and is never needed.
 */
const evaluateImplementationFilesUnchanged = (
  obligation: Extract<ProofObligation, { kind: "implementation-files-unchanged" }>,
  observed: ObservedProofEvidence,
): EvaluatedProofResult => {
  const written = nonEmpty(obligation.implementationFiles.filter((file) => changedPaths(observed).includes(file)));
  return written === null
    ? Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "implementation-files-unchanged" }) })
    : Object.freeze({
        state: "failed",
        obligation,
        failure: Object.freeze({ kind: "implementation-files-changed", artifacts: written }),
      });
};

/**
 * The `implementation-changes-comment-only` arm (ADR-0149): the observed
 * changes of a comments-only attempt are its implementation files that changed
 * since the Review Basis beyond their comments (`proofArtifactChanges`), so
 * any of the obligation's files among them fails it, named. A comment change,
 * a documentation change and a test change are not among them.
 */
const evaluateImplementationChangesCommentOnly = (
  obligation: CommentOnlyObligation,
  observed: ObservedProofEvidence,
): EvaluatedProofResult => {
  const beyond = nonEmpty(obligation.implementationFiles.filter((file) => changedPaths(observed).includes(file)));
  return beyond === null
    ? Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "implementation-changes-comment-only" }) })
    : Object.freeze({
        state: "failed",
        obligation,
        failure: Object.freeze({ kind: "implementation-changes-beyond-comments", artifacts: beyond }),
      });
};

/**
 * The `implementation-changed` arm (ADR-0151): satisfied by the scope
 * implementation files whose bytes differ from the reopening's baseline, in
 * obligation order. A write fully reverted leaves no difference.
 */
const evaluateImplementationChanged = (
  obligation: ImplementationChangedObligation,
  observed: ObservedProofEvidence,
): EvaluatedProofResult => {
  const changed = nonEmpty(obligation.implementationFiles.filter((file) => changedPaths(observed).includes(file)));
  return changed === null
    ? Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "implementation-not-changed" }) })
    : Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "implementation-changed", changed }) });
};

const GREEN_BASELINE_LEDGER_UNAVAILABLE: ProofFailure = Object.freeze({
  kind: "green-baseline-unproven",
  gap: Object.freeze({ kind: "ledger-unavailable" }),
});

/**
 * The `green-before-implementation-write` arm (ADR-0151): the shell's
 * judgment of the attempt epoch (`judgeGreenBaseline`). No judgment at all
 * is `ledger-unavailable`, which only this arm mints.
 */
const evaluateGreenBaseline = (
  obligation: GreenBeforeWriteObligation,
  observation: GreenBaselineObservation | undefined,
): EvaluatedProofResult => {
  if (observation === undefined) return Object.freeze({ state: "failed", obligation, failure: GREEN_BASELINE_LEDGER_UNAVAILABLE });
  return observation.kind === "shown"
    ? Object.freeze({
        state: "satisfied",
        obligation,
        evidence: Object.freeze({ kind: "green-before-implementation-write", green: observation.green, implementationWrite: observation.implementationWrite }),
      })
    : Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "green-baseline-unproven", gap: observation.gap }) });
};

const TEST_FILES_PASS_LEDGER_UNAVAILABLE: ProofFailure = Object.freeze({
  kind: "test-files-pass-unproven",
  gap: Object.freeze({ kind: "ledger-unavailable" }),
});

/**
 * The `test-files-pass` arm (ADR-0106): the shell's judgment of the attempt
 * epoch over the obligation's test files (`judgeTestFilesPass`). A passing run
 * is the evidence; any judged gap is the failure, named. No judgment at all is
 * `ledger-unavailable`, which only this arm mints.
 */
const evaluateTestFilesPass = (
  obligation: TestFilesPassObligation,
  observation: TestFilesPassObservation | undefined,
): EvaluatedProofResult => {
  if (observation === undefined) return Object.freeze({ state: "failed", obligation, failure: TEST_FILES_PASS_LEDGER_UNAVAILABLE });
  switch (observation.kind) {
    case "passed":
      return Object.freeze({
        state: "satisfied",
        obligation,
        evidence: Object.freeze({ kind: "test-files-pass", run: observation.run, lastTestWrite: observation.lastTestWrite }),
      });
    case "unproven":
      return Object.freeze({
        state: "failed",
        obligation,
        failure: Object.freeze({ kind: "test-files-pass-unproven", gap: observation.gap }),
      });
    default:
      return assertNever(observation);
  }
};

function assertNever(value: never): never {
  throw new Error(`unreachable proof variant: ${JSON.stringify(value)}`);
}

/** Every failure the `task-completed` arm mints, and whether it is of an attempt that completed. */
const TASK_COMPLETED_FAILURES: Readonly<Record<"task-not-completed" | "changed-files-fail-lint", boolean>> = Object.freeze({
  "task-not-completed": false,
  "changed-files-fail-lint": true,
});

const isTaskCompletedFailure = (kind: ProofFailure["kind"]): kind is keyof typeof TASK_COMPLETED_FAILURES =>
  Object.hasOwn(TASK_COMPLETED_FAILURES, kind);

/** Whether a Proof's results show that its attempt completed: `evaluateTaskCompleted` read back, whatever it then refused. */
export const showsCompletion = (results: readonly ProofObligationResult[]): boolean =>
  results.some((result) => {
    if (result.obligation.kind !== "task-completed" || result.state === "pending") return false;
    if (result.state === "satisfied") return true;
    const { kind } = result.failure;
    return isTaskCompletedFailure(kind) && TASK_COMPLETED_FAILURES[kind];
  });

/** The `task-completed` arm: the attempt completed, and left no lint finding in a file it changed (ADR-0164). */
const evaluateTaskCompleted = (
  obligation: Extract<ProofObligation, { kind: "task-completed" }>,
  { taskCompleted, changedFileLint }: ObservedProofEvidence,
): EvaluatedProofResult => {
  if (!taskCompleted) {
    return Object.freeze({ state: "failed", obligation, failure: Object.freeze({ kind: "task-not-completed" }) });
  }
  return changedFileLint.kind === "failing"
    ? Object.freeze({
        state: "failed",
        obligation,
        failure: Object.freeze({ kind: "changed-files-fail-lint", findings: changedFileLint.findings, skew: changedFileLint.skew }),
      })
    : Object.freeze({ state: "satisfied", obligation, evidence: Object.freeze({ kind: "task-completed" }) });
};

const evaluateOne = (
  obligation: ProofObligation,
  observed: ObservedProofEvidence,
  policy: ProofEvaluationPolicy,
  declared: readonly string[],
): EvaluatedProofResult => {
  switch (obligation.kind) {
    case "task-completed":
      return evaluateTaskCompleted(obligation, observed);
    case "regression-test-pass":
      return evaluateRegression(obligation, observed.testResult, policy);
    case "new-tests":
      return observed.newTestsWritten === true
        ? Object.freeze({
            state: "satisfied",
            obligation,
            evidence: Object.freeze({
              kind: "new-tests",
              detail: observed.newTestEvidence?.trim() || null,
            }),
          })
        : Object.freeze({
            state: "failed",
            obligation,
            failure: Object.freeze({ kind: "new-tests-not-observed" }),
          });
    case "red-then-green":
      return evaluateRedThenGreen(obligation, observed.redThenGreen);
    case "attempt-scope-attested":
      return observed.filesModified.length === 0
        ? Object.freeze({
            state: "satisfied",
            obligation,
            evidence: Object.freeze({ kind: "attempt-scope-attested" }),
          })
        : Object.freeze({
            state: "failed",
            obligation,
            failure: Object.freeze({ kind: "attempt-scope-drifted" }),
          });
    case "declared-artifact-changed":
      return evaluateDeclaredArtifactChanged(obligation, observed, declared);
    case "declared-artifact-attested":
      // The attested arm reads the same write observation as the changed arm,
      // inverted: a verify-only child leaves the declared bytes untouched, so
      // the artifact's absence from the changed set is the satisfaction. A
      // write during an attestation attempt is drift, never evidence.
      return changedPaths(observed).includes(obligation.artifact)
        ? Object.freeze({
            state: "failed",
            obligation,
            failure: Object.freeze({ kind: "declared-artifact-drifted", artifact: obligation.artifact }),
          })
        : Object.freeze({
            state: "satisfied",
            obligation,
            evidence: Object.freeze({ kind: "declared-artifact-attested", artifact: obligation.artifact }),
          });
    case "behaviour-preserved":
      return evaluateBehaviourPreserved(obligation, observed, policy);
    case "test-files-changed":
    case "test-file-task-changed":
      return evaluateTestFilesChanged(obligation, observed);
    case "implementation-files-unchanged":
      return evaluateImplementationFilesUnchanged(obligation, observed);
    case "test-files-pass":
      return evaluateTestFilesPass(obligation, observed.testFilesPass);
    case "implementation-changes-comment-only":
      return evaluateImplementationChangesCommentOnly(obligation, observed);
    case "implementation-changed":
      return evaluateImplementationChanged(obligation, observed);
    case "green-before-implementation-write":
      return evaluateGreenBaseline(obligation, observed.greenBaseline);
    default:
      return assertNever(obligation);
  }
};

/**
 * The tests-only scope a Proof was derived under (ADR-0093), read back from
 * its two scope obligations, or null for a Proof derived under none. A
 * settled tests-only Proof outlives its Task's `reopen_scope`; this is only
 * what the Proof claims. The State File proves the claim against independent
 * data: the reopening audit it names and the frozen Test-File Classification.
 */
export function testsOnlyScopeOfProof(obligations: readonly ProofObligation[]): TestsOnlyScope | null {
  const tests = obligations.find((obligation): obligation is TestFilesChangedObligation => obligation.kind === "test-files-changed");
  const implementations = obligations.flatMap((obligation) =>
    obligation.kind === "implementation-files-unchanged" ? [obligation.implementationFiles] : []).at(0);
  return tests === undefined || implementations === undefined
    ? null
    : Object.freeze({ testFiles: tests.testFiles, implementationFiles: implementations, reopening: tests.reopening });
}

/**
 * The test files a Test-File Task's Proof (ADR-0144) was derived over, read
 * back from its `test-file-task-changed` obligation, or null for any other
 * Proof. Settlement and reconcile judge a frozen Proof by it, so neither
 * re-classifies a Task whose Proof was frozen earlier.
 */
export function testFileTaskOfProof(obligations: readonly ProofObligation[]): NonEmpty<string> | null {
  return obligations.find((obligation): obligation is TestFileTaskChangedObligation =>
    obligation.kind === "test-file-task-changed")?.testFiles ?? null;
}

/** The `test-files-pass` obligation a Proof owes (ADR-0106), or null: what the settlement shell judges the ledger for. */
export function owedTestFilesPass(obligations: readonly ProofObligation[]): TestFilesPassObligation | null {
  return obligations.find((obligation): obligation is TestFilesPassObligation => obligation.kind === "test-files-pass") ?? null;
}

/** Whether a Proof was derived under a tests-only scope (ADR-0093). */
export const isTestsOnlyProof = (obligations: readonly ProofObligation[]): boolean =>
  testsOnlyScopeOfProof(obligations) !== null;

/**
 * The comments-only scope a Proof was derived under (ADR-0149), read back from
 * its `implementation-changes-comment-only` obligation, or null. The test
 * files are not recorded there: the State File proves the claim against the
 * reopening audit it names and the frozen classification, which name them.
 */
export function commentsOnlyScopeOfProof(
  obligations: readonly ProofObligation[],
): Pick<CommentsOnlyProofScope, "implementationFiles" | "reopening"> | null {
  const comments = obligations.find((obligation): obligation is CommentOnlyObligation =>
    obligation.kind === "implementation-changes-comment-only");
  return comments === undefined ? null : Object.freeze({ implementationFiles: comments.implementationFiles, reopening: comments.reopening });
}

/**
 * The refactor scope a Proof was derived under (ADR-0151), read back from its
 * `implementation-changed` and `green-before-implementation-write`
 * obligations, or null. Like a tests-only Proof it records both file lists;
 * the State File proves the claim against the reopening audit it names and
 * the frozen classification.
 */
export function refactorScopeOfProof(obligations: readonly ProofObligation[]): RefactorProofScope | null {
  const changed = obligations.find((obligation): obligation is ImplementationChangedObligation => obligation.kind === "implementation-changed");
  const green = obligations.find((obligation): obligation is GreenBeforeWriteObligation => obligation.kind === "green-before-implementation-write");
  return changed === undefined || green === undefined
    ? null
    : Object.freeze({ implementationFiles: changed.implementationFiles, testFiles: green.testFiles, reopening: changed.reopening });
}

/** A reopen scope as a Proof records it: a comments-only one without its test files, which no obligation names. */
export type RecordedReopenScope =
  | Exclude<ReopenProofScope, { kind: "comments-only" }>
  | Omit<Extract<ReopenProofScope, { kind: "comments-only" }>, "testFiles">;

/** The reopen scope a Proof was derived under, tagged, or null: the one place that tells the three apart by their obligations. */
export function reopenScopeOfProof(obligations: readonly ProofObligation[]): RecordedReopenScope | null {
  const tests = testsOnlyScopeOfProof(obligations);
  if (tests !== null) return Object.freeze({ kind: "tests-only", ...tests });
  const refactor = refactorScopeOfProof(obligations);
  if (refactor !== null) return Object.freeze({ kind: "refactor", ...refactor });
  const comments = commentsOnlyScopeOfProof(obligations);
  return comments === null ? null : Object.freeze({ kind: "comments-only", ...comments });
}

/** Whether a Proof was derived under a reopen scope: tests-only (ADR-0093), comments-only (ADR-0149) or refactor (ADR-0151). */
export const isReopenScopedProof = (obligations: readonly ProofObligation[]): boolean => reopenScopeOfProof(obligations) !== null;

type SatisfiedProofResult = Extract<EvaluatedProofResult, { state: "satisfied" }>;

type ResultStatePredicate<T extends ProofObligationResult> =
  (result: ProofObligationResult) => result is T;

function requireResultState<T extends ProofObligationResult>(
  results: NonEmpty<ProofObligationResult>,
  predicate: ResultStatePredicate<T>,
  invariantMessage: string,
): NonEmpty<T> {
  const [head, ...tail] = results;
  if (!predicate(head) || !tail.every(predicate)) throw new Error(invariantMessage);
  return nonEmptyOf(head, ...tail);
}

const isPendingResult = (result: ProofObligationResult): result is PendingProofResult =>
  result.state === "pending";
const isEvaluatedResult = (result: ProofObligationResult): result is EvaluatedProofResult =>
  result.state !== "pending";
const isSatisfiedResult = (result: ProofObligationResult): result is SatisfiedProofResult =>
  result.state === "satisfied";

function requireSatisfiedResults(results: NonEmpty<EvaluatedProofResult>): NonEmpty<SatisfiedProofResult> {
  return requireResultState(
    results,
    isSatisfiedResult,
    "proof evaluation invariant: failure-free result set contains a non-satisfied result",
  );
}

/**
 * Evaluate every obligation exactly once. A failed aggregate still retains the
 * satisfied results, so no result is lost merely because a sibling failed.
 */
export function evaluateProofObligations(
  obligations: NonEmpty<ProofObligation>,
  observed: ObservedProofEvidence,
  policy: ProofEvaluationPolicy = TRUSTED_LEDGER_ONLY_POLICY,
): FailedTaskProof | SatisfiedTaskProof {
  // Do not retain caller-owned object/array aliases in the proof aggregate.
  const authoredObligations = mapNonEmpty(obligations, freezeObligation);
  const normalizedObserved: ObservedProofEvidence = observed.restoredAfter === undefined
    ? { ...observed, filesModified: normalizedPaths(observed.filesModified) }
    : { ...observed, restoredAfter: concatNonEmpty([], observed.restoredAfter) };
  const declared = declaredChangedArtifacts(authoredObligations);
  const results = mapNonEmpty(
    authoredObligations,
    (obligation) => evaluateOne(obligation, normalizedObserved, policy, declared),
  );
  const failures = results.flatMap((result) => result.state === "failed" ? [result.failure] : []);
  if (failures.length > 0) {
    const [head, ...tail] = failures;
    return Object.freeze({
      state: "failed",
      obligations: authoredObligations,
      results,
      failures: nonEmptyOf(head, ...tail),
    });
  }

  const satisfiedResults = requireSatisfiedResults(results);
  return Object.freeze({
    state: "satisfied",
    obligations: authoredObligations,
    results: satisfiedResults,
    evidence: mapNonEmpty(satisfiedResults, (result) => result.evidence),
  });
}

/** Convenience composition for callers that have decomposition input rather than a stored proof. */
export function evaluateTaskProof(
  input: ProofObligationInput,
  observed: ObservedProofEvidence,
  policy: ProofEvaluationPolicy = TRUSTED_LEDGER_ONLY_POLICY,
): FailedTaskProof | SatisfiedTaskProof {
  return evaluateProofObligations(deriveProofObligations(input), observed, policy);
}

// ---------------------------------------------------------------------------
// Unknown-input parsers
// ---------------------------------------------------------------------------

const parseNonEmptyString = (raw: unknown, path: string): ProofParseResult<string> =>
  typeof raw === "string" && raw.trim().length > 0
    ? ok(raw.trim())
    : fail([`${path} must be a non-empty string`]);

/** A `task_reopening_history` position a scoped obligation names. */
const parseReopeningPosition = (raw: unknown, path: string): ProofParseResult<number> =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? ok(raw)
    : fail([`${path} must be a non-negative safe integer (a task_reopening_history position)`]);

/** The obligations that name the reopening whose scope owes them (ADR-0093, ADR-0149, ADR-0151); null for any other kind. */
function parseReopenScopedObligation(raw: Readonly<Record<string, unknown>>, path: string): ProofParseResult<ProofObligation> | null {
  if (raw.kind === "test-files-changed") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "testFiles", "reopening"], () => {
      const testFiles = parseNonEmptyDistinctPaths(raw.testFiles, `${path}.testFiles`);
      if (!testFiles.ok) return testFiles;
      const reopening = parseReopeningPosition(raw.reopening, `${path}.reopening`);
      return reopening.ok ? ok(Object.freeze({ kind: "test-files-changed", testFiles: testFiles.value, reopening: reopening.value })) : reopening;
    });
  }
  if (raw.kind === "implementation-changed") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "implementationFiles", "reopening"], () => {
      const implementationFiles = parseNonEmptyDistinctPaths(raw.implementationFiles, `${path}.implementationFiles`);
      if (!implementationFiles.ok) return implementationFiles;
      const reopening = parseReopeningPosition(raw.reopening, `${path}.reopening`);
      return reopening.ok
        ? ok(Object.freeze({ kind: "implementation-changed", implementationFiles: implementationFiles.value, reopening: reopening.value }))
        : reopening;
    });
  }
  if (raw.kind === "implementation-changes-comment-only") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "implementationFiles", "reopening"], () => {
      const implementationFiles = parseNonEmptyDistinctPaths(raw.implementationFiles, `${path}.implementationFiles`);
      if (!implementationFiles.ok) return implementationFiles;
      const reopening = parseReopeningPosition(raw.reopening, `${path}.reopening`);
      return reopening.ok
        ? ok(Object.freeze({ kind: "implementation-changes-comment-only", implementationFiles: implementationFiles.value, reopening: reopening.value }))
        : reopening;
    });
  }
  return null;
}

export function parseProofObligation(raw: unknown, path = "obligation"): ProofParseResult<ProofObligation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "task-completed" || raw.kind === "regression-test-pass" || raw.kind === "new-tests" ||
      raw.kind === "red-then-green" || raw.kind === "attempt-scope-attested" || raw.kind === "behaviour-preserved") {
    const kind = raw.kind;
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind"], () =>
      ok(Object.freeze({ kind })));
  }
  if (raw.kind === "declared-artifact-changed") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "artifact", "mayStayUnchanged"], () => {
      const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
      if (!artifact.ok) return artifact;
      return raw.mayStayUnchanged === undefined || raw.mayStayUnchanged === true
        ? ok(artifactChangedObligation(artifact.value, raw.mayStayUnchanged === true))
        : fail([`${path}.mayStayUnchanged must be true when present`]);
    });
  }
  if (raw.kind === "declared-artifact-attested") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "artifact"], () => {
      const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
      return artifact.ok ? ok(Object.freeze({ kind: "declared-artifact-attested", artifact: artifact.value })) : artifact;
    });
  }
  if (raw.kind === "test-file-task-changed") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "testFiles"], () => {
      const testFiles = parseNonEmptyDistinctPaths(raw.testFiles, `${path}.testFiles`);
      return testFiles.ok ? ok(Object.freeze({ kind: "test-file-task-changed", testFiles: testFiles.value })) : testFiles;
    });
  }
  if (raw.kind === "implementation-files-unchanged") {
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "implementationFiles"], () => {
      const implementationFiles = parseDistinctPaths(raw.implementationFiles, `${path}.implementationFiles`);
      return implementationFiles.ok
        ? ok(Object.freeze({ kind: "implementation-files-unchanged", implementationFiles: implementationFiles.value }))
        : implementationFiles;
    });
  }
  if (raw.kind === "test-files-pass" || raw.kind === "green-before-implementation-write") {
    const kind = raw.kind;
    return parseExactRecordArm<ProofObligation>(raw, path, ["kind", "testFiles"], () => {
      const testFiles = parseNonEmptyDistinctPaths(raw.testFiles, `${path}.testFiles`);
      return testFiles.ok ? ok(Object.freeze({ kind, testFiles: testFiles.value })) : testFiles;
    });
  }
  const reopenScoped = parseReopenScopedObligation(raw, path);
  if (reopenScoped !== null) return reopenScoped;
  return fail([`${path}.kind must be task-completed, regression-test-pass, new-tests, red-then-green, attempt-scope-attested, declared-artifact-changed, declared-artifact-attested, behaviour-preserved, test-files-changed, test-file-task-changed, implementation-files-unchanged, test-files-pass, implementation-changes-comment-only, implementation-changed, or green-before-implementation-write`]);
}

/** An array of distinct non-empty paths, in the order given (possibly empty). */
function parseDistinctPaths(raw: unknown, path: string): ProofParseResult<readonly string[]> {
  if (!Array.isArray(raw)) return fail([`${path} must be an array`]);
  const values: string[] = [];
  const errors: string[] = [];
  raw.forEach((value: unknown, index) => {
    const parsed = parseNonEmptyString(value, `${path}[${index}]`);
    if (!parsed.ok) errors.push(...parsed.errors);
    else if (values.includes(parsed.value)) errors.push(`${path}[${index}] duplicates ${JSON.stringify(parsed.value)}`);
    else values.push(parsed.value);
  });
  return errors.length > 0 ? fail(errors) : ok(Object.freeze(values));
}

/** A non-empty array of distinct non-empty paths. */
function parseNonEmptyDistinctPaths(raw: unknown, path: string): ProofParseResult<NonEmpty<string>> {
  const paths = parseDistinctPaths(raw, path);
  if (!paths.ok) return paths;
  const proven = nonEmpty(paths.value);
  return proven === null ? fail([`${path} must be a non-empty array`]) : ok(proven);
}

type VerificationPolicySelection = Readonly<{
  explicit: ReturnType<typeof parseVerificationPolicy> | undefined;
  errors: readonly string[];
}>;

/** Exactly one of the explicit policy and the legacy `newTestsRequired` flag must be present. */
function selectVerificationPolicy(raw: Record<string, unknown>): VerificationPolicySelection {
  const hasLegacy = raw.newTestsRequired !== undefined;
  const explicit = raw.verificationPolicy === undefined
    ? undefined
    : parseVerificationPolicy(raw.verificationPolicy, "verificationPolicy");
  const errors = [
    ...(hasLegacy && typeof raw.newTestsRequired !== "boolean" ? ["newTestsRequired must be a boolean when present"] : []),
    ...(explicit !== undefined && !explicit.ok ? explicit.errors : []),
    ...(!hasLegacy && explicit === undefined ? ["verificationPolicy or newTestsRequired must be present"] : []),
    ...(explicit !== undefined && hasLegacy ? ["verificationPolicy and newTestsRequired are mutually exclusive"] : []),
  ];
  return { explicit, errors };
}

/** Shape errors of the declared-artifact and era fields, before their elements are read. */
function proofInputShapeErrors(raw: Record<string, unknown>): readonly string[] {
  return [
    ...(Array.isArray(raw.declaredArtifacts) ? [] : ["declaredArtifacts must be an array"]),
    ...(raw.declaredArtifactExpectation !== undefined && !isDeclaredArtifactExpectation(raw.declaredArtifactExpectation)
      ? [`declaredArtifactExpectation must be one of ${DECLARED_ARTIFACT_EXPECTATIONS.join(", ")}`]
      : []),
    ...(raw.redThenGreen !== undefined && raw.redThenGreen !== "owed-if-new-tests" && raw.redThenGreen !== "not-owed"
      ? ["redThenGreen must be owed-if-new-tests or not-owed"]
      : []),
  ];
}

type DeclaredArtifactList = Readonly<{ artifacts: readonly string[]; errors: readonly string[] }>;

/** Element errors in index order, then the uniqueness error; a non-array yields neither. */
function parseDeclaredArtifactList(raw: unknown): DeclaredArtifactList {
  if (!Array.isArray(raw)) return { artifacts: [], errors: [] };
  const parsed = raw.map((value, index) => parseNonEmptyString(value, `declaredArtifacts[${index}]`));
  const artifacts = parsed.flatMap((entry) => entry.ok ? [entry.value] : []);
  const errors = [
    ...parsed.flatMap((entry) => entry.ok ? [] : entry.errors),
    ...(new Set(artifacts).size !== artifacts.length ? ["declaredArtifacts must be unique"] : []),
  ];
  return { artifacts, errors };
}

/** Fields already proven by `proofInputShapeErrors`: an absent expectation
 *  reads as `changed`, an absent era stays absent. */
const optionalProofInputFields = (raw: Record<string, unknown>) => ({
  declaredArtifactExpectation: raw.declaredArtifactExpectation === undefined
    ? "changed" as const
    : raw.declaredArtifactExpectation as DeclaredArtifactExpectation,
  ...(raw.redThenGreen === undefined ? {} : { redThenGreen: raw.redThenGreen as RedThenGreenEra }),
});

export function parseProofObligationInput(raw: unknown): ProofParseResult<ProofObligationInput> {
  if (!isRecord(raw)) return fail(["proof obligation input must be an object"]);
  const exact = parseExactRecordArm(
    raw,
    "proof obligation input",
    ["verificationPolicy", "newTestsRequired", "declaredArtifacts", "declaredArtifactExpectation", "redThenGreen"],
    () => ok(true),
  );
  if (!exact.ok) return fail(exact.errors);
  const { explicit, errors: policyErrors } = selectVerificationPolicy(raw);
  const artifactList = parseDeclaredArtifactList(raw.declaredArtifacts);
  const errors = [...policyErrors, ...proofInputShapeErrors(raw), ...artifactList.errors];
  if (errors.length > 0) return fail(errors);
  const declaredArtifacts = Object.freeze([...artifactList.artifacts]);
  const optional = optionalProofInputFields(raw);
  return explicit?.ok
    ? ok(Object.freeze({ verificationPolicy: explicit.value, declaredArtifacts, ...optional }))
    : ok(Object.freeze({ newTestsRequired: raw.newTestsRequired === true, declaredArtifacts, ...optional }));
}

function parseUntrustedTestProvenance(
  raw: unknown,
  path: string,
): ProofParseResult<UntrustedTestProvenance> {
  if (raw === undefined || raw === "unverified") return ok("unverified");
  if (raw === "pi-structured") return ok("pi-structured");
  return fail([`${path}.provenance must be pi-structured or unverified`]);
}

export function parseTaskTestResult(raw: unknown, path = "testResult"): ProofParseResult<ProofTestResult> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.verdict === "trusted-pass") {
    return parseExactRecordArm(raw, path, ["verdict"], () =>
      ok(Object.freeze({ verdict: "trusted-pass" })));
  }
  if (raw.verdict === "trusted-fail") {
    return parseExactRecordArm(raw, path, ["verdict"], () =>
      ok(Object.freeze({ verdict: "trusted-fail" })));
  }
  if (raw.verdict === "untrusted") {
    return parseExactRecordArm(raw, path, ["verdict", "passed", "label", "provenance"], () => {
      const passed = typeof raw.passed === "boolean"
        ? ok(raw.passed)
        : fail<boolean>([`${path}.passed must be a boolean`]);
      const label = parseNonEmptyString(raw.label, `${path}.label`);
      // Absent provenance reads as `unverified`, never as structured evidence:
      // records written before the field existed must not acquire a trust
      // upgrade by omission. An unrecognized value is a refusal, not a default.
      const provenance = parseUntrustedTestProvenance(raw.provenance, path);
      const errors = [passed, label, provenance]
        .flatMap((parsed) => parsed.ok ? [] : parsed.errors);
      if (!passed.ok || !label.ok || !provenance.ok) return fail(errors);
      return ok(Object.freeze({
        verdict: "untrusted",
        passed: passed.value,
        label: label.value,
        provenance: provenance.value,
      }));
    });
  }
  return fail([`${path}.verdict must be trusted-pass, trusted-fail, or untrusted`]);
}

function parseRunRef(raw: unknown, path: string): ProofParseResult<RunRef> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  return parseExactRecordArm(raw, path, ["index", "command"], () => {
    const errors = [
      ...(typeof raw.index === "number" && Number.isSafeInteger(raw.index) && raw.index >= 0
        ? []
        : [`${path}.index must be a non-negative safe integer`]),
      ...(typeof raw.command === "string" && raw.command.trim().length > 0
        ? []
        : [`${path}.command must be a non-empty string`]),
    ];
    return errors.length > 0
      ? fail(errors)
      : ok(Object.freeze({ index: raw.index as number, command: raw.command as string }));
  });
}

/** A run that exited non-zero, with its exit code. */
function parseFailedRun(raw: Record<string, unknown>, path: string): ProofParseResult<Readonly<{ run: RunRef; exit: number }>> {
  const run = parseRunRef(raw.run, `${path}.run`);
  const exit = typeof raw.exit === "number" && Number.isSafeInteger(raw.exit) && raw.exit !== 0 ? raw.exit : null;
  return run.ok && exit !== null
    ? ok(Object.freeze({ run: run.value, exit }))
    : fail([...(run.ok ? [] : run.errors), ...(exit !== null ? [] : [`${path}.exit must be a non-zero safe integer`])]);
}

type RedThenGreenFacts = Readonly<{ red: RunRef; implementationWrite: string; green: RunRef }>;

/** The three ordered I6 facts: a red run, an implementation write, then a later green run. */
function parseRedThenGreenFacts(raw: Record<string, unknown>, path: string): ProofParseResult<RedThenGreenFacts> {
  const red = parseRunRef(raw.red, `${path}.red`);
  const implementationWrite = parseNonEmptyString(raw.implementationWrite, `${path}.implementationWrite`);
  const green = parseRunRef(raw.green, `${path}.green`);
  if (!red.ok || !implementationWrite.ok || !green.ok) {
    return fail([red, implementationWrite, green].flatMap((parsed) => parsed.ok ? [] : parsed.errors));
  }
  return red.value.index < green.value.index
    ? ok(Object.freeze({ red: red.value, implementationWrite: implementationWrite.value, green: green.value }))
    : fail([`${path}.red must precede ${path}.green`]);
}

function parseRedThenGreenGap(raw: unknown, path = "gap"): ProofParseResult<RedThenGreenGap> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  switch (raw.kind) {
    case "no-test-files":
    case "implementation-write-missing":
    case "red-after-first-implementation-write":
    case "ledger-unavailable": {
      const kind = raw.kind;
      return parseExactRecordArm<RedThenGreenGap>(raw, path, ["kind"], () => ok(Object.freeze({ kind })));
    }
    case "red-missing":
    case "green-missing": {
      const kind = raw.kind;
      return parseExactRecordArm<RedThenGreenGap>(raw, path, ["kind", "untrustedOnly"], () =>
        typeof raw.untrustedOnly === "boolean"
          ? ok(Object.freeze({ kind, untrustedOnly: raw.untrustedOnly }))
          : fail([`${path}.untrustedOnly must be a boolean`]));
    }
    default:
      return fail([`${path}.kind is not a recognized red-then-green gap`]);
  }
}

function parseRedThenGreenObservation(
  raw: unknown,
  path = "redThenGreen",
): ProofParseResult<RedThenGreenObservation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "shown") {
    return parseExactRecordArm<RedThenGreenObservation>(raw, path, ["kind", "red", "implementationWrite", "green"], () => {
      const facts = parseRedThenGreenFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "shown", ...facts.value })) : facts;
    });
  }
  if (raw.kind === "unproven") {
    return parseExactRecordArm<RedThenGreenObservation>(raw, path, ["kind", "gap"], () => {
      const gap = parseRedThenGreenGap(raw.gap, `${path}.gap`);
      return gap.ok ? ok(Object.freeze({ kind: "unproven", gap: gap.value })) : gap;
    });
  }
  return fail([`${path}.kind must be shown or unproven`]);
}

/** The green and the implementation write after it, the two ordered green-baseline facts (ADR-0151). */
type GreenBaselineFacts = Readonly<{ green: RunRef; implementationWrite: string }>;

function parseGreenBaselineFacts(raw: Record<string, unknown>, path: string): ProofParseResult<GreenBaselineFacts> {
  const green = parseRunRef(raw.green, `${path}.green`);
  const implementationWrite = parseNonEmptyString(raw.implementationWrite, `${path}.implementationWrite`);
  return green.ok && implementationWrite.ok
    ? ok(Object.freeze({ green: green.value, implementationWrite: implementationWrite.value }))
    : fail([green, implementationWrite].flatMap((parsed) => parsed.ok ? [] : parsed.errors));
}

function parseGreenBaselineGap(raw: unknown, path = "gap"): ProofParseResult<GreenBaselineGap> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .returnType<ProofParseResult<GreenBaselineGap>>()
    .with(P.union("implementation-write-missing", "ledger-unavailable"), (kind) =>
      parseExactRecordArm<GreenBaselineGap>(raw, path, ["kind"], () => ok(Object.freeze({ kind }))))
    .with("green-missing", (kind) =>
      parseExactRecordArm<GreenBaselineGap>(raw, path, ["kind", "untrustedOnly"], () =>
        typeof raw.untrustedOnly === "boolean"
          ? ok(Object.freeze({ kind, untrustedOnly: raw.untrustedOnly }))
          : fail([`${path}.untrustedOnly must be a boolean`])))
    .otherwise(() => fail([`${path}.kind is not a recognized green-baseline gap`]));
}

function parseGreenBaselineObservation(raw: unknown, path = "greenBaseline"): ProofParseResult<GreenBaselineObservation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "shown") {
    return parseExactRecordArm<GreenBaselineObservation>(raw, path, ["kind", "green", "implementationWrite"], () => {
      const facts = parseGreenBaselineFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "shown", ...facts.value })) : facts;
    });
  }
  if (raw.kind === "unproven") {
    return parseExactRecordArm<GreenBaselineObservation>(raw, path, ["kind", "gap"], () => {
      const gap = parseGreenBaselineGap(raw.gap, `${path}.gap`);
      if (!gap.ok) return gap;
      return gap.value.kind === "ledger-unavailable"
        ? fail([`${path}.gap.kind ledger-unavailable is minted by proof evaluation, never by the judge`])
        : ok(Object.freeze({ kind: "unproven", gap: gap.value }));
    });
  }
  return fail([`${path}.kind must be shown or unproven`]);
}

function parseDistillBaselineGap(raw: unknown, path = "gap"): ProofParseResult<DistillBaselineGap> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .returnType<ProofParseResult<DistillBaselineGap>>()
    .with("ledger-unavailable", (kind) =>
      parseExactRecordArm<DistillBaselineGap>(raw, path, ["kind"], () => ok(Object.freeze({ kind }))))
    .with("baseline-not-rerun", (kind) =>
      parseExactRecordArm<DistillBaselineGap>(raw, path, ["kind", "files"], () => {
        const files = parseDistinctPaths(raw.files, `${path}.files`);
        return files.ok ? ok(Object.freeze({ kind, files: files.value })) : files;
      }))
    .with("baseline-run-failed", (kind) =>
      parseExactRecordArm<DistillBaselineGap>(raw, path, ["kind", "run", "exit"], () => {
        const failed = parseFailedRun(raw, path);
        return failed.ok ? ok(Object.freeze({ kind, ...failed.value })) : failed;
      }))
    .with("baseline-red", (kind) =>
      parseExactRecordArm<DistillBaselineGap>(raw, path, ["kind", "run", "files"], () => {
        const run = parseRunRef(raw.run, `${path}.run`);
        const files = parseNonEmptyDistinctPaths(raw.files, `${path}.files`);
        return run.ok && files.ok
          ? ok(Object.freeze({ kind, run: run.value, files: files.value }))
          : fail([run, files].flatMap((parsed) => parsed.ok ? [] : parsed.errors));
      }))
    .otherwise(() => fail([`${path}.kind is not a recognized distill-baseline gap`]));
}

function parseDistillBaselineObservation(raw: unknown, path = "distillBaseline"): ProofParseResult<DistillBaselineObservation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .returnType<ProofParseResult<DistillBaselineObservation>>()
    .with("no-baseline-run", (kind) =>
      parseExactRecordArm<DistillBaselineObservation>(raw, path, ["kind"], () => ok(Object.freeze({ kind }))))
    .with("not-red", (kind) =>
      parseExactRecordArm<DistillBaselineObservation>(raw, path, ["kind", "run"], () => {
        const run = parseRunRef(raw.run, `${path}.run`);
        return run.ok ? ok(Object.freeze({ kind, run: run.value })) : run;
      }))
    .with("unproven", (kind) =>
      parseExactRecordArm<DistillBaselineObservation>(raw, path, ["kind", "gap"], () => {
        const gap = parseDistillBaselineGap(raw.gap, `${path}.gap`);
        if (!gap.ok) return gap;
        return gap.value.kind === "ledger-unavailable"
          ? fail([`${path}.gap.kind ledger-unavailable is minted by proof evaluation, never by the judge`])
          : ok(Object.freeze({ kind, gap: gap.value }));
      }))
    .otherwise(() => fail([`${path}.kind must be not-red, no-baseline-run or unproven`]));
}

type TestFilesPassFacts = Readonly<{ run: RunRef; lastTestWrite: string | null }>;

/** The passing run and the last test write it followed (null: the epoch wrote no scope test file). */
function parseTestFilesPassFacts(raw: Record<string, unknown>, path: string): ProofParseResult<TestFilesPassFacts> {
  const run = parseRunRef(raw.run, `${path}.run`);
  const lastTestWrite = raw.lastTestWrite === null ? ok(null) : parseNonEmptyString(raw.lastTestWrite, `${path}.lastTestWrite`);
  if (!run.ok || !lastTestWrite.ok) {
    return fail([
      ...(run.ok ? [] : run.errors),
      ...(lastTestWrite.ok ? [] : [`${path}.lastTestWrite must be a non-empty string or null`]),
    ]);
  }
  return ok(Object.freeze({ run: run.value, lastTestWrite: lastTestWrite.value }));
}

/** A gap that names one scope test file in one run, with the facts the parse below it adds. */
function parseTestFileGap(
  raw: Record<string, unknown>,
  path: string,
  extraKeys: readonly string[],
  build: (run: RunRef, file: string) => ProofParseResult<TestFileGap>,
): ProofParseResult<TestFilesPassGap> {
  return parseExactRecordArm<TestFilesPassGap>(raw, path, ["kind", "run", "file", ...extraKeys], () => {
    const run = parseRunRef(raw.run, `${path}.run`);
    const file = parseNonEmptyString(raw.file, `${path}.file`);
    return run.ok && file.ok ? build(run.value, file.value) : fail([...(run.ok ? [] : run.errors), ...(file.ok ? [] : file.errors)]);
  });
}

function parseTestFilesPassGap(raw: unknown, path = "gap"): ProofParseResult<TestFilesPassGap> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .returnType<ProofParseResult<TestFilesPassGap>>()
    .with("ledger-unavailable", (kind) =>
      parseExactRecordArm<TestFilesPassGap>(raw, path, ["kind"], () => ok(Object.freeze({ kind }))))
    .with("run-missing", (kind) =>
      parseExactRecordArm<TestFilesPassGap>(raw, path, ["kind", "untrustedOnly"], () =>
        typeof raw.untrustedOnly === "boolean"
          ? ok(Object.freeze({ kind, untrustedOnly: raw.untrustedOnly }))
          : fail([`${path}.untrustedOnly must be a boolean`])))
    .with("run-before-last-test-write", (kind) =>
      parseExactRecordArm<TestFilesPassGap>(raw, path, ["kind", "lastTestWrite"], () => {
        const lastTestWrite = parseNonEmptyString(raw.lastTestWrite, `${path}.lastTestWrite`);
        return lastTestWrite.ok ? ok(Object.freeze({ kind, lastTestWrite: lastTestWrite.value })) : lastTestWrite;
      }))
    .with(P.union("test-file-not-collected", "test-file-collection-error", "test-file-ran-no-tests"), (kind) =>
      parseTestFileGap(raw, path, [], (run, file) => ok(Object.freeze({ kind, run, file }))))
    .with("test-file-failed", (kind) =>
      parseTestFileGap(raw, path, ["failed"], (run, file) =>
        typeof raw.failed === "number" && Number.isSafeInteger(raw.failed) && raw.failed > 0
          ? ok(Object.freeze({ kind, run, file, failed: raw.failed }))
          : fail([`${path}.failed must be a positive safe integer`])))
    .with("runner-exit-nonzero", (kind) =>
      parseExactRecordArm<TestFilesPassGap>(raw, path, ["kind", "run", "exit"], () => {
        const failed = parseFailedRun(raw, path);
        return failed.ok ? ok(Object.freeze({ kind, ...failed.value })) : failed;
      }))
    .otherwise(() => fail([`${path}.kind is not a recognized test-files-pass gap`]));
}

/** A gap the judge can name: every test-files-pass gap but `ledger-unavailable`, which only proof evaluation mints. */
function parseJudgedTestFilesPassGap(raw: unknown, path: string): ProofParseResult<JudgedTestFilesPassGap> {
  const parsed = parseTestFilesPassGap(raw, path);
  if (!parsed.ok) return parsed;
  const gap = parsed.value;
  return gap.kind === "ledger-unavailable"
    ? fail([`${path}.kind ledger-unavailable is minted by proof evaluation, never by the judge`])
    : ok(gap);
}

function parseTestFilesPassObservation(raw: unknown, path = "testFilesPass"): ProofParseResult<TestFilesPassObservation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "passed") {
    return parseExactRecordArm<TestFilesPassObservation>(raw, path, ["kind", "run", "lastTestWrite"], () => {
      const facts = parseTestFilesPassFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "passed", ...facts.value })) : facts;
    });
  }
  if (raw.kind === "unproven") {
    return parseExactRecordArm<TestFilesPassObservation>(raw, path, ["kind", "gap"], () => {
      const gap = parseJudgedTestFilesPassGap(raw.gap, `${path}.gap`);
      return gap.ok ? ok(Object.freeze({ kind: "unproven", gap: gap.value })) : gap;
    });
  }
  return fail([`${path}.kind must be passed or unproven`]);
}

function parseConformanceViolation(raw: unknown, path: string): ProofParseResult<ConformanceViolation> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  return parseExactRecordArm(raw, path, ["subject", "reason", "remedy"], () => {
    const subject = parseNonEmptyString(raw.subject, `${path}.subject`);
    const errors = [
      ...(subject.ok ? [] : subject.errors),
      ...(isViolationReason(raw.reason) ? [] : [`${path}.reason must be a conformance violation reason`]),
      ...(raw.remedy === null || typeof raw.remedy === "string" ? [] : [`${path}.remedy must be a string or null`]),
    ];
    return errors.length > 0 || !subject.ok || !isViolationReason(raw.reason)
      ? fail(errors)
      : ok(Object.freeze({ subject: subject.value, reason: raw.reason, remedy: typeof raw.remedy === "string" ? raw.remedy : null }));
  });
}

function parseViolations(raw: unknown, path: string): ProofParseResult<NonEmpty<ConformanceViolation>> {
  return parseNonEmptyArray(raw, path, parseConformanceViolation);
}

/** The in-memory observation the settlement shell decided: `not-owed`, or a
 *  Map of every violated artifact to its non-empty violations. */
function parseContractConformance(raw: unknown, path: string): ProofParseResult<ContractConformance> {
  if (!isRecord(raw)) return fail([`${path} must be decided as not-owed or judged`]);
  if (raw.kind === "not-owed") {
    return parseExactRecordArm<ContractConformance>(raw, path, ["kind"], () => ok(Object.freeze({ kind: "not-owed" })));
  }
  if (raw.kind !== "judged") return fail([`${path}.kind must be not-owed or judged`]);
  return parseExactRecordArm<ContractConformance>(raw, path, ["kind", "violations"], () => {
    if (!(raw.violations instanceof Map)) return fail([`${path}.violations must be a Map of artifact to violations`]);
    const entries = [...(raw.violations as ReadonlyMap<unknown, unknown>)].map(([artifact, violations], index) => {
      const parsedArtifact = parseNonEmptyString(artifact, `${path}.violations[${index}].artifact`);
      const parsedViolations = parseViolations(violations, `${path}.violations[${index}].violations`);
      return parsedArtifact.ok && parsedViolations.ok
        ? ok([parsedArtifact.value, parsedViolations.value] as const)
        : fail<readonly [string, NonEmpty<ConformanceViolation>]>([
            ...(parsedArtifact.ok ? [] : parsedArtifact.errors),
            ...(parsedViolations.ok ? [] : parsedViolations.errors),
          ]);
    });
    const errors = entries.flatMap((entry) => (entry.ok ? [] : entry.errors));
    return errors.length > 0
      ? fail(errors)
      : ok(Object.freeze({
          kind: "judged",
          violations: new Map(entries.flatMap((entry) => (entry.ok ? [entry.value] : []))),
        }));
  });
}

/** One held frozen path: exactly an artifact and the contract that freezes it. */
function parseFreezeHeldArtifact(raw: unknown, path: string): ProofParseResult<FreezeHeldArtifact> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  return parseExactRecordArm(raw, path, ["artifact", "contract"], () => {
    const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
    const contract = parseNonEmptyString(raw.contract, `${path}.contract`);
    return artifact.ok && contract.ok
      ? ok(Object.freeze({ artifact: artifact.value, contract: contract.value }))
      : fail([...(artifact.ok ? [] : artifact.errors), ...(contract.ok ? [] : contract.errors)]);
  });
}

/** The shell's decided holds (ADR-0104): required, possibly empty, never read as holding nothing by omission. */
function parseHeldForFreeze(raw: unknown, path: string): ProofParseResult<readonly FreezeHeldArtifact[]> {
  return Array.isArray(raw)
    ? parseArrayOf(raw, path, parseFreezeHeldArtifact)
    : fail([`${path} must be an array of the frozen paths the Task holds`]);
}

/**
 * The settlement shell's observation of the Task against the Acceptance
 * Contracts: exactly its conformance verdict and its held frozen paths, both
 * required, so an observation that decided neither is refused rather than read
 * as judging nothing (AD-5, ADR-0104).
 */
function parseContractTaskObservation(raw: unknown, path = "contractTask"): ProofParseResult<ContractTaskObservation> {
  if (!isRecord(raw)) return fail([`${path} must be decided: the conformance verdict and the frozen paths held`]);
  return parseExactRecordArm(raw, path, ["conformance", "heldForFreeze"], () => {
    const conformance = parseContractConformance(raw.conformance, `${path}.conformance`);
    const heldForFreeze = parseHeldForFreeze(raw.heldForFreeze, `${path}.heldForFreeze`);
    return conformance.ok && heldForFreeze.ok
      ? ok(Object.freeze({ conformance: conformance.value, heldForFreeze: heldForFreeze.value }))
      : fail([...(conformance.ok ? [] : conformance.errors), ...(heldForFreeze.ok ? [] : heldForFreeze.errors)]);
  });
}

/** The changed paths of a restored scope: none. */
const NO_FILES_MODIFIED: readonly [] = Object.freeze([]);

/** The observed changed paths in order, with every element error; absent reads as none. */
function parseModifiedFiles(raw: unknown): Readonly<{ files: readonly string[]; errors: readonly string[] }> {
  if (raw === undefined) return { files: [], errors: [] };
  if (!Array.isArray(raw)) return { files: [], errors: ["filesModified must be an array when present"] };
  const parsed = raw.map((value: unknown, index) => parseNonEmptyString(value, `filesModified[${index}]`));
  return {
    files: parsed.flatMap((entry) => (entry.ok ? [entry.value] : [])),
    errors: parsed.flatMap((entry) => (entry.ok ? [] : entry.errors)),
  };
}

/**
 * What the attempt left of its artifacts: the paths it changed, or the reasons
 * its scope was restored. The two are never observed together, because a
 * restored scope has no changed path.
 */
function parseObservedArtifactChanges(
  rawFilesModified: unknown,
  rawRestoredAfter: unknown,
): ProofParseResult<ObservedArtifactChanges> {
  const modified = parseModifiedFiles(rawFilesModified);
  const restoredAfter = rawRestoredAfter === undefined
    ? undefined
    : parseNonEmptyArray(rawRestoredAfter, "restoredAfter", parseNonEmptyString);
  const errors = [
    ...(restoredAfter === undefined || restoredAfter.ok ? [] : restoredAfter.errors),
    ...modified.errors,
    ...(restoredAfter?.ok === true && modified.files.length > 0
      ? ["restoredAfter is observed only with no filesModified: a restored scope has no changed path"]
      : []),
  ];
  if (errors.length > 0) return fail(errors);
  return ok(restoredAfter?.ok === true
    ? { filesModified: NO_FILES_MODIFIED, restoredAfter: restoredAfter.value }
    : { filesModified: Object.freeze([...new Set(modified.files)]) });
}

/** The judgments of the attempt epoch's ledger, each kept only when it was observed. */
function parseObservedLedgerJudgments(
  raw: Record<string, unknown>,
): ProofParseResult<Pick<ObservedProofFacts, "redThenGreen" | "testFilesPass" | "greenBaseline" | "distillBaseline">> {
  const redThenGreen = raw.redThenGreen === undefined ? undefined : parseRedThenGreenObservation(raw.redThenGreen);
  const testFilesPass = raw.testFilesPass === undefined ? undefined : parseTestFilesPassObservation(raw.testFilesPass);
  const greenBaseline = raw.greenBaseline === undefined ? undefined : parseGreenBaselineObservation(raw.greenBaseline);
  const distillBaseline = raw.distillBaseline === undefined ? undefined : parseDistillBaselineObservation(raw.distillBaseline);
  const errors = [redThenGreen, testFilesPass, greenBaseline, distillBaseline]
    .flatMap((parsed) => (parsed === undefined || parsed.ok ? [] : parsed.errors));
  if (errors.length > 0) return fail(errors);
  return ok({
    ...(redThenGreen?.ok ? { redThenGreen: redThenGreen.value } : {}),
    ...(testFilesPass?.ok ? { testFilesPass: testFilesPass.value } : {}),
    ...(greenBaseline?.ok ? { greenBaseline: greenBaseline.value } : {}),
    ...(distillBaseline?.ok ? { distillBaseline: distillBaseline.value } : {}),
  });
}

export function parseObservedProofEvidence(raw: unknown): ProofParseResult<ObservedProofEvidence> {
  if (!isRecord(raw)) return fail(["observed proof evidence must be an object"]);
  const exact = parseExactRecordArm(
    raw,
    "observed proof evidence",
    [
      "taskCompleted", "testResult", "filesModified", "newTestsWritten", "newTestEvidence", "redThenGreen",
      "testFilesPass", "greenBaseline", "distillBaseline", "contractTask", "changedFileLint", "restoredAfter",
    ],
    () => ok(true),
  );
  if (!exact.ok) return fail(exact.errors);
  const errors: string[] = [];
  let testResult: ProofTestResult | undefined;
  if (raw.testResult !== undefined) {
    const parsed = parseTaskTestResult(raw.testResult);
    if (parsed.ok) testResult = parsed.value;
    else errors.push(...parsed.errors);
  }
  const judgments = parseObservedLedgerJudgments(raw);
  const contractTask = parseContractTaskObservation(raw.contractTask);
  const changedFileLint = parseChangedFileLint(raw.changedFileLint);
  const changes = parseObservedArtifactChanges(raw.filesModified, raw.restoredAfter);
  for (const parsed of [judgments, contractTask, changedFileLint, changes]) {
    if (!parsed.ok) errors.push(...parsed.errors);
  }

  if (typeof raw.taskCompleted !== "boolean") errors.push("taskCompleted must be a boolean");
  if (raw.newTestsWritten !== undefined && typeof raw.newTestsWritten !== "boolean") {
    errors.push("newTestsWritten must be a boolean when present");
  }
  if (raw.newTestEvidence !== undefined && typeof raw.newTestEvidence !== "string") {
    errors.push("newTestEvidence must be a string when present");
  }

  if (errors.length > 0 || !judgments.ok || !contractTask.ok || !changedFileLint.ok || !changes.ok) return fail(errors);
  return ok(Object.freeze({
    taskCompleted: raw.taskCompleted === true,
    ...(testResult === undefined ? {} : { testResult }),
    ...(typeof raw.newTestsWritten === "boolean" ? { newTestsWritten: raw.newTestsWritten } : {}),
    ...(typeof raw.newTestEvidence === "string" ? { newTestEvidence: raw.newTestEvidence } : {}),
    ...judgments.value,
    contractTask: contractTask.value,
    changedFileLint: changedFileLint.value,
    ...changes.value,
  }));
}

export function parseProofEvaluationPolicy(raw: unknown): ProofParseResult<ProofEvaluationPolicy> {
  if (!isRecord(raw)) return fail(["proof evaluation policy must be an object"]);
  return parseExactRecordArm(raw, "proof evaluation policy", ["untrustedPass"], () =>
    raw.untrustedPass === "reject" || raw.untrustedPass === "accept-pi-structured"
      ? ok(Object.freeze({ untrustedPass: raw.untrustedPass }))
      : fail(["proof evaluation policy.untrustedPass must be reject or accept-pi-structured"]));
}

/** A failure that names a ledger judge's gap: exactly its kind and the gap. */
const parseGapFailure = <Kind extends ProofFailure["kind"], Gap>(
  raw: Record<string, unknown>,
  path: string,
  kind: Kind,
  parseGap: (raw: unknown, path: string) => ProofParseResult<Gap>,
): ProofParseResult<Readonly<{ kind: Kind; gap: Gap }>> =>
  parseExactRecordArm(raw, path, ["kind", "gap"], () => {
    const gap = parseGap(raw.gap, `${path}.gap`);
    return gap.ok ? ok(Object.freeze({ kind, gap: gap.value })) : gap;
  });

export function parseProofFailure(raw: unknown, path = "failure"): ProofParseResult<ProofFailure> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  switch (raw.kind) {
    case "task-not-completed":
    case "test-result-missing":
    case "new-tests-not-observed":
    case "attempt-scope-drifted":
    case "test-files-not-changed":
    case "implementation-not-changed": {
      const kind = raw.kind;
      return parseExactRecordArm<ProofFailure>(raw, path, ["kind"], () =>
        ok(Object.freeze({ kind })));
    }
    case "changed-files-fail-lint":
      return parseExactRecordArm<ProofFailure>(raw, path, ["kind", "findings", "skew"], () => {
        const failed = parseLintFailure(raw, path);
        return failed.ok ? ok(Object.freeze({ kind: "changed-files-fail-lint", ...failed.value })) : fail(failed.errors);
      });
    case "regression-tests-failed":
      return parseExactRecordArm<ProofFailure>(raw, path, ["kind", "provenance"], () =>
        raw.provenance === "ledger"
          ? ok(Object.freeze({ kind: "regression-tests-failed", provenance: "ledger" }))
          : fail([`${path}.provenance must be ledger`]));
    case "untrusted-regression-tests-failed":
    case "untrusted-regression-pass": {
      const kind = raw.kind;
      return parseExactRecordArm<ProofFailure>(raw, path, ["kind", "label"], () => {
        const label = parseNonEmptyString(raw.label, `${path}.label`);
        return label.ok ? ok(Object.freeze({ kind, label: label.value })) : label;
      });
    }
    case "red-then-green-unproven":
      return parseGapFailure(raw, path, raw.kind, parseRedThenGreenGap);
    case "test-files-pass-unproven":
      return parseGapFailure(raw, path, raw.kind, parseTestFilesPassGap);
    case "green-baseline-unproven":
      return parseGapFailure(raw, path, raw.kind, parseGreenBaselineGap);
    case "distill-baseline-unproven":
      return parseGapFailure(raw, path, raw.kind, parseDistillBaselineGap);
    default:
      return parseArtifactProofFailure(raw, path);
  }
}

/** The proof failures that name the declared artifacts they judged. */
function parseArtifactProofFailure(raw: Record<string, unknown>, path: string): ProofParseResult<ProofFailure> {
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .with(P.union("declared-artifact-not-changed", "declared-artifact-drifted"), (kind) =>
      parseExactRecordArm<ProofFailure>(raw, path, ["kind", "artifact"], () => {
        const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
        return artifact.ok ? ok(Object.freeze({ kind, artifact: artifact.value })) : artifact;
      }))
    .with("declared-artifact-contract-violated", () =>
      parseExactRecordArm<ProofFailure>(raw, path, ["kind", "artifact", "violations"], () => {
        const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
        const violations = parseViolations(raw.violations, `${path}.violations`);
        return artifact.ok && violations.ok
          ? ok(Object.freeze({ kind: "declared-artifact-contract-violated", artifact: artifact.value, violations: violations.value }))
          : fail([...(artifact.ok ? [] : artifact.errors), ...(violations.ok ? [] : violations.errors)]);
      }))
    .with(P.union("implementation-files-changed", "implementation-changes-beyond-comments"), (kind) =>
      parseExactRecordArm<ProofFailure>(raw, path, ["kind", "artifacts"], () => {
        const artifacts = parseNonEmptyDistinctPaths(raw.artifacts, `${path}.artifacts`);
        return artifacts.ok ? ok(Object.freeze({ kind, artifacts: artifacts.value })) : artifacts;
      }))
    .otherwise(() => fail([`${path}.kind is not a recognized proof failure`]));
}

/** The `regression-test-pass` arm: trusted ledger evidence, or a labelled Pi-structured untrusted pass. */
function parseRegressionPassEvidence(raw: Record<string, unknown>, path: string): ProofParseResult<ProofEvidence> {
  const allowed = raw.provenance === "pi-structured"
    ? ["kind", "provenance", "verdict", "label"]
    : ["kind", "provenance", "verdict"];
  return parseExactRecordArm<ProofEvidence>(raw, path, allowed, () => {
    if (raw.provenance === "evidence-ledger" && raw.verdict === "trusted-pass") {
      return ok(Object.freeze({
        kind: "regression-test-pass", provenance: "evidence-ledger", verdict: "trusted-pass",
      }));
    }
    if (raw.provenance === "pi-structured" && raw.verdict === "untrusted-pass") {
      const label = parseNonEmptyString(raw.label, `${path}.label`);
      return label.ok
        ? ok(Object.freeze({
            kind: "regression-test-pass",
            provenance: "pi-structured",
            verdict: "untrusted-pass",
            label: label.value,
          }))
        : label;
    }
    return fail([`${path} has an invalid regression evidence provenance/verdict combination`]);
  });
}

function parseBehaviourPreservedBasis(raw: unknown, path: string): ProofParseResult<BehaviourPreservedBasis> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "unchanged") {
    return parseExactRecordArm<BehaviourPreservedBasis>(raw, path, ["kind"], () => ok(Object.freeze({ kind: "unchanged" })));
  }
  if (raw.kind === "restored") {
    return parseExactRecordArm<BehaviourPreservedBasis>(raw, path, ["kind", "after"], () => {
      const after = parseNonEmptyArray(raw.after, `${path}.after`, parseNonEmptyString);
      return after.ok ? ok(Object.freeze({ kind: "restored", after: after.value })) : after;
    });
  }
  if (raw.kind === "tests-passed") {
    return parseExactRecordArm<BehaviourPreservedBasis>(raw, path, ["kind", "provenance"], () =>
      raw.provenance === "evidence-ledger" || raw.provenance === "pi-structured"
        ? ok(Object.freeze({ kind: "tests-passed", provenance: raw.provenance }))
        : fail([`${path}.provenance must be evidence-ledger or pi-structured`]));
  }
  return fail([`${path}.kind must be unchanged, restored, or tests-passed`]);
}

/** A `declared-artifact-changed` basis, each arm exactly: a freeze hold (ADR-0104), a changed coupled member (ADR-0137) or a May-Change File (ADR-0174). */
function parseDeclaredArtifactChangedBasis(raw: unknown, path: string): ProofParseResult<DeclaredArtifactChangedBasis> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  // `raw.kind` is wire data, an open domain: `.otherwise` names the unknown kind.
  return match(raw.kind)
    .with("held-for-freeze", () => parseExactRecordArm<DeclaredArtifactChangedBasis>(raw, path, ["kind", "contract"], () => {
      const contract = parseNonEmptyString(raw.contract, `${path}.contract`);
      return contract.ok ? ok(Object.freeze({ kind: "held-for-freeze", contract: contract.value })) : contract;
    }))
    .with("coupled-set-changed", () => parseExactRecordArm<DeclaredArtifactChangedBasis>(raw, path, ["kind", "changed"], () => {
      const changed = parseNonEmptyString(raw.changed, `${path}.changed`);
      return changed.ok ? ok(Object.freeze({ kind: "coupled-set-changed", changed: changed.value })) : changed;
    }))
    .with("may-stay-unchanged", (kind) =>
      parseExactRecordArm<DeclaredArtifactChangedBasis>(raw, path, ["kind"], () => ok(Object.freeze({ kind }))))
    .otherwise(() => fail([`${path}.kind must be held-for-freeze, coupled-set-changed or may-stay-unchanged`]));
}

/** The `declared-artifact-changed` arm: plain when the bytes changed (every
 *  record before ADR-0104), or with a `basis`, exactly. */
function parseDeclaredArtifactChangedEvidence(raw: Record<string, unknown>, path: string): ProofParseResult<ProofEvidence> {
  return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "artifact", "basis"], () => {
    const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
    const basis = raw.basis === undefined ? undefined : parseDeclaredArtifactChangedBasis(raw.basis, `${path}.basis`);
    if (!artifact.ok || basis?.ok === false) {
      return fail([...(artifact.ok ? [] : artifact.errors), ...(basis === undefined || basis.ok ? [] : basis.errors)]);
    }
    // A coupled member is rescued only by another member of its own set.
    if (basis?.value.kind === "coupled-set-changed" && !coupledWith(artifact.value, basis.value.changed)) {
      return fail([`${path}.basis.changed must be another member of the coupled file set of ${artifact.value}`]);
    }
    // No `basis` key at all for a changed artifact, so earlier records stay byte-identical.
    return ok(Object.freeze({
      kind: "declared-artifact-changed",
      artifact: artifact.value,
      ...(basis === undefined ? {} : { basis: basis.value }),
    }));
  });
}

export function parseProofEvidence(raw: unknown, path = "evidence"): ProofParseResult<ProofEvidence> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  if (raw.kind === "task-completed" || raw.kind === "attempt-scope-attested" || raw.kind === "implementation-files-unchanged" ||
      raw.kind === "implementation-changes-comment-only") {
    const kind = raw.kind;
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind"], () => ok(Object.freeze({ kind })));
  }
  if (raw.kind === "test-files-changed" || raw.kind === "test-file-task-changed" || raw.kind === "implementation-changed") {
    const kind = raw.kind;
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "changed"], () => {
      const changed = parseNonEmptyDistinctPaths(raw.changed, `${path}.changed`);
      return changed.ok ? ok(Object.freeze({ kind, changed: changed.value })) : changed;
    });
  }
  if (raw.kind === "regression-test-pass") return parseRegressionPassEvidence(raw, path);
  if (raw.kind === "new-tests") {
    return parseExactRecordArm(raw, path, ["kind", "detail"], () => {
      if (raw.detail !== null && typeof raw.detail !== "string") {
        return fail([`${path}.detail must be a string or null`]);
      }
      return ok(Object.freeze({ kind: "new-tests", detail: raw.detail === null ? null : raw.detail }));
    });
  }
  if (raw.kind === "declared-artifact-changed") return parseDeclaredArtifactChangedEvidence(raw, path);
  if (raw.kind === "declared-artifact-attested") {
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "artifact"], () => {
      const artifact = parseNonEmptyString(raw.artifact, `${path}.artifact`);
      return artifact.ok ? ok(Object.freeze({ kind: "declared-artifact-attested", artifact: artifact.value })) : artifact;
    });
  }
  if (raw.kind === "behaviour-preserved") {
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "basis"], () => {
      const basis = parseBehaviourPreservedBasis(raw.basis, `${path}.basis`);
      return basis.ok ? ok(Object.freeze({ kind: "behaviour-preserved", basis: basis.value })) : basis;
    });
  }
  return parseLedgerJudgedEvidence(raw, path);
}

/**
 * The evidence of an obligation judged from the attempt's ledger: I6's order,
 * a refactor's green baseline (ADR-0151) and a passing run of the test files
 * (ADR-0106), each the facts its judge recorded; anything else is not proof
 * evidence.
 */
function parseLedgerJudgedEvidence(raw: Readonly<Record<string, unknown>>, path: string): ProofParseResult<ProofEvidence> {
  if (raw.kind === "red-then-green") {
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "red", "implementationWrite", "green"], () => {
      const facts = parseRedThenGreenFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "red-then-green", ...facts.value })) : facts;
    });
  }
  if (raw.kind === "green-before-implementation-write") {
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "green", "implementationWrite"], () => {
      const facts = parseGreenBaselineFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "green-before-implementation-write", ...facts.value })) : facts;
    });
  }
  if (raw.kind === "test-files-pass") {
    return parseExactRecordArm<ProofEvidence>(raw, path, ["kind", "run", "lastTestWrite"], () => {
      const facts = parseTestFilesPassFacts(raw, path);
      return facts.ok ? ok(Object.freeze({ kind: "test-files-pass", ...facts.value })) : facts;
    });
  }
  return fail([`${path}.kind is not recognized proof evidence`]);
}

/** Every failure the regression verdict can produce, for the two obligations that judge it. */
const REGRESSION_FAILURE_KINDS: readonly ProofFailure["kind"][] = Object.freeze([
  "test-result-missing",
  "regression-tests-failed",
  "untrusted-regression-tests-failed",
  "untrusted-regression-pass",
]);

/** Whether every scope test file a test-files-pass gap names is one of the obligation's. */
function testFilesPassGapWithin(gap: TestFilesPassGap, testFiles: readonly string[]): boolean {
  switch (gap.kind) {
    case "test-file-not-collected":
    case "test-file-collection-error":
    case "test-file-failed":
    case "test-file-ran-no-tests":
      return testFiles.includes(gap.file);
    case "run-before-last-test-write":
      return testFiles.includes(gap.lastTestWrite);
    case "run-missing":
    case "runner-exit-nonzero":
    case "ledger-unavailable":
      return true;
    default:
      return assertNever(gap);
  }
}

/** Whether a failed result's failure is one its obligation can produce, over that obligation's own files. */
function failureMatchesObligation(result: Extract<EvaluatedProofResult, { state: "failed" }>): boolean {
  switch (result.obligation.kind) {
    case "task-completed":
      return isTaskCompletedFailure(result.failure.kind);
    case "regression-test-pass":
      return REGRESSION_FAILURE_KINDS.includes(result.failure.kind);
    case "new-tests":
      return result.failure.kind === "new-tests-not-observed";
    case "red-then-green":
      return result.failure.kind === "red-then-green-unproven";
    case "attempt-scope-attested":
      return result.failure.kind === "attempt-scope-drifted";
    case "declared-artifact-changed":
      return (result.failure.kind === "declared-artifact-not-changed" ||
          result.failure.kind === "declared-artifact-contract-violated")
        && result.failure.artifact === result.obligation.artifact;
    case "declared-artifact-attested":
      return result.failure.kind === "declared-artifact-drifted"
        && result.failure.artifact === result.obligation.artifact;
    case "behaviour-preserved":
      return REGRESSION_FAILURE_KINDS.includes(result.failure.kind) ||
        result.failure.kind === "declared-artifact-contract-violated" ||
        result.failure.kind === "distill-baseline-unproven";
    case "test-files-changed":
    case "test-file-task-changed":
      return result.failure.kind === "test-files-not-changed";
    case "implementation-files-unchanged": {
      const { implementationFiles } = result.obligation;
      return result.failure.kind === "implementation-files-changed" &&
        result.failure.artifacts.every((artifact) => implementationFiles.includes(artifact));
    }
    case "test-files-pass":
      return result.failure.kind === "test-files-pass-unproven" &&
        testFilesPassGapWithin(result.failure.gap, result.obligation.testFiles);
    case "implementation-changes-comment-only": {
      const { implementationFiles } = result.obligation;
      return result.failure.kind === "implementation-changes-beyond-comments" &&
        result.failure.artifacts.every((artifact) => implementationFiles.includes(artifact));
    }
    case "implementation-changed":
      return result.failure.kind === "implementation-not-changed";
    case "green-before-implementation-write":
      return result.failure.kind === "green-baseline-unproven";
    default:
      return assertNever(result.obligation);
  }
}

/** Whether a satisfied result's evidence is its obligation's kind, over that obligation's own files. */
function evidenceMatchesObligation(result: Extract<EvaluatedProofResult, { state: "satisfied" }>): boolean {
  if (result.obligation.kind !== result.evidence.kind) return false;
  if ((result.obligation.kind === "test-files-changed" && result.evidence.kind === "test-files-changed") ||
      (result.obligation.kind === "test-file-task-changed" && result.evidence.kind === "test-file-task-changed")) {
    const { testFiles } = result.obligation;
    return result.evidence.changed.every((file) => testFiles.includes(file));
  }
  if (result.obligation.kind === "implementation-changed" && result.evidence.kind === "implementation-changed") {
    const { implementationFiles } = result.obligation;
    return result.evidence.changed.every((file) => implementationFiles.includes(file));
  }
  if (result.obligation.kind === "test-files-pass" && result.evidence.kind === "test-files-pass") {
    const write = result.evidence.lastTestWrite;
    return write === null || result.obligation.testFiles.includes(write);
  }
  return (result.obligation.kind !== "declared-artifact-changed" &&
      result.obligation.kind !== "declared-artifact-attested")
    || (result.evidence.kind === result.obligation.kind
      && result.obligation.artifact === result.evidence.artifact);
}

const resultMatchesObligation = (result: ProofObligationResult): boolean => {
  if (result.state === "failed") return failureMatchesObligation(result);
  if (result.state === "satisfied") return evidenceMatchesObligation(result);
  // `pending` — no evidence and no failure to disagree with the obligation, so
  // the pair matches vacuously. Named explicitly: as a bare trailing `return
  // true` this also caught any `failed` result whose obligation kind the switch
  // above did not cover, ACCEPTING it. A new obligation kind would have been
  // admitted with an unrelated failure attached rather than refused.
  return result.state === "pending";
};

export function parseProofObligationResult(
  raw: unknown,
  path = "result",
): ProofParseResult<ProofObligationResult> {
  if (!isRecord(raw)) return fail([`${path} must be an object`]);
  let allowed: readonly string[] | null = null;
  if (raw.state === "pending") allowed = ["state", "obligation"];
  if (raw.state === "failed") allowed = ["state", "obligation", "failure"];
  if (raw.state === "satisfied") allowed = ["state", "obligation", "evidence"];
  if (allowed === null) return fail([`${path}.state must be pending, failed, or satisfied`]);
  return parseExactRecordArm(raw, path, allowed, () => {
    const obligation = parseProofObligation(raw.obligation, `${path}.obligation`);
    if (!obligation.ok) return obligation;

    let result: ProofObligationResult;
    if (raw.state === "pending") {
      result = Object.freeze({ state: "pending", obligation: obligation.value });
    } else if (raw.state === "failed") {
      const failure = parseProofFailure(raw.failure, `${path}.failure`);
      if (!failure.ok) return failure;
      result = Object.freeze({ state: "failed", obligation: obligation.value, failure: failure.value });
    } else {
      const evidence = parseProofEvidence(raw.evidence, `${path}.evidence`);
      if (!evidence.ok) return evidence;
      result = Object.freeze({ state: "satisfied", obligation: obligation.value, evidence: evidence.value });
    }
    return resultMatchesObligation(result)
      ? ok(result)
      : fail([`${path} payload does not satisfy its obligation kind`]);
  });
}

type ElementParser<T> = (value: unknown, path: string) => ProofParseResult<T>;

/** Every element of `raw` parsed at `path[index]`, in order, or every element error, in index order. */
function parseArrayOf<T>(raw: readonly unknown[], path: string, parser: ElementParser<T>): ProofParseResult<readonly T[]> {
  const parsed = raw.map((value, index) => parser(value, `${path}[${index}]`));
  const errors = parsed.flatMap((result) => (result.ok ? [] : result.errors));
  return errors.length > 0 ? fail(errors) : ok(Object.freeze(parsed.flatMap((result) => (result.ok ? [result.value] : []))));
}

function parseNonEmptyArray<T>(raw: unknown, path: string, parser: ElementParser<T>): ProofParseResult<NonEmpty<T>> {
  if (!Array.isArray(raw) || raw.length === 0) return fail([`${path} must be a non-empty array`]);
  const values = parseArrayOf(raw, path, parser);
  if (!values.ok) return values;
  const proven = nonEmpty(values.value);
  return proven === null ? fail([`${path} must be a non-empty array`]) : ok(proven);
}

type ParsedProofParts = {
  readonly obligations: NonEmpty<ProofObligation>;
  readonly results: NonEmpty<ProofObligationResult>;
};

/**
 * Whether a result's record shows its declared artifact changed: plain
 * evidence, or a contract violation, which the evaluator reports ahead of the
 * changed test and so may hide a change. Never a rescued result or a
 * `declared-artifact-not-changed` failure.
 */
const showsChange = (result: ProofObligationResult): boolean =>
  (result.state === "satisfied" && result.evidence.kind === "declared-artifact-changed" && result.evidence.basis === undefined) ||
  (result.state === "failed" && result.failure.kind === "declared-artifact-contract-violated");

/**
 * Every `coupled-set-changed` basis (ADR-0137) names the artifact of another
 * `declared-artifact-changed` obligation of the same Proof whose result shows
 * a change, so no stored Proof rescues a member by a sibling it does not
 * declare, or by one that did not change.
 */
function coupledSetBasisErrors(results: readonly ProofObligationResult[]): readonly string[] {
  return results.flatMap((result, index) => {
    if (result.state !== "satisfied" || result.evidence.kind !== "declared-artifact-changed" ||
        result.evidence.basis?.kind !== "coupled-set-changed") return [];
    const { changed } = result.evidence.basis;
    const sibling = results.find(({ obligation }) => obligation.kind === "declared-artifact-changed" && obligation.artifact === changed);
    return sibling !== undefined && showsChange(sibling)
      ? []
      : [`proof.results[${index}].evidence.basis.changed must name a declared artifact of the proof that changed`];
  });
}

/**
 * What a `may-stay-unchanged` basis rests on (ADR-0174): the mark is on the
 * Proof's own obligation and on its result alike, and only a marked artifact
 * is satisfied for staying as it was. So a stored result cannot excuse a file
 * the Task owes a change to.
 */
function mayChangeErrors(obligations: readonly ProofObligation[], results: readonly ProofObligationResult[]): readonly string[] {
  return obligations.flatMap((obligation, index) => {
    const result = results[index];
    if (obligation.kind !== "declared-artifact-changed" || result?.obligation.kind !== "declared-artifact-changed") return [];
    const excused = result.state === "satisfied" && result.evidence.kind === "declared-artifact-changed" &&
      result.evidence.basis?.kind === "may-stay-unchanged";
    return [
      ...(obligation.mayStayUnchanged === result.obligation.mayStayUnchanged
        ? []
        : [`proof.results[${index}].obligation.mayStayUnchanged must equal its obligation's`]),
      ...(excused && obligation.mayStayUnchanged !== true
        ? [`proof.results[${index}].evidence.basis may-stay-unchanged needs an obligation marked mayStayUnchanged`]
        : []),
    ];
  });
}

function parseProofParts(raw: Record<string, unknown>): ProofParseResult<ParsedProofParts> {
  const obligations = parseNonEmptyArray(raw.obligations, "proof.obligations", parseProofObligation);
  const results = parseNonEmptyArray(raw.results, "proof.results", parseProofObligationResult);
  const errors = [...(obligations.ok ? [] : obligations.errors), ...(results.ok ? [] : results.errors)];
  if (errors.length > 0 || !obligations.ok || !results.ok) return fail(errors);
  const keys = obligations.value.map(obligationKey);
  if (new Set(keys).size !== keys.length) errors.push("proof obligations must be unique");
  if (results.value.length !== obligations.value.length) errors.push("proof must contain exactly one result per obligation");
  else results.value.forEach((result, index) => {
    if (obligationKey(result.obligation) !== keys[index]) {
      errors.push(`proof.results[${index}] must correspond to proof.obligations[${index}]`);
    }
  });
  errors.push(...coupledSetBasisErrors(results.value));
  errors.push(...mayChangeErrors(obligations.value, results.value));
  errors.push(...testsOnlyShapeErrors(obligations.value, results.value));
  errors.push(...refactorShapeErrors(obligations.value, results.value));
  return errors.length > 0
    ? fail(errors)
    : ok({ obligations: obligations.value, results: results.value });
}

/**
 * A Proof's tests-only shape. A tests-only reopening's (ADR-0093)
 * `test-files-changed` and `implementation-files-unchanged` stand together or
 * not at all; a Test-File Task's (ADR-0144) `test-file-task-changed` owes
 * neither. Each changed-test-files result carries its obligation exactly, so a
 * result cannot name other files or another reopening than its obligation.
 */
function testsOnlyShapeErrors(obligations: readonly ProofObligation[], results: readonly ProofObligationResult[]): readonly string[] {
  const unchanged = obligations.some(({ kind }) => kind === "implementation-files-unchanged");
  const reopening = obligations.some(({ kind }) => kind === "test-files-changed");
  const drifted = obligations.some((obligation, index) =>
    (obligation.kind === "test-files-changed" || obligation.kind === "test-file-task-changed") &&
    !canonicalStructuralEquals(results[index]?.obligation, obligation));
  return [
    ...(unchanged === reopening ? [] : ["proof implementation-files-unchanged and test-files-changed must stand together"]),
    ...(drifted ? ["proof changed-test-files results must carry their obligation exactly"] : []),
  ];
}

/**
 * A Proof's refactor shape (ADR-0151): `implementation-changed` and
 * `green-before-implementation-write` stand together or not at all; a
 * refactor Proof owes no `red-then-green`, so a Task owes at most one order
 * (the in-flight shell reads I6 first and would hide the green baseline);
 * each result carries its obligation exactly, so a result cannot name other
 * files or another reopening than its obligation; and a satisfied green
 * baseline's first implementation write is one of the paired
 * `implementation-changed` obligation's files (`greenWriteOutsideScope`): the
 * judge only ever names a scope file, so a Proof that does not is not one it
 * produced. An `implementation-changed` result's own files are pinned by
 * `evidenceMatchesObligation`.
 */
function refactorShapeErrors(obligations: readonly ProofObligation[], results: readonly ProofObligationResult[]): readonly string[] {
  const changed = obligations.find((obligation): obligation is ImplementationChangedObligation => obligation.kind === "implementation-changed");
  const green = obligations.some(({ kind }) => kind === "green-before-implementation-write");
  const drifted = obligations.some((obligation, index) =>
    (obligation.kind === "implementation-changed" || obligation.kind === "green-before-implementation-write") &&
    !canonicalStructuralEquals(results[index]?.obligation, obligation));
  const bothOrders = green && obligations.some(({ kind }) => kind === "red-then-green");
  return [
    ...((changed !== undefined) === green ? [] : ["proof implementation-changed and green-before-implementation-write must stand together"]),
    ...(bothOrders ? ["proof green-before-implementation-write and red-then-green cannot stand together: a refactor owes no red"] : []),
    ...(drifted ? ["proof refactor results must carry their obligation exactly"] : []),
    ...(changed === undefined ? [] : greenWriteOutsideScope(results, changed.implementationFiles)),
  ];
}

/** The satisfied green baselines whose first implementation write is not one of `implementationFiles`, as refusals. */
function greenWriteOutsideScope(results: readonly ProofObligationResult[], implementationFiles: NonEmpty<string>): readonly string[] {
  return results.flatMap((result, index) =>
    result.state === "satisfied" && result.evidence.kind === "green-before-implementation-write" &&
      !implementationFiles.includes(result.evidence.implementationWrite)
      ? [`proof.results[${index}].evidence.implementationWrite must be one of the refactor scope's implementation files`]
      : []);
}

function parsePendingProof(parts: ParsedProofParts): ProofParseResult<PendingTaskProof> {
  if (parts.results.some((result) => result.state !== "pending")) {
    return fail(["pending proof may contain only pending results"]);
  }
  return ok(Object.freeze({
    state: "pending",
    obligations: parts.obligations,
    results: requireResultState(
      parts.results,
      isPendingResult,
      "proof parser invariant: validated pending proof contains an evaluated result",
    ),
  }));
}

function evaluatedResults(parts: ParsedProofParts): ProofParseResult<NonEmpty<EvaluatedProofResult>> {
  if (parts.results.some((result) => result.state === "pending")) {
    return fail(["evaluated proof may not contain pending results"]);
  }
  return ok(requireResultState(
    parts.results,
    isEvaluatedResult,
    "proof parser invariant: validated evaluated proof contains a pending result",
  ));
}

function parseFailedProof(raw: Record<string, unknown>, parts: ParsedProofParts): ProofParseResult<FailedTaskProof> {
  const evaluated = evaluatedResults(parts);
  const errors = evaluated.ok ? [] : [...evaluated.errors];
  const failures = parseNonEmptyArray(raw.failures, "proof.failures", parseProofFailure);
  if (!failures.ok) errors.push(...failures.errors);
  const derived = evaluated.ok
    ? evaluated.value.flatMap((result) => result.state === "failed" ? [result.failure] : [])
    : [];
  if (evaluated.ok && derived.length === 0) errors.push("failed proof must contain at least one failed result");
  // Agreement is structural, not textual: JSON.stringify equality was
  // key-order-sensitive and undefined-dropping, where the engine's canonical
  // equality kernel is the exact-fit primitive (silent-failure-hunter-2). Arrays
  // stay order-sensitive, so positional drift is still refused.
  if (evaluated.ok && failures.ok && !canonicalStructuralEquals(failures.value, derived)) {
    errors.push("proof.failures must equal the failures derived from proof.results");
  }
  return errors.length > 0 || !failures.ok || !evaluated.ok ? fail(errors) : ok(Object.freeze({
    state: "failed", obligations: parts.obligations, results: evaluated.value, failures: failures.value,
  }));
}

function parseSatisfiedProof(raw: Record<string, unknown>, parts: ParsedProofParts): ProofParseResult<SatisfiedTaskProof> {
  const evaluated = evaluatedResults(parts);
  const errors = evaluated.ok ? [] : [...evaluated.errors];
  const evidence = parseNonEmptyArray(raw.evidence, "proof.evidence", parseProofEvidence);
  if (!evidence.ok) errors.push(...evidence.errors);
  if (evaluated.ok && evaluated.value.some((result) => result.state !== "satisfied")) {
    errors.push("satisfied proof may contain only satisfied results");
  }
  const derived = evaluated.ok
    ? evaluated.value.flatMap((result) => result.state === "satisfied" ? [result.evidence] : [])
    : [];
  if (evaluated.ok && evidence.ok && !canonicalStructuralEquals(evidence.value, derived)) {
    errors.push("proof.evidence must equal the evidence derived from proof.results");
  }
  if (errors.length > 0 || !evidence.ok || !evaluated.ok) return fail(errors);
  const satisfiedResults = requireSatisfiedResults(evaluated.value);
  return ok(Object.freeze({
    state: "satisfied", obligations: parts.obligations,
    results: satisfiedResults,
    evidence: evidence.value,
  }));
}

/** Parse and re-prove exact obligation/result coverage and state lockstep. */
export function parseTaskProof(raw: unknown): ProofParseResult<TaskProof> {
  if (!isRecord(raw)) return fail(["task proof must be an object"]);
  let allowed: readonly string[] | null = null;
  if (raw.state === "pending") allowed = ["state", "obligations", "results"];
  if (raw.state === "failed") allowed = ["state", "obligations", "results", "failures"];
  if (raw.state === "satisfied") allowed = ["state", "obligations", "results", "evidence"];
  if (allowed === null) return fail(["proof.state must be pending, failed, or satisfied"]);
  return parseExactRecordArm<TaskProof>(raw, "proof", allowed, () => {
    const parts = parseProofParts(raw);
    if (!parts.ok) return parts;
    if (raw.state === "pending") return parsePendingProof(parts.value);
    if (raw.state === "failed") return parseFailedProof(raw, parts.value);
    return parseSatisfiedProof(raw, parts.value);
  });
}

