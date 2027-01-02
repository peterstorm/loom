/**
 * The implementation brief — the exact prompt one implementation dispatch
 * gives its child — rendered by the engine instead of hand-assembled by the
 * orchestrating model.
 *
 * Every value comes from protected authority: the Task row, the dispatch the
 * engine derived for it (`deriveTaskImplementationDispatch`), the Spec Index
 * text of its Requirement claims, its dependencies' settled output
 * (`predecessorOutputs`), the Agent Catalog's declared skill, the binding
 * rule documents its file list selects, the ownership of every plan
 * invariant whose family it changes, and its role in every Acceptance
 * Contract it writes, completes, or runs beside. The renderer fills its
 * template in one pass after proving the template declares exactly the
 * variables it owns, so no template variable is left unfilled; protected text
 * spliced in is never re-scanned for variables, because a `{word}` there (a
 * key pattern such as `ab:outcome:{incidentId}`) is that text. It then proves
 * the canonical `**Task ID:**` binding names this Task, so a rendered brief is
 * admissible by construction rather than by the orchestrator's care. The
 * spawn gates know a marker's brief is engine-rendered and do not re-judge it
 * for template variables (`validate-template-substitution`).
 *
 * Pure: the shell reads the template, rules, graph and spec and passes them in.
 */

import { changeableSupportFilesOf, reopenScopeKind } from "./reopen-scope";
import type { LoomCommands } from "./loom-cli-command";
import { AGENT_CATALOG, type LoomAgentName } from "./model-profiles";
import { canonicalRecord, nonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract";
import type { TaskAdvisoryObligations } from "./advisory-disposition";
import { advisoryPlace, routedDeferralLine } from "./advisory-lines";
import { handedReportLine } from "./problem-report-holds";
import type { ParsedSpec } from "./parse-spec";
import { problemReportSection } from "./problem-report-brief";
import { predecessorOutputErrorMessage, predecessorOutputs, renderPredecessorOutputs } from "./predecessor-output";
import { specIndexUnavailableMessage, type SpecIndexAvailability } from "./requirement-coverage";
import { findResidualPlaceholders } from "./validate-template-substitution";
import {
  ACCEPTANCE_RED_WINDOW,
  DISTILL_PASS,
  taskVerificationPolicy,
  type VerificationPolicy,
  type VerificationRequirement,
} from "./verification-policy";
import {
  EMPTY_BRIEF_CODE_CONTEXT,
  renderBriefCodeContext,
  type BriefCodeContext,
} from "./brief-code-context";
import { DISTILL_APPENDIX_LABEL, authoredTasks, taskRoleOf, type TaskRole } from "./distill-task";
import { match } from "ts-pattern";
import { invariantRoles, type OwnedInvariant } from "./plan-paths";
import { renderSettledTypesNotice } from "./settled-types-notice";
import { contractTaskIdsOf, duePaths, owesInWave, type TaskOwnerDuty } from "./owner-verification/obligations";
import type { OwnerObligation } from "./owner-verification/types";
import {
  ANCHOR_RULE_BRIEF,
  contractRole,
  coveredAnchors,
  frozenPaths,
  isLate,
  renderUnjudgedWaves,
  unjudgedWaves,
  type AcceptanceContract,
  type RuntimeSeam,
} from "./acceptance-contract";
import { redThenGreenDuty } from "./implementation-application";
import {
  deriveImplementationRetryDisposition,
  IMPLEMENTATION_ATTESTATION_CONTEXT_LABEL,
  IMPLEMENTATION_RETRY_CONTEXT_LABEL,
} from "./implementation-retry";
import { frozenRedThenGreenEra, testFileTaskOfProof, testsOnlyPassProof, type TestsOnlyPassProof } from "./proof-obligations";
import { isRedThenGreenFailureKind } from "./red-then-green";
import { createdFilesRed, TESTCASE_RED } from "./red-then-green-wording";
import type { RedThenGreenFailureKind, TestFileClassification } from "./red-then-green-types";
import { proofBaselineOf } from "./attempt-bytes";
import type { ArtifactBaseline } from "./artifact-baseline";
import {
  changedSinceProofBaseline,
  NO_I6_REPAIR,
  restoreInstructions,
  restorePlan,
  whyNoneReturns,
  type I6Repair,
  type RestorePlan,
  type RestoreSourceRead,
} from "./i6-restore-scope";
import { classifyDeclaredTaskFiles } from "./test-file-classification";
import { declaredDeletions } from "./declared-deletions";
import { mayStayUnchanged } from "./may-change-files";
import { isolatesAttempts, type FrozenVerificationManifest } from "./verification-manifest";
import type { EngineRunTestEvidence } from "./test-evidence-authority";
import { samePlanPath } from "./plan-path-match";
import { TASK_MUTATION_STOP_CHECK_MAX_BLOCKS, TASK_OWNER_STOP_CHECK_MAX_BLOCKS } from "./affected-stop-check-types";
import { MUTANT_CAP_PER_INVARIANT, MUTANT_CAP_PER_TASK } from "./owner-verification/mutation-plan";
import { NO_EVIDENCE_TEXT, taskMutationDuty } from "./task-mutation-check";
import { ANSWER_OWNER_FINDINGS, taskOwnerCheckDuty, type StopObligation } from "./task-owner-check";
import { TASK_RECORD_CHECK_BASH_TIMEOUT_MS } from "./task-record";
import { notObservedOutcome, notPathEntries } from "./file-list-entry";
import { renderSkeletonOutcome } from "./skeleton/outcomes";
import { conformanceScope } from "./skeleton/scope";
import { renderStaleSkeleton, staleSkeletons, taskSkeletonOutcomes, type UnresolvedSkeletonBinding } from "./skeleton/status";
import type { ExportBinding, FrozenAdt, FrozenSurface, PathObservation } from "./skeleton/types";
import { renderReopenedFindings } from "./reopening-findings-section";
import type { Finding, PlanInvariant, Task, TaskGraph, WaveImplementationDispatch } from "../types";
import { extractTaskId } from "../utils/extract-task-id";

/** The binding rule documents an implementation brief can inline. */
export const RULE_DOCUMENTS = [
  "architecture.md",
  "typescript-patterns.md",
  "java-patterns.md",
  "property-testing.md",
  "rust-patterns.md",
] as const;
export type RuleDocument = (typeof RULE_DOCUMENTS)[number];

/** Which stack a declared artifact belongs to, by extension, in rule order. */
const STACK_RULES: readonly (readonly [RegExp, readonly RuleDocument[]])[] = [
  [/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, ["typescript-patterns.md"]],
  [/\.(?:java|kt|kts)$/i, ["java-patterns.md", "property-testing.md"]],
  [/\.rs$/i, ["rust-patterns.md"]],
];

/**
 * The rule documents a Task's brief inlines, selected deterministically from
 * its declared artifacts: `architecture.md` plus each touched stack's pattern
 * documents. A Task that declares no code artifact (documentation or
 * configuration only) inlines none.
 */
export function ruleDocumentsFor(fileList: readonly string[]): readonly RuleDocument[] {
  const stack = STACK_RULES.flatMap(([pattern, documents]) =>
    fileList.some((path) => pattern.test(path)) ? documents : []);
  return stack.length === 0 ? Object.freeze([]) : Object.freeze(["architecture.md", ...stack]);
}

/** Literal substituted for `{rules_content}` when no code is declared. */
export const NO_CODE_RULES = "N/A — no code in this task.";
/** Literal substituted for `{implementation_retry_context}` on attempt 1. */
export const NO_RETRY_CONTEXT = "None — semantic attempt 1.";
/** Literal substituted for `{scenario_test_names}` when the Task claims no Acceptance Scenario. */
export const NO_SCENARIO_TEST_NAMES = "None — this Task claims no Acceptance Scenario.";
/** Literal substituted for `{invariant_ownership}` when no owned invariant names a file the Task changes. */
export const NO_INVARIANT_OWNERSHIP = "None — no plan invariant names a file this Task changes.";
/** Literal substituted for `{acceptance_contract}` when no contract involves the Task. */
export const NO_ACCEPTANCE_CONTRACT = "None — no plan contract involves this Task.";

/** The template variables the implementation brief template must declare —
 *  exactly these, so a drifted template is refused rather than half-rendered. */
const BRIEF_VARIABLES = [
  "final_verification_run",
  "rules_content",
  "executable_models",
  "task_id",
  "wave",
  "agent_type",
  "required_skill",
  "dependencies",
  "predecessor_outputs",
  "verification_policy",
  "implementation_retry_context",
  "reopened_findings",
  "operator_note",
  "deferred_advisories",
  "task_description",
  "spec_anchors_formatted",
  "spec_contributions_formatted",
  "scenario_test_names",
  "plan_context",
  "invariant_ownership",
  "acceptance_contract",
  "frozen_signatures",
  "local_code_context",
  "file_list",
  "plan_file_path",
  "workflow_lead",
] as const;
type BriefVariable = (typeof BRIEF_VARIABLES)[number];

export type ImplementationBriefInput = Readonly<{
  template: string;
  task: Task;
  dispatch: WaveImplementationDispatch;
  planFile: string | null;
  /** The protected spec_file's Spec Index observation. An unavailable one
   *  carries its stated reason, so a refusal can name why there is no index. */
  spec: SpecIndexAvailability;
  /** The whole protected Task roster, so each direct dependency's Predecessor
   *  Output is derived from its own settled state rather than reconstructed. */
  roster: readonly Task[];
  /** Contents of every rule document `ruleDocumentsFor(task.file_list)` names. */
  rules: ReadonlyMap<RuleDocument, string>;
  /** Where the Task's invariant ownership comes from: the stamped obligations
   *  `taskOwnerDuty(graph, task.file_list)` touches, or, on a graph populated
   *  before owner verification, the protected plan's Invariants (empty when
   *  there is no plan), which owe no owner duty. */
  ownership: InvariantOwnershipSource;
  /** The TaskGraph's Acceptance Contracts, with their freeze; empty when none. */
  contracts: readonly AcceptanceContract[];
  /** The TaskGraph's frozen verification manifest (`graph.verification_manifest`),
   *  absent only on a TaskGraph frozen before it existed. Its frozen test-file
   *  classification splits an I6-owing Task's file list for the I6 section. */
  verificationManifest: FrozenVerificationManifest | undefined;
  /** The TaskGraph's project root, absolute: where the I6 restore command
   *  runs, spelled literally so no command substitution reaches the guard. */
  repositoryRoot: string;
  /** The I6 repair this brief renders, if any, with the shell's read of the
   *  commit it restores the Task's own files from (`restoreSourceFor`). */
  i6Repair: I6Repair;
  /** The active Loom package's printed commands: the engine commands a brief
   *  names are the Task mutation check (`commands.mutationCheck`), the Task
   *  owner check (`commands.ownerCheck`), the engine test run
   *  (`commands.runTests`) and the Problem Report (`commands.reportProblem`). */
  commands: Pick<LoomCommands, "mutationCheck" | "ownerCheck" | "runTests" | "reportProblem">;
  /** The TaskGraph's frozen test-evidence mode (`graph.test_evidence`), absent
   *  on a graph that admits an agent's own test commands. Present, the brief
   *  tells the Task that only `helper run-tests` runs count (loom#198). */
  testEvidence?: EngineRunTestEvidence;
  /** The operator's notes from the dispatch marker (#119); empty for none. */
  operatorNotes: readonly OperatorNote[];
  /** The advisories deferred to this Task and its own recorded `fixed`
   *  (`taskAdvisoryObligations`, ADR-0131), so neither depends on a note. */
  advisories: TaskAdvisoryObligations;
  /** The open Findings the Task's last reopening named (`reopenedFindings`,
   *  ADR-0176); empty when it named none or the Task was never reopened. */
  reopenedFindings: readonly Finding[];
  /** What the shell observed for the Frozen Signatures section (G2 AD-13).
   *  Its graph's export-binding stamp also decides, per contract, whether the
   *  engine or the contract Task writes the contract's stubs. */
  frozenSignatures: FrozenSignaturesInput;
  /** Deterministic local code context (callee/sibling signatures, out-of-scope
   *  callers, codebase exemplars) collected by the shell (loom#625). Empty when
   *  omitted. */
  codeContext?: BriefCodeContext;
}>;

/**
 * The observation the Frozen Signatures section reads: the governing graph
 * (its export-binding stamp, skeleton records and recorded outcomes), what
 * is at each of the Task's production paths now with each bound path's
 * canonical digest, each in-scope contract's frozen surface as its freeze
 * stamps it — or the line naming why it could not be read — every
 * stage-two problem of the Task's own bindings, as registration meets them,
 * and whether the recorded plan's export bindings could be checked against
 * the stamp.
 */
export type FrozenSignaturesInput = Readonly<{
  graph: TaskGraph;
  observations: ReadonlyMap<string, PathObservation>;
  surfaces: ReadonlyMap<string, DomainResult<FrozenSurface, string>>;
  unresolved: readonly UnresolvedSkeletonBinding[];
  planBindings: PlanBindingCheck;
}>;

/**
 * What the shell learned comparing the recorded plan's export bindings with
 * the TaskGraph stamp. Drift refuses the brief before it renders, so only two
 * outcomes reach the renderer: `agrees` (the plan holds the stamped bindings,
 * or nothing is stamped to drift from), or `unchecked` with the reason no
 * comparison was possible — a stamped graph that records no plan — which the
 * Frozen Signatures section states instead of passing over in silence.
 */
export type PlanBindingCheck =
  | Readonly<{ kind: "agrees" }>
  | Readonly<{ kind: "unchecked"; reason: string }>;

/** The check of a plan that agrees with the stamp, or of a graph with nothing stamped. */
export const PLAN_BINDINGS_AGREE: PlanBindingCheck = Object.freeze({ kind: "agrees" });

export type ImplementationBrief = Readonly<{
  taskId: string;
  agent: string;
  dispatch: WaveImplementationDispatch;
  prompt: string;
}>;

export type ImplementationBriefError =
  | Readonly<{ kind: "dispatch-task-mismatch"; message: string }>
  | Readonly<{ kind: "unknown-agent"; message: string }>
  | Readonly<{ kind: "template-variables-mismatch"; message: string }>
  | Readonly<{ kind: "rule-document-missing"; message: string }>
  | Readonly<{ kind: "requirement-text-unavailable"; message: string }>
  | Readonly<{ kind: "predecessor-output-unavailable"; message: string }>
  | Readonly<{ kind: "task-id-binding"; message: string }>
  | Readonly<{ kind: "test-file-classification-unavailable"; message: string }>;

const refused = (kind: ImplementationBriefError["kind"], message: string): DomainResult<never, ImplementationBriefError> =>
  canonicalRecord({ ok: false as const, error: canonicalRecord({ kind, message }) });

/**
 * Every identifier brace in the template, in any position. It is at least as
 * wide as the spawn gate's token grammar (`placeholderTokens`), because the
 * gate no longer re-judges a rendered brief: a template brace this misses
 * (`{taskId}`, `{plan_v2}`) would be neither owned nor filled, and nothing
 * downstream would catch it. Any such brace makes the template declare a
 * variable the renderer does not own, which refuses the render.
 */
const PLACEHOLDER = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

function templateVariables(template: string): readonly string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? ""))].sort();
}

function requirementRendering(requirement: VerificationRequirement<string>): string {
  return requirement.kind === "required" ? "required" : `waived (${requirement.reason})`;
}

/**
 * What the engine-only `distill-pass` waiver means (ADR-0068), stated under
 * the policy lines that carry it. The waiver names which Proof Obligation
 * holds the test requirement; it never excuses the run itself.
 */
const DISTILL_PASS_WAIVER =
  `**\`${DISTILL_PASS}\` is not a licence to skip your test runs.** Both arms are waived because this Task's one Proof ` +
  "Obligation, `behaviour-preserved`, carries the test requirement instead. It is satisfied when you leave every file below " +
  "unchanged. When you change one, it owes a trusted passing run after your last edit: the final verification run this brief " +
  "opens with. You write no new tests.";

/**
 * What a tests-only reopening (ADR-0093) does to the policy lines above it:
 * the Proof it derived owes no `new_tests` observation and no I6 order, and
 * its passing-tests proof is `testsOnlyPassProof`'s: the regression run, or,
 * under a regression waiver, a passing trusted run of its test files after
 * the last edit to them (ADR-0106). The files and the full statement are in
 * the dispatch's tests-only appendix.
 */
function testsOnlyReopeningLine(passProof: TestsOnlyPassProof): string {
  return "**Reopened for tests only (ADR-0093) — BINDING.** This attempt's Proof replaces `new_tests` and I6 with three obligations: " +
    `at least one of your test files changed since the reopening, none of your implementation files changed since it, and ${testsPassClause(passProof)}. ` +
    "No red-then-green order is owed, and any write to an implementation file fails the attempt. The " +
    "Implementation Retry Context lists both sets of files.";
}

/**
 * What a comments-only reopening (ADR-0149) does to the policy lines above
 * it: the Proof it derived owes no `new_tests` observation and no I6 order,
 * only implementation changes confined to comments since the Review Basis and
 * `testsOnlyPassProof`'s passing-tests proof. The files and the full
 * statement are in the dispatch's comments-only appendix.
 */
function commentsOnlyReopeningLine(passProof: TestsOnlyPassProof): string {
  return "**Reopened for comments only (ADR-0149) — BINDING.** This attempt's Proof replaces `new_tests` and I6 with two obligations: " +
    "every implementation file differs from the bytes the Wave Gate reviewed only in its comments (a documentation file only in its " +
    `text), and ${testsPassClause(passProof)}. No red-then-green order is owed and no new test: edit the comment the Finding names ` +
    "directly. Any other change to an implementation file fails the attempt as `implementation-changes-beyond-comments`. The " +
    "Implementation Retry Context lists the files.";
}

/**
 * What a refactor reopening (ADR-0151) does to the policy lines above it: the
 * Proof it derived owes no `new_tests` observation and no I6 order, only a
 * green run of its test files before its first implementation write, a
 * changed implementation file and `testsOnlyPassProof`'s passing-tests
 * proof. The files and the full statement are in the dispatch's refactor
 * appendix.
 */
function refactorReopeningLine(passProof: TestsOnlyPassProof): string {
  return "**Reopened for a refactor (ADR-0151) — BINDING.** This attempt's Proof replaces `new_tests` and I6 with three obligations: " +
    "a trusted test run of your test files passes before your first write to an implementation file " +
    "(`green-before-implementation-write`), at least one implementation file changed since the reopening " +
    `(\`implementation-changed\`), and ${testsPassClause(passProof)}. No red run is owed and no new test: run the tests green ` +
    "first, then make the behaviour-preserving change the Finding names. An implementation write before that green is refused " +
    "while you work, and one that lands anyway fails the attempt as `green-baseline-unproven`. The Implementation Retry " +
    "Context lists both sets of files.";
}

/**
 * What a Test-File Task (ADR-0144) does to the policy lines above it: every
 * file it declares is a test file, so its Proof owes no `new_tests`
 * observation and no I6 order, only a changed test file and
 * `testsOnlyPassProof`'s passing-tests proof, as a tests-only reopening's does.
 */
function testFileTaskLine(files: readonly string[], passProof: TestsOnlyPassProof): string {
  return "**Test-File Task (ADR-0144) — BINDING.** Every file this Task declares is a test file, so it owns no implementation file " +
    "and no red-then-green order is owed. Its Proof replaces `new_tests` and I6 with two obligations: at least one of " +
    `${files.map((file) => `\`${file}\``).join(", ")} changed, and ${testsPassClause(passProof)}. A write to any file outside ` +
    "this Task's file list fails the attempt; if the tests cannot pass without a production change, send a `scope-need` Problem Report and stop.";
}

/** How a tests-only Proof's passing-tests obligation reads in the brief (ADR-0106). */
function testsPassClause(passProof: TestsOnlyPassProof): string {
  return match(passProof)
    .with({ kind: "regression-test-pass" }, () => "your tests pass (regression)")
    .with({ kind: "test-files-pass" }, ({ waiver }) =>
      `your test files pass (\`test-files-pass\`): regression is waived (\`${waiver}\`), so the full suite is not owed, but a ` +
      "trusted test run after your last edit to your test files must collect each of them, run at least one test in each, fail " +
      "none and exit 0. The waiver never excuses that run")
    .exhaustive();
}

/** Which scoped Proof, if any, a Task's brief states: a tests-only, comments-only or refactor reopening's, or a Test-File Task's. */
type TestsOnlyBrief =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "reopening" }>
  | Readonly<{ kind: "comments-reopening" }>
  | Readonly<{ kind: "refactor-reopening" }>
  | Readonly<{ kind: "test-file-task"; files: NonEmpty<string> }>;

/** A live scoped reopening first; else the Test-File Task the frozen Proof records (`testFileTaskOfProof`). */
function testsOnlyBriefOf(task: Task): TestsOnlyBrief {
  if (task.reopen_scope !== undefined) {
    return match(reopenScopeKind(task.reopen_scope))
      .returnType<TestsOnlyBrief>()
      .with("tests-only", () => ({ kind: "reopening" }))
      .with("comments-only", () => ({ kind: "comments-reopening" }))
      .with("refactor", () => ({ kind: "refactor-reopening" }))
      .exhaustive();
  }
  const files = testFileTaskOfProof(task.proof.obligations);
  return files === null ? { kind: "none" } : { kind: "test-file-task", files };
}

/**
 * What attestation (ADR-0085) means for the attempt, stated under the policy
 * lines (ADR-0127, loom#323): it owes no red and no failure kind of the
 * attempt before it, and it changes no byte of its files, by any tool, even
 * for a moment, because a run over changed bytes is refused as evidence. An
 * Agent that read "address every failure kind" as owing a fresh red once
 * moved its scope away to stage one; this paragraph and the retry paragraph's
 * exception say otherwise, and the guards and the Run Scope enforce it.
 */
export const ATTESTATION_BRIEF_PARAGRAPH =
  "**Attestation — BINDING (ADR-0085, ADR-0127).** This attempt verifies and changes nothing. No red run and no " +
  "red-then-green order is owed: `new_tests` is waived, and the failure kinds of an attempt before this one are not this " +
  "attempt's to satisfy. Leave every file of this Task byte for byte as it was when the attempt began: never edit, move, " +
  "delete, copy over or restore one, even for a moment, by a file tool or a shell command. The guards refuse such a write, " +
  "and a test run over any other bytes than the attempt began with is refused as evidence. Run the tests over the files as " +
  "they are, then report what you find. If the code is wrong, send a `bug` Problem Report and say so in your result; the " +
  "orchestrator reopens the Task for a real attempt.";

/**
 * The Verification Policy section: each arm, then what an engine-only waiver,
 * a tests-only reopening, a Test-File Task (ADR-0144) or attestation means
 * for this Task.
 */
function verificationPolicyLines(policy: VerificationPolicy, testsOnly: TestsOnlyBrief, attesting: boolean): readonly string[] {
  const distillPass = policy.regression.kind === "waived" && policy.regression.reason === DISTILL_PASS;
  const testsOnlyLine = match(testsOnly)
    .returnType<readonly string[]>()
    .with({ kind: "none" }, () => [])
    .with({ kind: "reopening" }, () => ["", testsOnlyReopeningLine(testsOnlyPassProof(policy))])
    .with({ kind: "comments-reopening" }, () => ["", commentsOnlyReopeningLine(testsOnlyPassProof(policy))])
    .with({ kind: "refactor-reopening" }, () => ["", refactorReopeningLine(testsOnlyPassProof(policy))])
    .with({ kind: "test-file-task" }, ({ files }) => ["", testFileTaskLine(files, testsOnlyPassProof(policy))])
    .exhaustive();
  return [
    `- regression: ${requirementRendering(policy.regression)}`,
    `- new_tests: ${requirementRendering(policy.newTests)}`,
    ...(distillPass ? ["", DISTILL_PASS_WAIVER] : []),
    ...testsOnlyLine,
    ...(attesting ? ["", ATTESTATION_BRIEF_PARAGRAPH] : []),
  ];
}

function bulleted(lines: readonly string[], none: string): string {
  return lines.length === 0 ? none : lines.map((line) => `- ${line}`).join("\n");
}

/** Requirement text for each id, or the ids the Spec Index cannot resolve. */
function formattedRequirements(
  ids: readonly string[],
  spec: ParsedSpec | null,
): DomainResult<string, readonly string[]> {
  if (ids.length === 0) return { ok: true, value: "None." };
  const entries = spec === null ? [] : [...spec.frs, ...spec.scenarios, ...spec.oos];
  const contentById = new Map<string, string>(entries.map((entry) => [entry.id, entry.content]));
  const missing = ids.filter((id) => !contentById.has(id));
  if (missing.length > 0) return { ok: false, error: missing };
  return {
    ok: true,
    value: ids.map((id) => `- **${id}** — ${(contentById.get(id) ?? "").trim().replace(/\n/g, "\n  ")}`).join("\n"),
  };
}

/**
 * The test-name prefixes a Task owes: one per Acceptance Scenario it claims.
 * `/spec-check` links a scenario to its tests only by an `AS-NNN:` test-name
 * prefix, so an unnamed scenario is reported NOT COVERED. Contributions owe
 * none, because a Contribution is not a completion claim. Reached only after
 * every claim resolved against the Spec Index, so a `null` index here means
 * the Task claims nothing and "none owed" is true.
 */
function scenarioTestNames(claims: readonly string[], spec: ParsedSpec | null): string {
  const scenarioIds = new Set<string>(spec?.scenarios.map(({ id }) => id) ?? []);
  const owed = claims.filter((id) => scenarioIds.has(id));
  if (owed.length === 0) return NO_SCENARIO_TEST_NAMES;
  return [
    "Give each claimed Acceptance Scenario below at least one test whose name starts with its identifier and a colon. " +
      "`/spec-check` links a scenario to its tests only by that name and reports a scenario without one NOT COVERED. " +
      "If `new_tests` is waived, an existing test must already carry the name; report any that does not.",
    "",
    ...owed.map((id) => `- \`${id}: …\` — for example \`it('${id}: …', …)\` or \`@DisplayName("${id}: …")\``),
  ].join("\n");
}

/**
 * Where a brief's invariant ownership comes from (#134).
 *
 * - `stamped`: the population stamp's obligations this Task touches, as
 *   `taskOwnerDuty` (INV-3's owner) selects them. On a stamped graph the stamp
 *   is the only source: roles, family and owner duties all render from the
 *   same obligation, so a plan block and the duty the gate holds the Task to
 *   can never disagree. A stamp that drifted from the plan still renders
 *   whole, from the stamp the gate enforces (and blocks on until it agrees).
 * - `plan`: a graph populated before owner verification carries no stamp, so
 *   it renders the plan's own owned Invariants, as it always did, and owes no
 *   owner duty.
 */
export type InvariantOwnershipSource =
  | Extract<TaskOwnerDuty, { kind: "stamped" }>
  | Readonly<{ kind: "plan"; invariants: readonly PlanInvariant[] }>;

/**
 * The ownership source for a Task's owner duty, and the one home of the
 * stamped-or-plan choice: a stamped duty is the source itself, and the plan
 * is read, through `readPlanInvariants`, only for a graph populated before
 * owner verification. The shell passes its plan-file read; test fixtures pass
 * their own Invariants, so neither restates the choice.
 */
export function invariantOwnershipSourceOf<E>(
  duty: TaskOwnerDuty,
  readPlanInvariants: () => DomainResult<readonly PlanInvariant[], E>,
): DomainResult<InvariantOwnershipSource, E> {
  if (duty.kind === "stamped") return { ok: true, value: duty };
  const invariants = readPlanInvariants();
  return invariants.ok ? { ok: true, value: { kind: "plan", invariants: invariants.value } } : invariants;
}

/** One owned Invariant as a block renders it, whichever source it came from. */
type OwnedFamily = Readonly<{ id: string; title: string; statement: string | null; ownership: OwnedInvariant }>;

const familyOfObligation = ({ invariant, title, statement, owner, siblings, matrixTest, mutation }: OwnerObligation): OwnedFamily =>
  ({ id: invariant, title, statement, ownership: { kind: "owned", owner, siblings, matrixTest, mutation } });

/** The role lines for each role the file list plays in the family: owner, sibling, matrix-test author — possibly several, possibly none. */
function roleLines(fileList: readonly string[], ownership: OwnedInvariant): readonly string[] {
  const { owner, matrixTest } = ownership;
  const played = invariantRoles(fileList, ownership);
  return [
    ...(played.owner
      ? [`- Owner: you change the owner module \`${owner}\`. Implement the rule there, once; every sibling entry point must call it.`]
      : []),
    ...(played.siblings.length > 0
      ? [`- Sibling: you change ${played.siblings.map(({ path }) => `\`${path}\``).join(", ")}. Call the owner module \`${owner}\`; never re-implement the rule.`]
      : []),
    ...(played.matrixTest
      ? [`- Matrix test: you change \`${matrixTest}\`. It must exercise every sibling entry point listed below against the owner module.`]
      : []),
  ];
}

/**
 * A Distill Task's one role in a family whose files its scope holds
 * (ADR-0068): it implements no rule, so it is told what a distill move must
 * leave where it is. No line when its scope holds none of the family.
 */
function distillRoleLines(fileList: readonly string[], ownership: OwnedInvariant): readonly string[] {
  const played = invariantRoles(fileList, ownership);
  const held = [
    ...(played.owner ? [ownership.owner] : []),
    ...played.siblings.map(({ path }) => path),
    ...(played.matrixTest ? [ownership.matrixTest] : []),
  ];
  return held.length === 0
    ? []
    : [`- Distill pass: your scope holds ${held.map((path) => `\`${path}\``).join(", ")}. Simplify in place. The rule stays in the owner ` +
        `module \`${ownership.owner}\`, once, and every sibling entry point keeps calling it: moving the rule, inlining it into a ` +
        "sibling, or removing a sibling's call is not a distill move."];
}

/** The role lines a Task's brief shows for one family: an implementer's roles, or a Distill Task's one. */
const familyRoleLines = (task: Task, ownership: OwnedInvariant): readonly string[] =>
  match(taskRoleOf(task))
    .with("authored", () => roleLines(task.file_list ?? [], ownership))
    .with("distill", () => distillRoleLines(task.file_list ?? [], ownership))
    .exhaustive();

/** One owned Invariant's block: its statement, the Task's roles, then the whole family, so a sibling sees its owner and its peers. */
function familyBlock({ id, title, statement, ownership }: OwnedFamily, roles: readonly string[]): string {
  const { owner, siblings, matrixTest } = ownership;
  return [
    `**${id}: ${title}**`,
    ...(statement === null ? [] : [statement]),
    "",
    "**Your role:**",
    ...roles,
    "",
    `**Owner module:** \`${owner}\``,
    siblings.length === 0
      ? "**Sibling entry points:** none"
      : ["**Sibling entry points:**", ...siblings.map(({ path, note }) => `- \`${path}\`${note === null ? "" : ` — ${note}`}`)].join("\n"),
    `**Matrix test:** \`${matrixTest}\``,
  ].join("\n");
}

/**
 * The ownership guidance for every owned Invariant whose family this Task
 * plays a role in. Stamped: each touched obligation, in stamp order, with its
 * owner duties (`ownerDuties`). Plan: each owned plan Invariant the Task
 * plays a role in, in plan order, with no duty; unowned and malformed
 * Invariants name no files, so they never render (plan validation has already
 * refused a malformed one). A stamp that agrees with the plan renders the
 * plan's blocks byte for byte, followed by each one's duties.
 */
function invariantOwnership(
  task: Task,
  roster: readonly Task[],
  contracts: readonly AcceptanceContract[],
  source: InvariantOwnershipSource,
): string {
  const blocks = match(source)
    .with({ kind: "stamped" }, ({ touched }) => {
      const schedule = dutySchedule(task, roster, contracts);
      return touched.map((obligation) => {
        const family = familyOfObligation(obligation);
        return `${familyBlock(family, familyRoleLines(task, family.ownership))}\n\n${ownerDuties(obligation, schedule)}`;
      });
    })
    .with({ kind: "plan" }, ({ invariants }) => invariants.flatMap(({ id, title, statement, ownership }) => {
      if (ownership.kind !== "owned") return [];
      const roles = familyRoleLines(task, ownership);
      return roles.length === 0 ? [] : [familyBlock({ id, title, statement, ownership }, roles)];
    }))
    .exhaustive();
  return blocks.length === 0 ? NO_INVARIANT_OWNERSHIP : blocks.join("\n\n");
}

const quoted = (path: string): string => `\`${path}\``;

/**
 * Where the Task stands in the family schedule (`obligations.ts`), read with
 * the gate's own inputs: the Wave, the roster that decides what is due, and
 * the contract Tasks (`contractTaskIdsOf`) whose change owes nothing.
 */
type DutySchedule = Readonly<{ task: Task; roster: readonly Task[]; contractTaskIds: ReadonlySet<string> }>;

function dutySchedule(task: Task, roster: readonly Task[], contracts: readonly AcceptanceContract[]): DutySchedule {
  return {
    task,
    roster: roster.some(({ id }) => id === task.id) ? roster : [...roster, task],
    contractTaskIds: contractTaskIdsOf({ acceptance_contracts: contracts }),
  };
}

/** What the matrix test must import by `wave`: the owner, then the siblings due by then (already quoted). */
function coverageTargets({ invariant, owner, siblings }: OwnerObligation, dueSiblings: readonly string[], wave: number): string {
  if (siblings.length === 0) return `the owner module ${quoted(owner)} (${invariant} declares no sibling entry point)`;
  if (dueSiblings.length === 0) return `the owner module ${quoted(owner)}; no sibling entry point is due by Wave ${wave}`;
  return `the owner module ${quoted(owner)} and every sibling entry point due by Wave ${wave}: ${dueSiblings.join(", ")}`;
}

/**
 * The owner duties the Wave Gate holds an owned Invariant's family to (plan
 * AD-10, FR-027): sibling coverage of the matrix test over the paths due by
 * the Task's Wave (`duePaths`), then mutation verification of the owner's
 * changed lines, or the declared exemption. A contract Task's stub owes
 * neither, so its brief says when verification starts instead; a Wave the
 * gate does not owe (`owesInWave`) is told so before the duties it will owe.
 * A Distill Task owes none of them and is told what its moves are judged by
 * (`distillOwnerNote`).
 */
function ownerDuties(obligation: OwnerObligation, schedule: DutySchedule): string {
  const { invariant } = obligation;
  if (schedule.contractTaskIds.has(schedule.task.id)) {
    return `**Owner duties (${invariant}):** none in this Wave. You are a contract Task, so your change to this family is a ` +
      `compiling stub, and a stub owes no owner verification. The Wave Gate verifies ${invariant} from the first Wave in which ` +
      "an implementation Task changes its owner or a sibling.";
  }
  return match(taskRoleOf(schedule.task))
    .with("authored", () => implementerOwnerDuties(obligation, schedule))
    .with("distill", () => distillOwnerNote(obligation))
    .exhaustive();
}

/** The coverage and mutation duties of an implementation Task that is no contract Task. */
function implementerOwnerDuties(obligation: OwnerObligation, { task, roster, contractTaskIds }: DutySchedule): string {
  const { invariant, owner, siblings, matrixTest, mutation } = obligation;
  const due = new Set(duePaths(roster, task.wave, obligation));
  const quotedSiblings = (isDue: boolean): readonly string[] =>
    siblings.filter(({ path }) => due.has(path) === isDue).map(({ path }) => quoted(path));
  const laterSiblings = quotedSiblings(false);
  const owed = owesInWave(roster, contractTaskIds, task.wave, obligation)
    ? ""
    : `Wave ${task.wave} owes no owner verification for ${invariant}: no Task of it other than a contract Task changes the ` +
      "owner or a sibling, or the owner is not due yet. These duties bind from the first Wave that does. ";
  const later = laterSiblings.length === 0
    ? ""
    : ` Later Waves add ${laterSiblings.join(", ")}; the matrix test imports each one in the Wave that adds it, so this Wave's gate does not require them.`;
  const coverage = `**Owner duties (${invariant}):** ${owed}the matrix test ${quoted(matrixTest)} must import ` +
    `${coverageTargets(obligation, quotedSiblings(true), task.wave)}. ` +
    `The Wave Gate checks that its imports, followed through re-exports, reach each of them.${later}`;
  const mutationDuty = match(mutation)
    .with({ kind: "verify" }, () =>
      `The owner's lines changed in the Wave, in ${quoted(owner)}, will be mutation-verified: every mutant the fixed ` +
      `operator set makes of them must be killed by ${quoted(matrixTest)}.`)
    .with({ kind: "exempt" }, ({ reason }) =>
      `${invariant} declares a mutation exemption, so ${quoted(owner)} is exempt from mutation verification; ` +
      `the declared reason: ${reason}. Sibling coverage still applies.`)
    .exhaustive();
  return `${coverage}\n\n${mutationDuty}`;
}

/**
 * What Owner Verification means to a Distill Task (ADR-0068). The Wave's
 * implementation Tasks owe the duties; the Wave Gate still judges the bytes
 * the pass leaves, so the note names what a move in the family can break.
 */
function distillOwnerNote({ invariant, owner, matrixTest, mutation }: OwnerObligation): string {
  const judged = match(mutation)
    .with({ kind: "verify" }, () =>
      `every line you change in ${quoted(owner)} is one of the owner's lines changed in the Wave, and each mutant the fixed ` +
      `operator set makes of it must be killed by ${quoted(matrixTest)}. Leave a line alone when you cannot see a test that pins it.`)
    .with({ kind: "exempt" }, ({ reason }) =>
      `${invariant} declares a mutation exemption, so ${quoted(owner)} is not mutation-verified; the declared reason: ${reason}.`)
    .exhaustive();
  return `**Owner Verification (${invariant}):** owed by this Wave's implementation Tasks, not by your pass. The Wave Gate ` +
    `still checks that the imports of ${quoted(matrixTest)}, followed through re-exports, reach the family, so keep every export ` +
    `and re-export it reaches them through. And ${judged}`;
}

/**
 * Who writes a contract's stubs (G2 AD-9, FR-041, ADR-0056). The engine
 * writes them at the contract Task's stop exactly when the contract freezes a
 * types file and the TaskGraph stamps at least one export binding to it — the
 * rule the stop applies (`stubbedContracts`). A `Types file: none` contract, a
 * types file nothing is bound to, and a graph populated before export
 * bindings were stamped all leave the stubs to the contract Task.
 */
export type ContractStubAuthor = Readonly<{ kind: "engine" }> | Readonly<{ kind: "contract-task" }>;

export function contractStubAuthor(contract: AcceptanceContract, stamp: readonly ExportBinding[] | undefined): ContractStubAuthor {
  return contract.types.kind === "file" && (stamp ?? []).some((binding) => binding.contract === contract.id)
    ? { kind: "engine" }
    : { kind: "contract-task" };
}

/** The contract Task's instructions: write the frozen surface, so that the
 *  contract Wave's gate observes every acceptance testcase RED, and — unless
 *  the engine writes them (`contractStubAuthor`) — the stubs its tests import. */
function contractTaskBlock(contract: AcceptanceContract, stubs: ContractStubAuthor): string {
  return [
    `**${contract.id}: ${contract.title}** — you are its contract Task.`,
    contract.statement,
    "",
    "Write the frozen surface, and nothing that implements it:",
    contract.types.kind === "file"
      ? `- Types file \`${contract.types.path}\` — declarations only: the types, interfaces, sealed ADTs and function signatures consumers import. No logic: its bytes freeze.`
      : `- No shared types file: ${contract.types.reason}`,
    "- Acceptance tests — dedicated files. Name every testcase after the Requirement it decides, and give every declared anchor of a file at least one testcase.",
    `  ${ANCHOR_RULE_BRIEF}`,
    "  Every testcase in an acceptance file must fail, too: a check of the test's own helpers, or of anything else that already works, belongs in another test file.",
    "  When the project declares an affected runner, the engine applies both rules to your acceptance testcases when you stop and keeps you working while one breaks either.",
    "  Each file and its declared anchors, the only ids its testcases may anchor:",
    ...contract.acceptance.map(({ path, anchors }) => `  - \`${path}\` — ${anchors.join(", ")}`),
    ...(contract.supportedDomain === null
      ? []
      : [`- Supported domain: \`${contract.supportedDomain}\` holds the supported/unsupported table, and the relevant laws, as test cases.`]),
    ...runtimeSeamLines(contract.runtimeSeams ?? []),
    match(stubs)
      .with({ kind: "engine" }, () =>
        "- The engine writes the stubs, not you. Every file the plan's `**Export bindings:**` bind to this contract gets its canonical stub " +
        "when you stop, before the stop checks: generated from your types file, each bound export typed by its frozen alias, with a body " +
        "that throws its `unimplemented: <name>` marker. The acceptance tests therefore import real modules and FAIL by that throw — never " +
        "by a missing import. Do not write a bound file: it belongs to the Task that implements it, and the engine never modifies a file " +
        "you or anyone else has changed. Anything else the tests import must exist when they run. A test that fails any other way (a null helper, " +
        "a generator that can produce no value, a time limit) is broken, not RED. When the engine wrote every stub and the project declares an affected runner, it keeps you working on such a test.")
      .with({ kind: "contract-task" }, () =>
        "- Stub every function the acceptance tests import, in this Task's other files, so the tests compile and FAIL by assertion or by a thrown \"not implemented\" — never by a missing import or a file that fails to load.")
      .exhaustive(),
    "",
    "Your Wave Gate passes only if every acceptance testcase is collected and fails, and nothing else fails. It then freezes these files: no later Task may change them, and only an operator Contract Revision can. Do not implement the behavior.",
  ].join("\n");
}

/** The rule a contract Task's acceptance files are held to when its contract
 *  declares runtime seams (ADR-0088, ADR-0109), and how a seam a later Wave
 *  writes is deferred rather than refused (ADR-0140). */
export const RUNTIME_SEAM_RULE_BRIEF = [
  "  Each acceptance file, read with its Acceptance Support Modules, must name every seam above in code: a comment or a string does not count. " +
    "Otherwise the engine refuses your Wave Gate before any reviewer runs, and refuses the freeze.",
  "  An Acceptance Support Module is a module the acceptance file imports by a static relative path that resolves inside the file's own directory, " +
    "when that directory lies under a test directory (`test`, `tests`, `__tests__`, `spec` or `specs`): a shared world builder belongs there. " +
    "A production module the file imports never counts.",
  "  When a Task of a later Wave writes the world or the modules that reach a seam, do not import a module that does not exist yet: " +
    "that is a collection error, which a RED freeze refuses. Import a support module that exists when your Wave Gate runs, such as a typed stub " +
    "that throws until it is implemented (write it only if it is in your file list), and that the later Task lists in its file_list. " +
    "The freeze then defers the seams it cannot name yet, and the first Wave Gate that judges this contract GREEN checks every seam and refuses while one is missing.",
].join("\n");

/** The contract Task's runtime-seam lines: each declared seam and the rule; none when the contract declares none. */
function runtimeSeamLines(seams: readonly RuntimeSeam[]): readonly string[] {
  if (seams.length === 0) return [];
  return [
    "- Runtime seams — the production path the acceptance tests must run through:",
    ...seams.map(({ symbol, source }) => `  - \`${symbol}\`${source === null ? "" : ` — ${source}`}`),
    RUNTIME_SEAM_RULE_BRIEF,
  ];
}

/** A Task that writes a support module a contract's deferred seam check
 *  waits on (ADR-0140): which seams that file must reach, and by when. */
function deferredSeamOwnerBlock(contract: AcceptanceContract, task: Task): readonly string[] {
  const files = (contract.runtimeSeamDeferral?.files ?? []).flatMap((file) => {
    const modules = file.owners.filter(({ task: owner }) => owner === task.id).map(({ module }) => `\`${module}\``);
    return modules.length === 0 ? [] : [`- ${modules.join(", ")}, a support module of \`${file.path}\`: ${file.seams.map((seam) => `\`${seam}\``).join(", ")}`];
  });
  if (files.length === 0) return [];
  return [[
    `**${contract.id}: ${contract.title}** — its runtime-seam check was deferred to the Tasks writing its acceptance support modules, you among them (ADR-0140).`,
    "Each acceptance file, read with its support modules, must name these seams in code by the time the contract is first judged GREEN; that Wave Gate refuses its completion while one is missing:",
    ...files,
  ].join("\n")];
}

/** A claimant's instructions: the frozen paths are read-only, and the
 *  testcases deciding its claims must pass at its Wave Gate. */
function claimantBlock(contract: AcceptanceContract, claims: readonly string[]): string {
  const roster = contract.freeze.state === "frozen" ? contract.freeze.roster : [];
  const mine = roster.filter(({ anchors }) => anchors.some((anchor) => claims.includes(anchor)));
  return [
    `**${contract.id}: ${contract.title}** — you complete ${claims.join(", ")} (contract Task ${contract.contractTask}).`,
    contract.statement,
    "",
    "Frozen — read them, never write them; a write fails your byte-scope proof:",
    ...frozenPaths(contract).map((path) => `- \`${path}\``),
    "",
    mine.length > 0
      ? ["Turn these acceptance testcases green; your Wave Gate requires them passing:",
          ...mine.map(({ name, file }) => `- \`${name}\` (\`${file}\`)`)].join("\n")
      : `Turn green every acceptance testcase that names ${claims.join(", ")}; your Wave Gate requires them passing.`,
    "Testcases of Requirements completed in later Waves may still fail. If an acceptance test is wrong, send a `contract-wrong` Problem Report and stop: only an operator Contract Revision changes a frozen file.",
    "When the project declares an acceptance runner, the engine runs these testcases when you stop and keeps you working while one you owe still fails.",
  ].join("\n");
}

/** A red-window bystander's note: which pending failures are not its own. The
 *  waiver sentence appears only when the engine stamped the waiver — a Task
 *  that authored its own regression waiver keeps that reason. */
function bystanderBlock(contract: AcceptanceContract, task: Task): string {
  const files = contract.acceptance.map(({ path }) => `\`${path}\``).join(", ");
  return `**${contract.id}: ${contract.title}** — its acceptance testcases in ${files} may still fail in a full-suite run until the Tasks completing ${coveredAnchors(contract).join(", ")} land. ` +
    redWindowGuidance(taskVerificationPolicy(task).regression);
}

/** What a claimant or a Task in the red window is told of a Late Contract, up to the first gate that judges it (ADR-0227); nothing without the plan's reason. */
function lateContractBlock(contract: AcceptanceContract, contracts: readonly AcceptanceContract[], task: Task, tasks: readonly Task[]): readonly string[] {
  const unjudged = unjudgedWaves(contract, { acceptance_contracts: contracts, tasks });
  if (contract.lateReason === undefined || !isLate(unjudged) || task.wave > unjudged.judgedFrom) return [];
  return [
    `**${contract.id} is judged late:** ${renderUnjudgedWaves(unjudged)}. The plan's reason: "${contract.lateReason}" ` +
    "What an earlier Wave got wrong shows only there, so compare what you write with the contract's statement and tests yourself.",
  ];
}

/**
 * What a red-window Task does about the pending failures, by the regression
 * arm it carries. A `distill-pass` Task is judged by its own final run
 * (ADR-0068), so that run must leave the pending testcases out; every other
 * Task leaves them to the Wave Gate's suite.
 */
function redWindowGuidance(regression: VerificationPolicy["regression"]): string {
  const waiver = regression.kind === "waived" ? regression.reason : null;
  if (waiver === DISTILL_PASS) {
    return "Your pass is judged by your own final run, and a run that includes a failing testcase is a failed run: the engine " +
      "then restores your edits. Run the tests that cover your files without these acceptance files. " +
      "A failure anywhere else after one of your moves means the move changed behaviour: undo it.";
  }
  const waived = waiver === ACCEPTANCE_RED_WINDOW
    ? `Your regression run is waived for that reason (\`${ACCEPTANCE_RED_WINDOW}\`); the Wave Gate's suite judges everything else.`
    : "The Wave Gate's suite, which knows which testcases are pending, judges them.";
  return `${waived} Failures anywhere else are yours to fix.`;
}

/**
 * The Task's role in every Acceptance Contract — its contract Task, a claimant
 * of a Requirement it covers, or a Task inside its red window — read from the
 * one role rule, and the instructions its proof and Wave Gate hold it to. A
 * contract Task's stub duty is decided from the graph's export-binding stamp.
 */
function acceptanceContractSection(
  task: Task,
  contracts: readonly AcceptanceContract[],
  roster: readonly Task[],
  stamp: readonly ExportBinding[] | undefined,
): string {
  const tasks = roster.some(({ id }) => id === task.id) ? roster : [...roster, task];
  const blocks = contracts.flatMap((contract) => [
    ...match(contractRole(contract, task, tasks))
      .with({ kind: "contract-task" }, () => [contractTaskBlock(contract, contractStubAuthor(contract, stamp))])
      .with({ kind: "claimant" }, ({ anchors }) => [claimantBlock(contract, anchors), ...lateContractBlock(contract, contracts, task, tasks)])
      .with({ kind: "red-window" }, () => [bystanderBlock(contract, task), ...lateContractBlock(contract, contracts, task, tasks)])
      .with({ kind: "none" }, () => [])
      .exhaustive(),
    ...deferredSeamOwnerBlock(contract, task),
  ]);
  return blocks.length === 0 ? NO_ACCEPTANCE_CONTRACT : blocks.join("\n\n");
}

/** Literal substituted for `{frozen_signatures}` on a TaskGraph populated before export bindings were stamped. */
export const NO_EXPORT_BINDING_STAMP =
  "None — the TaskGraph was populated before export bindings were stamped, so the engine writes no skeletons for this run.";
/** Literal substituted for `{frozen_signatures}` when the Task owns no production file. */
export const NO_PRODUCTION_FILES = "None — this Task owns no production file, so it has no skeleton outcome.";
/** Literal substituted for `{frozen_signatures}` when the observed TaskGraph does not hold the Task. */
export const TASK_NOT_OBSERVED = "None — the TaskGraph its skeletons were observed in does not hold this Task, so it has no skeleton outcome.";

/**
 * The section's lead by Task role. A Distill Task's files (ADR-0068) are its
 * scope, not its work, and their skeletons are filled.
 */
const FROZEN_SIGNATURES_LEADS: Readonly<Record<TaskRole, string>> = {
  authored:
    "Each production file you own, with its skeleton outcome and the exports bound to it. An outcome not yet recorded is what the " +
    "engine does when it registers this attempt: it writes each missing bound skeleton before your attempt starts, may refresh a " +
    "skeleton that is still the engine's untouched bytes, and never modifies a file you or anyone else has changed.",
  distill:
    "Each production file in your scope, with its skeleton outcome and the exports bound to it. The Tasks that own these files " +
    "implemented them before your pass, so an outcome here is a record of what the file is, never a skeleton for you to fill.",
};

const renderFrozenAdt = (adt: FrozenAdt): string =>
  match(adt)
    .with({ kind: "discriminated-union" }, ({ name, discriminant, tags }) =>
      `${quoted(name)} (discriminated union on ${quoted(discriminant)}: ${tags.map(quoted).join(", ")})`)
    .with({ kind: "brand" }, ({ name }) => `${quoted(name)} (brand)`)
    .with({ kind: "sealed-interface" }, ({ name, variants }) => `${quoted(name)} (sealed interface: ${variants.map(quoted).join(", ")})`)
    .with({ kind: "record" }, ({ name }) => `${quoted(name)} (record)`)
    .exhaustive();

/** One in-scope contract's frozen ADTs and the import rule (FR-015..FR-017), or why they could not be read. */
function frozenAdtParagraph(contract: AcceptanceContract, surface: DomainResult<FrozenSurface, string> | undefined): string {
  const typesFile = contract.types.kind === "file" ? ` (${quoted(contract.types.path)})` : "";
  const head = `**Frozen ADTs of ${contract.id}**${typesFile}:`;
  if (surface === undefined) return `${head} its frozen types file was not observed; read its ADTs there before you write any type.`;
  if (!surface.ok) return `${head} the frozen types file could not be read (${surface.error}); registration refuses the spawn until it is repaired.`;
  if (surface.value.adts.length === 0) return `${head} none — the types file freezes no algebraic data type.`;
  return `${head} ${surface.value.adts.map(renderFrozenAdt).join(", ")}. Import each from the types file. Never re-declare one ` +
    "(no local type, interface, class or record of that name), and never re-list a union's or sealed interface's variants in a " +
    "local union or sealed type: settlement refuses either (`declared-artifact-contract-violated`).";
}

/**
 * The frozen-signature rule (FR-024) over the aliases the Task's bound exports
 * are typed by, then what the Task does with the bodies: an implementer
 * replaces each skeleton body and its marker; a Distill Task (ADR-0068) meets
 * bodies their owning Tasks already wrote, and may simplify only those.
 */
function frozenSignatureRules(task: Task, bindings: readonly ExportBinding[]): string {
  const aliases = [...new Set(bindings.flatMap(({ exports }) => exports.map(({ alias }) => alias)))];
  const frozen = `**Frozen signatures.** The bound exports' signatures are frozen: keep each export's name, typed by its frozen ` +
    `alias (${aliases.map(quoted).join(", ")}) from its contract's types file; never rename, delete or re-type one.`;
  return match(taskRoleOf(task))
    .with("authored", () =>
      `${frozen} Each skeleton ` +
      "body throws its `unimplemented: <name>` marker: replace every body, and remove every `unimplemented: <name>` marker — none " +
      "may remain at completion. Settlement refuses a deleted, renamed, retyped or still-unimplemented bound export " +
      "(`declared-artifact-contract-violated`).")
    .with("distill", () =>
      `${frozen} The Tasks that own these files already replaced every skeleton body: simplify a body, never its signature. ` +
      "Settlement refuses a deleted, renamed or retyped bound export (`declared-artifact-contract-violated`), and the engine " +
      "then restores your edits.")
    .exhaustive();
}

/** The stage-two problems of the Task's bindings (AS-051): registration refuses its spawn until each is repaired. */
const unresolvedBindingsParagraph = (unresolved: readonly UnresolvedSkeletonBinding[]): string =>
  "**Unresolved export bindings.** Registration refuses this Task's spawn while a frozen types file does not resolve " +
  `one of its export bindings: ${unresolved.map(({ message }) => message).join("; ")}. Do not work around it: only an ` +
  "operator Contract Revision (helper revise-contract), or a re-planned binding, repairs it.";

/**
 * The Frozen Signatures section (G2 FR-024, FR-040; an INV-4 and INV-5
 * sibling). Per production file, its skeleton outcome — recorded or
 * projected through `taskSkeletonOutcomes`, the one derivation status shows —
 * with every stale flag, and the bound exports with their frozen aliases.
 * Then the duties `conformanceScope` owes: the frozen-signature and marker
 * rules when the scope binds an export, and each in-scope contract's frozen
 * ADTs to import. A Task the scope exempts owes no duty, and is shown only
 * its outcomes. Then every stage-two problem of the Task's bindings, the
 * same lines `helper orchestration status` blocks the spawn on. A file_list
 * entry that is not a repository path (ADR-0142) is listed as not observed.
 * Last, on a stamped graph whose plan could not be checked against the stamp,
 * that note.
 */
export function renderFrozenSignatures(task: Task, input: FrozenSignaturesInput): string {
  if (input.graph.export_bindings === undefined) return NO_EXPORT_BINDING_STAMP;
  const body = stampedFrozenSignatures(task, input);
  return match(input.planBindings)
    .with({ kind: "agrees" }, () => body)
    .with({ kind: "unchecked" }, ({ reason }) => `${body}\n\n${uncheckedPlanBindingsParagraph(reason)}`)
    .exhaustive();
}

/** A stamped graph whose plan could not be compared with the stamp (`PlanBindingCheck` `unchecked`). */
const uncheckedPlanBindingsParagraph = (reason: string): string =>
  `**Export bindings unchecked.** ${reason}, so the engine could not check that the plan's \`**Export bindings:**\` still ` +
  "agree with the TaskGraph stamp. Everything above comes from the stamp; if the plan you read binds differently, stop and " +
  "report it instead of following either.";

/** What `conformanceScope` owes, narrowed once: the Task's bound exports, and the duty paragraphs they and the in-scope contracts carry. */
type FrozenDuties = Readonly<{ bindings: readonly ExportBinding[]; paragraphs: readonly string[] }>;

const frozenDuties = (graph: TaskGraph, task: Task, surfaces: FrozenSignaturesInput["surfaces"]): FrozenDuties =>
  match(conformanceScope(graph, task))
    .with({ kind: "owed" }, ({ bindings, contracts }): FrozenDuties => ({
      bindings,
      paragraphs: [
        ...(bindings.length === 0 ? [] : [frozenSignatureRules(task, bindings)]),
        ...contracts.map((contract) => frozenAdtParagraph(contract, surfaces.get(contract.id))),
      ],
    }))
    .with({ kind: "not-owed" }, (): FrozenDuties => ({ bindings: [], paragraphs: [] }))
    .exhaustive();

/** The section's body over a graph that stamps export bindings. */
function stampedFrozenSignatures(task: Task, { graph, observations, surfaces, unresolved }: FrozenSignaturesInput): string {
  const outcomes = taskSkeletonOutcomes(graph, task.id, observations);
  if (!outcomes.ok) return TASK_NOT_OBSERVED;
  const files = outcomes.value;
  // An entry that is not a repository path (ADR-0142) was never observed; it is stated, never a refusal.
  const notPathLines = notPathEntries([task]).map(({ entry, reason }) => `- ${quoted(entry)} — ${notObservedOutcome(reason)}`);
  if (files.length === 0) return [NO_PRODUCTION_FILES, ...notPathLines].join("\n");
  const { bindings, paragraphs } = frozenDuties(graph, task, surfaces);
  const stale = staleSkeletons(graph);
  const fileLines = files.flatMap(({ path, outcome }) => {
    const flag = stale.find((entry) => samePlanPath(entry.path, path));
    const exports = bindings.filter((binding) => samePlanPath(binding.path, path))
      .flatMap(({ contract, exports: bound }) => bound.map(({ name, alias }) => `  - \`${name}: ${alias}\` (${contract})`));
    return [`- ${quoted(path)} — ${renderSkeletonOutcome(outcome)}${flag === undefined ? "" : `; ${renderStaleSkeleton(flag)}`}`, ...exports];
  });
  return [
    FROZEN_SIGNATURES_LEADS[taskRoleOf(task)],
    [...fileLines, ...notPathLines].join("\n"),
    ...paragraphs,
    ...(unresolved.length === 0 ? [] : [unresolvedBindingsParagraph(unresolved)]),
  ].join("\n\n");
}

/** The I6 failure kinds the Task's next attempt inherits, in receipt order; null when it is no retry or inherits none. */
function inheritedRedThenGreenFailures(task: Task): NonEmpty<RedThenGreenFailureKind> | null {
  // Reads the receipt's failure kinds, never the appendix, so no stamp is measured against.
  const disposition = deriveImplementationRetryDisposition(task, undefined);
  return disposition.kind === "retry" ? nonEmpty(disposition.context.failureKinds.filter(isRedThenGreenFailureKind)) : null;
}

/**
 * Whether an earlier attempt of the Task began and none ever implemented it:
 * each failed, was blocked or was interrupted. A Task that was implemented once
 * and returned is left out: its proof baseline predates work that was proven,
 * which no first resort may rewind (ADR-0210). The receipts say so;
 * `revalidation_required` does not, since a blocked attempt sets it too.
 */
const hasUnsettledPredecessor = ({ active_implementation_attempt: live, implementation_attempt_history: history = [] }: Task): boolean =>
  (live !== undefined || history.length > 0) && history.every(({ transition }) => transition !== "implemented");

/** The shell's two reads for the I6 repair, each made only when the choice needs it. */
export type RepairReads = Readonly<{
  /** The commit the repair restores from. */
  startCommit: () => RestoreSourceRead;
  /** The bytes the Task's next attempt starts from. */
  nextAttempt: () => ArtifactBaseline<"declared-artifact">;
}>;

/**
 * The I6 repair a brief renders and what it restores from, and the one home of
 * that choice (ADR-0158, ADR-0210): after an inherited I6 failure, always; for
 * a Task that owes I6 and whose earlier attempts never settled it, when its own
 * implementation files no longer hold their proof-baseline bytes. Every other
 * brief renders none, and a Task with no earlier attempt reads nothing.
 */
export function restoreSourceFor(
  task: Task,
  graph: Pick<TaskGraph, "tasks" | "verification_manifest">,
  reads: RepairReads,
): I6Repair {
  const failures = inheritedRedThenGreenFailures(task);
  if (failures !== null) return Object.freeze({ kind: "after-i6-failure", failures, source: reads.startCommit() });
  const duty = redThenGreenDuty(task, graph.verification_manifest);
  if (duty.kind !== "owed" || !hasUnsettledPredecessor(task)) return NO_I6_REPAIR;
  const files = changedSinceProofBaseline({
    taskId: task.id,
    implementationFiles: classifyDeclaredTaskFiles(task, duty.testFiles).implementationFiles,
    roster: authoredTasks(graph.tasks),
    proofBaseline: proofBaselineOf(task),
  }, reads.nextAttempt());
  return files === null ? NO_I6_REPAIR : Object.freeze({ kind: "predecessor-work", files, source: reads.startCommit() });
}

/** The last step of the repair of a predecessor's work. */
const WRITE_WORK_BACK = "3. Then write the implementation back with your file tools, correcting what is wrong in it, and run your tests green. " +
  "Files put back by a shell copy show no implementation write.";

/**
 * How an attempt that finds a predecessor's work in `files` shows red: by a new
 * failing test, or by the repair, whose steps are `repairSteps`. `whyNoRepair`
 * says why the repair returns none of `files`, or is null when it returns any;
 * without one to offer, the brief names neither the repair nor a call.
 */
function predecessorWorkLines(files: NonEmpty<string>, whyNoRepair: string | null, repairSteps: readonly string[]): readonly string[] {
  const found = "**Work an earlier attempt left (ADR-0210).** An earlier attempt of this Task never settled it, and these implementation files no longer hold " +
    `the bytes your Task started from: ${files.map((path) => `\`${path}\``).join(", ")}. Read them first. Its red never counts for this attempt, so show the order yourself`;
  const missing = "Add a test that fails against the files as they are and that the missing work makes pass. That is your red: leave the files alone until you have it";
  const stop = "write nothing, stop, and say so in your result: the operator decides what happens next. Never break a test or a file to get a red.";
  if (whyNoRepair !== null) {
    return [
      `${found}. ${missing}.`,
      `Loom cannot take these files back to where your Task started: ${whyNoRepair}. They may hold work that predates your Task, so never restore, delete or rewrite one wholesale.`,
      `If the work is complete, so that no honest test fails, ${stop}`,
    ];
  }
  return [
    `${found}, in one of two ways:`,
    `- **Work is still missing.** ${missing}, and do not run the call below.`,
    "- **The work is complete, so no honest test fails.** Take the files back to where your Task started and prove the work again:",
    ...repairSteps,
    `If neither way is open to you, ${stop}`,
  ];
}

/**
 * The repair a retry owes after an I6 failure (AD-7, ADR-0158). I6 is judged
 * per attempt epoch and the order lies in the past, so a retry that keeps its
 * predecessor's implementation can never show red: it returns the Task's
 * implementation files to its proof baseline (`baselineRestoreCommand`, a
 * Bash call, which mints no FileWrite), observes red, and only then
 * implements. `restorePlan` (`i6-restore-scope.ts`) decides each file from
 * recorded facts, and `restoreInstructions` says what the call does: a shared
 * file holds another Task's work, often uncommitted; a file of the Task's own is deleted
 * only when its proof baseline records it absent, and restored from the start
 * commit only when that commit holds exactly its proof-baseline bytes. Every
 * other file stays as it is, and the retry shows red for it with a new
 * failing test against its current bytes. A Task populated without a start
 * commit restores from the commit `HEAD` named when the shell read it, and the
 * brief says so.
 *
 * An attempt that finds an unsettled predecessor's work instead (ADR-0210) is
 * given the same repair as the second of two ways to show red, when it returns
 * any of that work (`predecessorWorkLines`).
 */
export function redThenGreenRemedy(
  task: Task,
  classification: TestFileClassification,
  { repositoryRoot, roster, i6Repair }: Pick<ImplementationBriefInput, "repositoryRoot" | "roster" | "i6Repair">,
): readonly string[] {
  const planFrom = (source: RestoreSourceRead): RestorePlan => restorePlan({
    taskId: task.id,
    startSha: task.start_sha,
    implementationFiles: classification.implementationFiles,
    roster: authoredTasks(roster),
    proofBaseline: proofBaselineOf(task),
    source,
  });
  const stepsOf = (plan: RestorePlan, implement: string): readonly string[] => [
    ...restoreInstructions(plan, task.start_sha, repositoryRoot),
    `2. Run your tests and observe red: ${TESTCASE_RED}${createdFilesRed(classification.createdImplementationFiles)}`,
    implement,
  ];
  return match(i6Repair)
    .returnType<readonly string[]>()
    .with({ kind: "none" }, () => [])
    .with({ kind: "after-i6-failure" }, ({ failures, source }) => [
      "",
      `**I6 repair for this retry.** The previous attempt failed I6 (${failures.map((kind) => `\`${kind}\``).join(", ")}). ` +
        "This attempt is judged on its own ledger epoch, so it must show the order afresh:",
      ...stepsOf(planFrom(source), "3. Then implement, and run your tests green."),
    ])
    .with({ kind: "predecessor-work" }, ({ files, source }) => {
      const plan = planFrom(source);
      return ["", ...predecessorWorkLines(files, whyNoneReturns(plan, files, task.start_sha), stepsOf(plan, WRITE_WORK_BACK))];
    })
    .exhaustive();
}

/** The section of the Test Support Files the Task may change (ADR-0152), only when there are any, so a brief without them reads as before. */
function testSupportFilesLines(support: readonly string[]): readonly string[] {
  if (support.length === 0) return [];
  return [
    "",
    "Test support files (fixtures and helpers under a test root, ADR-0152): change them freely at any step. " +
      "A write to one is never the first implementation write, and no run must execute them.",
    support.map((path) => `- ${path}`).join("\n"),
  ];
}

/**
 * The I6 section's Declared Deletions among the test files (ADR-0134): none
 * when the Task deletes no test file. Settlement drops a deleted test file
 * from the green only once it observes the file gone, so one left on disk is
 * still owed.
 */
function deletedTestFilesLines(deleted: readonly string[]): readonly string[] {
  if (deleted.length === 0) return [];
  return [
    "",
    "Deleted test files (Declared Deletions): delete each one, and never name it in a run. Once it is gone, no run owes it; " +
      "a deleted test file still on disk when the attempt settles is a test file like any other, and the green must pass it.",
    bulleted(deleted, "None."),
  ];
}

/** What an agent in a worktree of its own (ADR-0167) must know of it. */
const OWN_WORKTREE =
  "**Your own worktree (BINDING).** This project gives each attempt at a Task a Git worktree of its own, and you start at its root. " +
  "The paths above are relative to it. An edit outside it is refused, and a shell command must not write to the main tree either: " +
  "Loom would not count such a change as yours. Changes it already holds that you did not make are the main " +
  "tree's uncommitted work, copied in so that you build on it, and on a retry also the previous attempt's version of your files. They need no " +
  "commit, no revert and no report. Do not commit. Loom copies the files above, and only those, to the main tree when your Task settles as implemented.";

/** One declared path as the brief lists it: a Declared Deletion (ADR-0134) or a file this attempt's Proof excuses for staying unchanged (ADR-0174) says so. */
function declaredFileLine(task: Task, path: string): string {
  if (declaredDeletions(task).includes(path)) return `${path} — delete this file (Declared Deletion: the Task removes it from the repository)`;
  return mayStayUnchanged(task.proof.obligations).includes(path)
    ? `${path} — may stay unchanged (May-Change File: edit it only if the work needs it; never make a change just to have one)`
    : path;
}

/** The `{file_list}` section: each declared path, marked when it owes something other than a change. */
function fileListSection(task: Task, manifest: FrozenVerificationManifest | undefined): string {
  const files = bulleted((task.file_list ?? []).map((path) => declaredFileLine(task, path)), "None declared.");
  return isolatesAttempts(manifest) ? `${files}\n\n${OWN_WORKTREE}` : files;
}

/** Why a brief cannot state I6: the duty's own named disagreement. */
type RedThenGreenSectionRefusal = Readonly<{
  kind: Extract<ImplementationBriefError["kind"], "test-file-classification-unavailable">;
  message: string;
}>;

/**
 * The I6 section for a Task whose `redThenGreenDuty` is `owed` (AD-7): its
 * test and implementation files under the frozen classification the duty
 * carries (INV-2), the required order, what counts as a run, and the repair
 * when there is one (`I6Repair`). Null for a Task that owes no I6; each
 * named disagreement refuses the brief instead of omitting the section.
 */
function redThenGreenSection(
  task: Task,
  input: Pick<ImplementationBriefInput, "verificationManifest" | "repositoryRoot" | "i6Repair" | "roster" | "testEvidence">,
): DomainResult<string | null, RedThenGreenSectionRefusal> {
  const { verificationManifest: manifest, repositoryRoot, i6Repair, roster } = input;
  const duty = redThenGreenDuty(task, manifest);
  switch (duty.kind) {
    case "not-owed":
      return { ok: true, value: null };
    case "classification-unfrozen":
      return { ok: false, error: { kind: "test-file-classification-unavailable", message: `${duty.reason}, so the brief cannot name its test files` } };
    case "owed":
      break;
    default: {
      const unreachable: never = duty;
      return unreachable;
    }
  }
  // Nothing is observed at dispatch: every Declared Deletion is read as gone (ADR-0134).
  const classification = classifyDeclaredTaskFiles(task, duty.testFiles);
  const created = classification.createdImplementationFiles;
  return {
    ok: true,
    value: [
      "**I6 red-then-green — BINDING for this Task.** Settlement proves this Task test-first from your attempt's evidence ledger, and only from it, in this order:",
      `1. **Red.** A trusted test run in which ${TESTCASE_RED}` +
        (created.length === 0 ? " A collection or import error with no failing testcase is not red." : createdFilesRed(created)),
      "   The red counts only over implementation bytes you have not yet changed: every implementation file below must hold the bytes it held when this attempt began, or the bytes the Task's proof baseline records (what the I6 repair restores). A red over an implementation file you changed, moved or deleted first is no red (ADR-0127).",
      "2. **First implementation write.** Your first write to any implementation file below, by a file tool or a shell command (a baseline restore of your own files via `git restore` mints no FileWrite and is exempt). Helpers and type files count; writing a test file, or a test support file listed below, never does.",
      "3. **Green.** A later trusted run that exits 0 in which every one of your test files runs at least one testcase and none fails or fails to collect.",
      "",
      "Test files:",
      bulleted(classification.testFiles, "None — your file list matches no test file, so I6 fails with `no-test-files`; send a `scope-need` Problem Report instead of finishing, naming the test file the Task needs (the orchestrator adds it with `helper orchestration rescope-task`)."),
      ...deletedTestFilesLines(classification.deletedTestFiles),
      "",
      "Implementation files:",
      bulleted(classification.implementationFiles, "None."),
      ...testSupportFilesLines(changeableSupportFilesOf(task, frozenRedThenGreenEra(manifest))),
      "",
      input.testEvidence === undefined
        ? "Only ledger runs with an exit code and a parsed structured report count, under every evaluation policy: a run without its report, a chained, piped or redirected run, and transcript test evidence never satisfy a step. " +
          "Run each step's tests as one bare report-writing command, in the forms the final verification table at the top of this brief lists. " +
          "I6 is judged per attempt: an earlier attempt's red never counts for this one."
        : "Only engine runs count for each step: run the red and the green with the engine test run under **Test evidence** below, never with your own test command. " +
          "I6 is judged per attempt: an earlier attempt's red never counts for this one.",
      ...redThenGreenRemedy(task, classification, {
        // The agent starts at its own worktree's root, which does not exist yet when this is rendered.
        repositoryRoot: isolatesAttempts(manifest) ? "." : repositoryRoot,
        roster,
        i6Repair,
      }),
    ].join("\n"),
  };
}

/**
 * The Task mutation check section (ADR-0071) for a Task `taskMutationDuty`
 * says owes the check: the one command, when to run it, what to do with a
 * survivor, and what the stop does with the result. Null for every other
 * Task, so a brief never names a check its Task is exempt from.
 */
function taskMutationSection(
  task: Task,
  { roster, contracts, verificationManifest, commands }: Pick<ImplementationBriefInput, "roster" | "contracts" | "verificationManifest" | "commands">,
): string | null {
  const duty = taskMutationDuty({
    tasks: [...roster.filter(({ id }) => id !== task.id), task],
    verification_manifest: verificationManifest,
    acceptance_contracts: contracts,
  }, task.id);
  if (duty.kind === "off") return null;
  return [
    "**Task mutation check.** Once your tests pass and before your final verification run, run this as one Bash call " +
      `with a timeout of ${TASK_RECORD_CHECK_BASH_TIMEOUT_MS} ms:`,
    `\`${commands.mutationCheck(task.id)}\``,
    `It mutates the lines you changed in the files below (at most ${MUTANT_CAP_PER_TASK} mutants), runs your affected tests against ` +
      "each one in an isolated copy of the workspace, and prints every mutant your tests did not kill, with the test that kills it. " +
      "For each survivor, add that test and run the check again. When no test can tell a mutant from your code (an equivalent " +
      "mutant), name it and say why in your final report.",
    "Any later edit to a file in your file list makes the result stale, so run it after your last edit. The engine reads the result " +
      "when you stop: where the harness can keep you working, a missing, stale or surviving result does, at most " +
      `${TASK_MUTATION_STOP_CHECK_MAX_BLOCKS} times. A result of \`unavailable\` never holds you, nor does \`inconclusive\` ` +
      `(every mutant only ${NO_EVIDENCE_TEXT}; the result says what to look at). The check's own runs are not ` +
      "test evidence, so your final verification run still follows it.",
    "",
    "Files it mutates:",
    bulleted(duty.mutable, "None."),
  ].join("\n");
}

/** One owed obligation as the owner-check section lists it: the Invariant, its matrix test, what it must reach, its mutation half. */
function stopObligationLine({ obligation, due, answers }: StopObligation): string {
  const { invariant, title, matrixTest, owner, mutation } = obligation;
  const mutated = mutation.kind === "verify"
    ? `every mutant of ${quoted(owner)}'s lines changed in this Wave must be killed by it`
    : `${quoted(owner)} is mutation-exempt (${mutation.reason})`;
  return `- ${invariant} (${title}): the matrix test ${quoted(matrixTest)} must import ${due.map(quoted).join(", ")}, and ${mutated}. ` +
    (answers
      ? "You list the matrix test, so its findings are yours to answer."
      : "You do not list the matrix test, so its findings are reported to the orchestrator and do not hold your stop.");
}

/**
 * The Task owner check section (ADR-0092) for a Task `taskOwnerCheckDuty`
 * says owes it: the one command, the Invariants and matrix tests it checks,
 * how to answer a missing path or a survivor, and what the stop does with the
 * result. Null for every other Task.
 */
function taskOwnerCheckSection(
  task: Task,
  { roster, contracts, verificationManifest, ownership, commands }:
    Pick<ImplementationBriefInput, "roster" | "contracts" | "verificationManifest" | "ownership" | "commands">,
): string | null {
  if (ownership.kind !== "stamped") return null;
  // The touched obligations are the stamp as this Task's file list selects it, so the duty reads them as the whole stamp.
  const duty = taskOwnerCheckDuty({
    tasks: [...roster.filter(({ id }) => id !== task.id), task],
    verification_manifest: verificationManifest,
    acceptance_contracts: contracts,
    owner_obligations: ownership.touched,
  }, task.id);
  if (duty.kind === "off") return null;
  return [
    "**Task owner check.** Your Task writes the family of an owned Invariant the Wave Gate verifies. Once your tests pass and " +
      `before your final verification run, run this as one Bash call with a timeout of ${TASK_RECORD_CHECK_BASH_TIMEOUT_MS} ms:`,
    `\`${commands.ownerCheck(task.id)}\``,
    `It runs the Wave Gate's Owner Verification now, each mutant (at most ${MUTANT_CAP_PER_INVARIANT} per Invariant) in an isolated ` +
      "copy of the workspace, and prints what the matrix test misses or lets survive. It checks:",
    ...duty.obligations.map(stopObligationLine),
    ANSWER_OWNER_FINDINGS,
    "Any later edit to the family's files or yours makes the result stale, so run it after your last edit. The engine reads the result " +
      "when you stop: where the harness can keep you working, a missing or stale result, or a finding in a matrix test you list, does, " +
      `at most ${TASK_OWNER_STOP_CHECK_MAX_BLOCKS} times. A red matrix test (often another Task's unfinished work), an infrastructure ` +
      "failure or an `unavailable` result never holds you. The check's own runs are not test evidence.",
  ].join("\n");
}

/** What the engine-run section prints in place of a file when the Task owes no I6 and so has no classified test files. */
export const ENGINE_RUN_FILE_PLACEHOLDER = "<test file>";

/**
 * The test files the engine-run command names: a scoped reopening's frozen
 * ones (it owes no I6, ADR-0093, ADR-0149), a Test-File Task's (ADR-0144), an I6-owing
 * Task's classified ones, or none.
 */
function namedEngineRunFiles(task: Task, manifest: FrozenVerificationManifest | undefined): readonly string[] {
  if (task.reopen_scope !== undefined) return task.reopen_scope.testFiles;
  const testFileTask = testFileTaskOfProof(task.proof.obligations);
  if (testFileTask !== null) return testFileTask;
  const duty = redThenGreenDuty(task, manifest);
  return duty.kind === "owed"
    ? classifyDeclaredTaskFiles(task, duty.testFiles).testFiles
    : [];
}

/**
 * The Test evidence section of a TaskGraph that froze engine-run evidence
 * (loom#198): every run settlement counts (I6's red and green, the final
 * verification run, a distill pass's run) is the engine test run, as one bare
 * Bash call. An I6-owing Task, a Task reopened for tests only and a Test-File
 * Task are given the exact command over their test files; any other Task is given
 * the form, to fill with the test files that cover its change.
 */
function engineRunSection(
  task: Task,
  input: Pick<ImplementationBriefInput, "verificationManifest" | "commands">,
): string {
  const testFiles = namedEngineRunFiles(task, input.verificationManifest);
  const named = testFiles.length > 0;
  const command = input.commands.runTests(named ? testFiles : [ENGINE_RUN_FILE_PLACEHOLDER]);
  return [
    "**Test evidence: engine runs only (BINDING).** This TaskGraph counts only test runs the engine itself ran. " +
      "Every run that proves something (I6's red and green, your final verification run, a distill pass's run) is this one Bash call:",
    `\`${command}\``,
    (named
      ? "Keep one `--files` per test file, as above. "
      : `Replace \`${ENGINE_RUN_FILE_PLACEHOLDER}\` with each test file that covers your change, one \`--files\` per file, as a repository-relative path. `) +
      "Run it exactly as one call, with nothing around it: no `cd ... &&`, no environment prefix, no pipe, redirect, `;` or `&&`. " +
      "It runs the project's frozen affected runner over those files, writes the runner's report, prints the runner's output to stderr, " +
      "and ends with the engine's receipt line, which the evidence ledger records. It exits 0 whenever the runner finished, whatever " +
      "the tests did: read the summary line above the receipt for the result.",
    "Your own test commands (`npx vitest`, `npm test`, `mvn test`, ...) still run and still show you results, but settlement never counts " +
      "them: a Task whose only runs are its own commands fails its test evidence.",
    ...(taskVerificationPolicy(task).newTests.kind === "required" ? [BASELINE_ARM_NOTE] : []),
  ].join("\n");
}

/** What a Task owing new tests needs to know of the baseline arm (ADR-0118). */
const BASELINE_ARM_NOTE =
  "When this call passes a test file that existed at your Task's start SHA and that you changed, it runs that file once more at its " +
  "start-SHA bytes, in an isolated copy of the repository, so it can take about twice as long. Settlement counts as new the testcases the " +
  "runner executed beyond that baseline run, up to how many more testcases it ran: a test counts when the runner ran it, whatever declares " +
  "it, and a test it skipped or never collected, or one that only renames or replaces another, does not. Run it after your last edit to " +
  "the file, so that run is the one settlement reads.";

/**
 * The legacy final-verification section rendered only on TaskGraphs that admit
 * an agent's own test commands (`testEvidence === undefined`). On engine-run
 * graphs (`testEvidence !== undefined`), `{final_verification_run}` renders
 * `ENGINE_RUN_FINAL_VERIFICATION_RUN` instead so the 40-line runner table is
 * never injected into briefs where it does not apply (loom#625).
 */
export const LEGACY_FINAL_VERIFICATION_RUN = [
  "## The final verification run",
  "",
  "Before you finish, run the regression command with the Bash tool if the Verification Policy below says `regression: required`. Skip it only under a typed regression waiver other than `distill-pass`: a distill Task still runs it after its last edit, unless it changed no file. `new_tests` is a separate arm; waiving it never waives the regression run.",
  "",
  "A pass counts only from a run whose structured report the runner itself wrote during that same Bash call. Iterate however you like while working, but make the final run:",
  "",
  "- **One bare command per Bash call.** No `cd … &&`, no `;`, `&&`, `||` or `&`, no pipes (`| tail`, `| tee`), no redirects (`> log`, `2>&1`). A chained, piped, redirected or backgrounded run loses its exit code or its report and is recorded as untrusted. For a sub-project, use the runner's directory flag shown below, never `cd`.",
  "- **A report path that is ABSOLUTE, literal, and fresh.** Put it in an existing directory outside the repository, such as `/tmp`. Bun does not create missing directories, and it still exits 0 when it cannot write the report. Spell the path out literally: `$TMPDIR`, `$(pwd)`, `~` and relative paths are refused or resolve against a different directory. Never put it under `.loom/` or `.claude/`, because the state-file guard blocks that command.",
  "- **A report only the runner writes.** Never create, touch, or write the report file yourself, whether with Write/Edit, `>`, `tee`, or a script. A report the Agent authored can never vouch for a pass.",
  "",
  "The forms the recorder accepts, by runner (`/abs/sub` is the absolute directory of a sub-project, needed only when the tests do not live in your working directory):",
  "",
  "| Runner | Final verification command |",
  "|---|---|",
  "| Bun | `bun test --reporter=junit --reporter-outfile=/tmp/loom-{task_id}-bun.xml`. The command must start with exactly `bun test`, not `bun run test`, `bunx`, or `npm test`, and it needs both options. Sub-project: `bun test --cwd=/abs/sub --reporter=junit --reporter-outfile=/tmp/loom-{task_id}-bun.xml`. |",
  "| Vitest | `npx vitest run --reporter=default --reporter=json --outputFile=/tmp/loom-{task_id}-vitest.json`. The `--outputFile` report must be Vitest JSON; a JUnit `--outputFile` is not read. Sub-project: `npx --prefix /abs/sub vitest run --root /abs/sub --reporter=default --reporter=json --outputFile=/tmp/loom-{task_id}-vitest.json`. `--prefix` runs the sub-project's own installed Vitest (a bare `npx vitest` where none is installed runs whatever version the npx cache holds), and `--root` runs its config and tests. |",
  "| Jest | `npx jest --json --outputFile=/tmp/loom-{task_id}-jest.json` |",
  "| npm / yarn / pnpm script that runs Vitest or Jest | `npm test -- --reporter=default --reporter=json --outputFile=/tmp/loom-{task_id}-vitest.json` (for Jest, pass `--json --outputFile=…` after `--`). Sub-project: `npm test --prefix /abs/sub -- --reporter=default --reporter-json --outputFile=/tmp/loom-{task_id}-vitest.json`. If the script already sets its own reporter or output file, run the runner directly instead. |",
  "| Maven | `mvn test` or `mvn verify`, run from the repository root. Sub-module: `mvn test -pl <module>`. Surefire/Failsafe XML in `target/` is found automatically at the root or one directory below it. |",
  "| Gradle | `./gradlew test` or `./gradlew check`, run from the repository root (sub-project: `./gradlew test -p <dir>`). XML in `build/test-results/test` is found automatically at the root or one directory below it. |",
  "| pytest, cargo, go, dotnet, mix, make | Loom reads no structured report for these. The exit code is still recorded, and a non-zero exit is a trusted failure, but a green run stays untrusted. Run the command bare anyway, and say in your final report that the pass is untrusted. |",
  "",
  "Tests you wrote but did not run through the Bash tool count as failure: the Task shows no pass and the Wave Gate fails.",
].join("\n");

/** Concise final-verification section on engine-run graphs: omits the inapplicable 40-line legacy runner table (loom#625). */
export const ENGINE_RUN_FINAL_VERIFICATION_RUN = [
  "## The final verification run",
  "",
  "This TaskGraph uses **engine-run test evidence only**: run the `helper run-tests` command shown under **Verification Policy** below for every I6 step and for your final verification run (one bare Bash call, no chaining, pipes, redirects, or env prefixes). Your own direct test commands are never trusted for settlement.",
].join("\n");

const LIFECYCLE_MODEL_BULLET =
  "- **Lifecycle (`LC-N` block in your context).** If the machine file is in your file list, you are implementing it: build the statechart or typed reducer exactly as the declared states and transition table specify, and write property tests proving no undeclared transition is representable or accepted. Otherwise you are a consumer: import the machine file, and never re-implement transition logic, duplicate state-name string literals or store lifecycle state outside the machine's types.";

const PIPELINE_MODEL_BULLETS = [
  "- **Pipeline node body (your context references an AuthoredDag node).** Fill only the node body (fetch implementation, `buildInput`, prompt). Never hand-write or edit `defineDag` or graph wiring; it is generated. The node's declared input and output schemas are binding.",
  "- **Pipeline codegen task.** Run the `fugue new --from` command from your plan context. If it fails its validation gauntlet, the authored dag is defective: send a `bug` Problem Report on the dag's file, quote the failure verbatim in your final message, and stop. Never hand-patch generated code to make it pass.",
] as const;

const INVARIANT_MODEL_BULLET =
  "- **Invariants (`INV-N`).** A `checkable` invariant is a lint rule; the linter blocks an edit that violates it. An `advisory` invariant is design guidance and is not enforced. When your files belong to an owned invariant's family, \"Invariant Ownership\" below gives your role.";

const RETRY_EXPLANATION =
  "When this is an exact `LOOM_IMPLEMENTATION_RETRY_CONTEXT` appendix, this is attempt 2 and the failure kinds are the previous attempt's diagnostics: address every one. If it carries a \"Declared-artifact contract violations\" section, fix each listed violation by its stated remedy; a line \"and N more violations not shown\" means the list was cut short, so re-check that whole file against the Frozen Signatures section below.";

const ATTESTATION_EXPLANATION =
  "When it carries a `LOOM_IMPLEMENTATION_ATTESTATION_CONTEXT` appendix, this attempt is an attestation, and the attestation paragraph under Verification Policy governs it instead of the paragraph above: it addresses no failure kind of an earlier attempt, owes no red run, and changes no file, not even for a moment. Run the tests over the files as they are and report.";

const DISTILL_EXPLANATION =
  "When it carries a `LOOM_DISTILL_PASS: 1` appendix, this Task is its Wave's distill pass. The appendix then replaces \"Required Workflow\" below: you implement nothing, write no test and create no file. Where another section of this brief reads as an instruction to implement, the appendix wins.";

const DISTILL_WORKFLOW_LEAD =
  "A distill pass (a `LOOM_DISTILL_PASS: 1` appendix under \"Engine-Issued Implementation Retry Context\") follows that appendix's rules instead of the steps below.\n\n";

function finalVerificationRunSection(taskId: string, testEvidence: EngineRunTestEvidence | undefined): string {
  return testEvidence === undefined
    ? LEGACY_FINAL_VERIFICATION_RUN.replaceAll("{task_id}", taskId)
    : ENGINE_RUN_FINAL_VERIFICATION_RUN;
}

/** Render only the Executable Models bullets relevant to this Task; omit the whole section when none apply (loom#625). */
function executableModelsSection(task: Task, invariantOwnershipText: string): string {
  const planText = task.plan_context ?? "";
  const bullets: string[] = [];
  if (/\bLC-\d+\b/.test(planText)) bullets.push(LIFECYCLE_MODEL_BULLET);
  if (/\b(?:AuthoredDag|fugue)\b/i.test(planText)) bullets.push(...PIPELINE_MODEL_BULLETS);
  if (invariantOwnershipText !== NO_INVARIANT_OWNERSHIP || /\bINV-\d+\b/.test(planText)) {
    bullets.push(INVARIANT_MODEL_BULLET);
  }
  if (bullets.length === 0) return "";
  return [
    "---",
    "",
    "## Executable Models — BINDING",
    "",
    ...bullets,
  ].join("\n");
}

/** Render the dispatch appendix plus ONLY the explanation paragraph(s) for its active marker(s) (loom#625). */
function retryContextSection(appendix: string | null | undefined): string {
  if (appendix === null || appendix === undefined) return NO_RETRY_CONTEXT;
  const explanations: string[] = [];
  if (appendix.includes(IMPLEMENTATION_RETRY_CONTEXT_LABEL)) explanations.push(RETRY_EXPLANATION);
  if (appendix.includes(IMPLEMENTATION_ATTESTATION_CONTEXT_LABEL)) explanations.push(ATTESTATION_EXPLANATION);
  if (appendix.includes(`${DISTILL_APPENDIX_LABEL}:`)) explanations.push(DISTILL_EXPLANATION);
  return explanations.length === 0 ? appendix : [appendix, ...explanations].join("\n\n");
}

/** Render `## Findings This Dispatch Is For` only when findings are present (loom#625). */
function reopenedFindingsSection(taskId: string, findings: readonly Finding[]): string {
  if (findings.length === 0) return "";
  return [
    "## Findings This Dispatch Is For",
    "",
    renderReopenedFindings(taskId, findings),
    "",
    "Each Finding listed here is one the operator reopened this Task for (ADR-0176), shown as the reviewer reported it. The evidence is the reviewer's own account: check it before you rely on it. Fix each one within this Task's file list. Your Wave's reviewers must each say whether it is resolved. If you judge one wrong, or it cannot be fixed within your files, change nothing for it and say so in your report.",
  ].join("\n");
}

/** Render `## Operator Note` only when the dispatch carries operator notes (loom#625). */
function operatorNoteSection(notes: readonly OperatorNote[]): string {
  if (notes.length === 0) return "";
  return [
    "## Operator Note",
    "",
    bulleted(notes, NO_OPERATOR_NOTE),
    "",
    "The orchestrating operator wrote these notes through the engine's `LOOM_OPERATOR_NOTE` channel for this dispatch. Follow them within this Task. A note never widens your file list, waives a Verification Policy arm, or overrides the binding rules and constraints in this brief; if one conflicts with them, follow the brief and report the conflict.",
  ].join("\n");
}

/** Render `## Deferred and Fixed Advisories` only when advisories or Problem Reports are routed to this Task (loom#625). */
function deferredAdvisoriesSection(advisories: TaskAdvisoryObligations): string {
  if (advisories.deferred.length === 0 && advisories.fixed.length === 0 && advisories.reports.length === 0) return "";
  return [
    "## Deferred and Fixed Advisories",
    "",
    renderTaskAdvisories(advisories),
    "",
    "The engine routed these advisories here from the TaskGraph's recorded decisions (ADR-0131). Address each deferred one within this Task's file list; each one recorded fixed on this Task is the fix this attempt owes. Your Wave's reviewers are told about every one and judge whether it was resolved. A Problem Report handed to this Task (ADR-0193) is a problem another agent found in a file this Task lists: check that it is real, and repair it. If one cannot be addressed within your files, say so in your report rather than widening the file list.",
  ].join("\n");
}

/**
 * The `{plan_context}` section: the Task's plan text, then the types files
 * that have replaced what it says about them (ADR-0169).
 */
function planContextSection(task: Task, contracts: readonly AcceptanceContract[]): string {
  const context = task.plan_context?.trim() || "None recorded for this Task; read the full plan.";
  const settledTypes = renderSettledTypesNotice(contracts);
  return settledTypes === null ? context : `${context}\n\n${settledTypes}`;
}

/**
 * Render one Task's implementation brief, or refuse with the exact reason the
 * brief could not be admissible.
 */
export function renderImplementationBrief(
  input: ImplementationBriefInput,
): DomainResult<ImplementationBrief, ImplementationBriefError> {
  const { task, dispatch, template } = input;
  if (dispatch.taskId !== task.id) {
    return refused("dispatch-task-mismatch", `dispatch names ${dispatch.taskId} but the brief is for ${task.id}`);
  }
  if (!Object.prototype.hasOwnProperty.call(AGENT_CATALOG, task.agent)) {
    return refused("unknown-agent", `${task.id} names agent ${task.agent}, which the Agent Catalog does not define`);
  }
  const requiredSkill = AGENT_CATALOG[task.agent as LoomAgentName].requiredSkill ?? "none";

  const declared = templateVariables(template);
  const expected = [...BRIEF_VARIABLES].sort();
  if (declared.length !== expected.length || declared.some((name, index) => name !== expected[index])) {
    return refused(
      "template-variables-mismatch",
      `implementation brief template declares {${declared.join("}, {")}} but the renderer owns {${expected.join("}, {")}}`,
    );
  }

  const ruleNames = ruleDocumentsFor(task.file_list ?? []);
  const missingRules = ruleNames.filter((name) => !input.rules.has(name));
  if (missingRules.length > 0) {
    return refused("rule-document-missing", `binding rule document(s) unavailable: ${missingRules.join(", ")}`);
  }
  const rulesContent = ruleNames.length === 0
    ? NO_CODE_RULES
    : ruleNames.map((name) => (input.rules.get(name) ?? "").trimEnd()).join("\n\n");

  const index = input.spec.kind === "indexed" ? input.spec.index : null;
  const anchors = formattedRequirements(task.spec_anchors ?? [], index);
  const contributions = formattedRequirements(task.spec_contributions ?? [], index);
  if (!anchors.ok || !contributions.ok) {
    const missing = [...(anchors.ok ? [] : anchors.error), ...(contributions.ok ? [] : contributions.error)];
    return refused(
      "requirement-text-unavailable",
      input.spec.kind === "unavailable"
        ? `${task.id} claims Requirements (${missing.join(", ")}) but the protected spec_file has no Spec Index: ` +
          specIndexUnavailableMessage(input.spec.reason)
        : `${task.id} claims Requirements the Spec Index does not define: ${missing.join(", ")}`,
    );
  }

  const predecessors = predecessorOutputs(task, input.roster);
  if (!predecessors.ok) {
    return refused("predecessor-output-unavailable", `${task.id}: ${predecessorOutputErrorMessage(predecessors.error)}`);
  }

  const redThenGreen = redThenGreenSection(task, input);
  if (!redThenGreen.ok) return refused(redThenGreen.error.kind, redThenGreen.error.message);

  const policy = taskVerificationPolicy(task);
  const mutationCheck = taskMutationSection(task, input);
  const ownerCheck = taskOwnerCheckSection(task, input);
  const ownershipText = invariantOwnership(task, input.roster, input.contracts, input.ownership);
  const values: Readonly<Record<BriefVariable, string>> = {
    final_verification_run: finalVerificationRunSection(task.id, input.testEvidence),
    rules_content: rulesContent,
    executable_models: executableModelsSection(task, ownershipText),
    task_id: task.id,
    wave: String(task.wave),
    agent_type: task.agent,
    required_skill: requiredSkill,
    dependencies: task.depends_on.length === 0 ? "none" : task.depends_on.join(", "),
    predecessor_outputs: renderPredecessorOutputs(predecessors.value),
    verification_policy: [
      ...verificationPolicyLines(policy, testsOnlyBriefOf(task), task.implementation_attestation === true),
      ...(redThenGreen.value === null ? [] : ["", redThenGreen.value]),
      ...(mutationCheck === null ? [] : ["", mutationCheck]),
      ...(ownerCheck === null ? [] : ["", ownerCheck]),
      ...(input.testEvidence === undefined ? [] : ["", engineRunSection(task, input)]),
      "",
      problemReportSection(task.id, input.commands),
    ].join("\n"),
    implementation_retry_context: retryContextSection(dispatch.promptAppendix),
    reopened_findings: reopenedFindingsSection(task.id, input.reopenedFindings),
    operator_note: operatorNoteSection(input.operatorNotes),
    deferred_advisories: deferredAdvisoriesSection(input.advisories),
    task_description: task.description,
    spec_anchors_formatted: anchors.value,
    spec_contributions_formatted: contributions.value,
    scenario_test_names: scenarioTestNames(task.spec_anchors ?? [], index),
    plan_context: planContextSection(task, input.contracts),
    invariant_ownership: ownershipText,
    acceptance_contract: acceptanceContractSection(task, input.contracts, input.roster, input.frozenSignatures.graph.export_bindings),
    frozen_signatures: renderFrozenSignatures(task, input.frozenSignatures),
    local_code_context: renderBriefCodeContext(input.codeContext ?? EMPTY_BRIEF_CODE_CONTEXT),
    file_list: fileListSection(task, input.verificationManifest),
    plan_file_path: input.planFile ?? "none recorded",
    workflow_lead: taskRoleOf(task) === "distill" ? DISTILL_WORKFLOW_LEAD : "",
  };
  // One pass over the TEMPLATE only: the variables check above proved every
  // placeholder in it is one of `values`, and substituted values are never
  // re-scanned, so a brace in protected Task, plan or rule text is never
  // mistaken for a variable.
  const prompt = template
    .replace(PLACEHOLDER, (placeholder, name: string) =>
      Object.prototype.hasOwnProperty.call(values, name) ? values[name as BriefVariable] : placeholder)
    .replace(/\n{3,}/g, "\n\n");
  const bound = extractTaskId(prompt);
  if (bound !== task.id) {
    return refused(
      "task-id-binding",
      `${task.id}'s brief binds Task ${bound ?? "none"} first; the spawn gate binds the first **Task ID:** it finds`,
    );
  }
  return canonicalRecord({
    ok: true as const,
    value: canonicalRecord({ taskId: task.id, agent: task.agent, dispatch, prompt }),
  });
}

/**
 * The dispatch marker: a spawn whose task is `LOOM_IMPLEMENTATION_BRIEF: T5`
 * asks Loom (the Pi extension, or the Claude Code spawn gate) to substitute the
 * engine-rendered brief before any spawn gate reads the prompt, so the
 * orchestrating model never copies the brief into a tool call.
 */
export const IMPLEMENTATION_BRIEF_MARKER = "LOOM_IMPLEMENTATION_BRIEF";

/**
 * The operator channel beside the marker (#119): each following
 * `LOOM_OPERATOR_NOTE: <text>` line becomes an item of the brief's
 * Operator Note section. The marker must otherwise be the whole prompt, so an
 * operator line typed any other way is refused with this channel's grammar
 * instead of reaching the gates as a hand-written prompt.
 */
export const IMPLEMENTATION_BRIEF_OPERATOR_NOTE = "LOOM_OPERATOR_NOTE";

/** The bounds the Operator Note section keeps: guidance, not a second brief. */
export const MAX_OPERATOR_NOTES = 8;
export const MAX_OPERATOR_NOTE_LENGTH = 500;

/** Literal substituted for `{deferred_advisories}` when nothing is routed to the Task. */
export const NO_DEFERRED_ADVISORIES = "None — no advisory is deferred to this Task or recorded fixed on it, and no Problem Report is handed to it.";

/**
 * The `{deferred_advisories}` section (ADR-0131): each advisory an earlier
 * Wave deferred to this Task, with where it came from and why, then each of
 * the Task's own advisories the operator recorded `fixed`, then each open
 * Problem Report handed to it (ADR-0193). Its reviewers read the same
 * deferrals in their decided-advisories section, and the reports the Task was
 * to repair, open or answered `fixed` (`reportsToJudge`).
 */
export function renderTaskAdvisories(advisories: TaskAdvisoryObligations): string {
  const deferred = advisories.deferred.map(routedDeferralLine);
  const fixed = advisories.fixed.map(({ identity, file, line, claim, reason }) =>
    `- ${identity}, ${advisoryPlace(file, line)}: ${claim}\n  Recorded fixed: ${reason}`);
  const groups = [
    ["Deferred to this Task:", deferred],
    ["Recorded fixed on this Task, still open until a reviewer judges it resolved:", fixed],
    ["Problem Reports of other agents, handed to this Task to repair:", advisories.reports.map(handedReportLine)],
  ] as const;
  return groups.flatMap(([heading, lines]) => lines.length === 0 ? [] : [[heading, ...lines].join("\n")]).join("\n\n") || NO_DEFERRED_ADVISORIES;
}

/** Literal substituted for `{operator_note}` when the marker carries no note. */
export const NO_OPERATOR_NOTE = "None — no operator note.";

/** One admitted operator note: only `parseOperatorNote` makes one. */
export type OperatorNote = string & { readonly __brand: "OperatorNote" };

/** A parsed dispatch marker: the Task to expand and the operator's notes for it. */
export type ImplementationBriefRequest = Readonly<{ taskId: string; operatorNotes: readonly OperatorNote[] }>;

export type ImplementationBriefRequestParse =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "request"; request: ImplementationBriefRequest }>
  | Readonly<{ kind: "malformed"; reason: string }>;

const MARKER_LINE = new RegExp(`^${IMPLEMENTATION_BRIEF_MARKER}: (T\\d+)$`);
const NOTE_LINE = new RegExp(`^${IMPLEMENTATION_BRIEF_OPERATOR_NOTE}:(.*)$`);
/** A note may not pass for engine authority or for a template variable. */
const LOOM_TOKEN = /\bLOOM_[A-Z_]+/;
const TASK_ID_BINDING = /task id:/i;

/**
 * One note's text, or why it is refused: non-empty, at most
 * `MAX_OPERATOR_NOTE_LENGTH` characters, and nothing the gates read as engine
 * authority. A `LOOM_*` token could pass for a request or retry marker, and
 * a `Task ID:` could rebind the brief. A note is also the parent's own text,
 * the one part of a brief the engine did not render, and the spawn gates do
 * not re-judge an engine-rendered brief, so the template-variable check runs
 * here instead: a Loom template variable (`{plan_file_path}`) in a note is a
 * template fragment the parent left unfilled. Any other `{word}` is the note's
 * own text.
 */
export function parseOperatorNote(raw: string): DomainResult<OperatorNote, string> {
  const text = raw.trim();
  if (text === "") return { ok: false, error: "an operator note is empty" };
  // One note is one marker line: a line break would split it on render, and
  // the second half would come back as a malformed line.
  if (/[\r\n]/.test(text)) return { ok: false, error: "an operator note must be one line" };
  if (text.length > MAX_OPERATOR_NOTE_LENGTH) {
    return { ok: false, error: `an operator note is ${text.length} characters; at most ${MAX_OPERATOR_NOTE_LENGTH} are allowed` };
  }
  if (LOOM_TOKEN.test(text)) return { ok: false, error: `an operator note may not carry a LOOM_ token: ${JSON.stringify(text)}` };
  if (findResidualPlaceholders(text).length > 0) {
    return { ok: false, error: `an operator note may not carry an unfilled Loom template variable: ${JSON.stringify(text)}` };
  }
  if (TASK_ID_BINDING.test(text)) return { ok: false, error: `an operator note may not carry a Task ID binding: ${JSON.stringify(text)}` };
  return { ok: true, value: text as OperatorNote };
}

/**
 * What a spawn's task text asks for. `none`: no marker line, so it is an
 * ordinary prompt. `request`: the marker on the first line, followed only by
 * blank lines and at most `MAX_OPERATOR_NOTES` admitted note lines.
 * `malformed`: a marker anywhere else, a second marker, or any other line,
 * named with the channel's grammar.
 */
export function parseImplementationBriefRequest(task: string): ImplementationBriefRequestParse {
  const lines = task.trim().split("\n").map((line) => line.trim());
  const markers = lines.flatMap((line, index) => {
    const taskId = MARKER_LINE.exec(line)?.[1];
    return taskId === undefined ? [] : [{ index, taskId }];
  });
  const [marker, ...otherMarkers] = markers;
  if (marker === undefined) return { kind: "none" };
  const grammar = `the brief marker must be the first line, followed only by "${IMPLEMENTATION_BRIEF_OPERATOR_NOTE}: <text>" lines`;
  if (otherMarkers.length > 0 || marker.index !== 0) return { kind: "malformed", reason: `${grammar}; this prompt has the marker elsewhere or more than once` };
  const { taskId } = marker;
  const notes: OperatorNote[] = [];
  for (const [index, line] of lines.entries()) {
    if (index === 0 || line === "") continue;
    const text = NOTE_LINE.exec(line)?.[1];
    if (text === undefined) return { kind: "malformed", reason: `${grammar}; line ${index + 1} is neither: ${JSON.stringify(line.slice(0, 80))}` };
    const note = parseOperatorNote(text);
    if (!note.ok) return { kind: "malformed", reason: `line ${index + 1}: ${note.error}` };
    notes.push(note.value);
  }
  if (notes.length > MAX_OPERATOR_NOTES) {
    return { kind: "malformed", reason: `the brief marker carries ${notes.length} operator notes; at most ${MAX_OPERATOR_NOTES} are allowed` };
  }
  return { kind: "request", request: Object.freeze({ taskId, operatorNotes: Object.freeze(notes) }) };
}

/** Port: render the brief a marker requests against the governing TaskGraph. */
export type RenderTaskBrief = (request: ImplementationBriefRequest) => DomainResult<ImplementationBrief, string>;

/**
 * What one spawn's task text asks for, decided once for both harnesses:
 * nothing (`none`), a refusal of the marker's grammar (`malformed`), a marker
 * whose brief cannot render (`unrenderable`), or the rendered brief. Each
 * harness maps it to its own wire shape and wording, and checks the spawned
 * agent against `brief.agent` in its own field.
 */
export type BriefMarkerTriage =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "malformed"; reason: string }>
  | Readonly<{ kind: "unrenderable"; taskId: string; error: string }>
  | Readonly<{ kind: "expanded"; request: ImplementationBriefRequest; brief: ImplementationBrief }>;

/** Triage `task` and render the brief it requests. Pure over `render`, which runs only for a well-formed marker. */
export function triageBriefMarker(task: string, render: RenderTaskBrief): BriefMarkerTriage {
  const parsed = parseImplementationBriefRequest(task);
  if (parsed.kind !== "request") return parsed;
  const rendered = render(parsed.request);
  return rendered.ok
    ? { kind: "expanded", request: parsed.request, brief: rendered.value }
    : { kind: "unrenderable", taskId: parsed.request.taskId, error: rendered.error };
}

/** The spawn task text for `request`: the marker, then one line per note. The inverse of `parseImplementationBriefRequest`. */
export function renderImplementationBriefRequest(request: ImplementationBriefRequest): string {
  return [
    `${IMPLEMENTATION_BRIEF_MARKER}: ${request.taskId}`,
    ...request.operatorNotes.map((note) => `${IMPLEMENTATION_BRIEF_OPERATOR_NOTE}: ${note}`),
  ].join("\n");
}
