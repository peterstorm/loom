/**
 * The contract review (loom#250, ADR-0170): a Standalone Review of kind
 * `contract` that reads one Acceptance Contract's files once their contract
 * Task has written them. A finding costs one reopened Task then, and after the
 * Wave Gate has started it costs an abandoned run as well.
 *
 * One review is owed per contract and orchestration, never one per edit: the
 * Wave Gate reads what is changed afterwards. It blocks nothing. Whether one is
 * owed, here or after a Contract Revision, is in `owed-contract-review.ts`.
 *
 * Pure: which contracts are written, which recorded reviews read one, which one
 * a start names, and what its reviewers are asked. The shell reads the State
 * File and the ledger, and asks Git where each recorded review stands.
 */
import { match } from "ts-pattern";
import type { Task, TaskGraph } from "../types";
import { frozenPaths, type AcceptanceContract, type ContractRevision } from "./acceptance-contract";
import { isBranchReview, type Recorded } from "./branch-review";
import { renderLifecycleLens, type LifecycleReading } from "./contract-lifecycles";
import { CONTRACT_SURFACE_RULE } from "./contract-surface-section";
import { parseGitSha, type GitSha } from "./git-sha";
import { failure, nonEmptyOf, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { samePlanPath } from "./plan-path-match";
import { CONTRACT_REVIEW_KIND, type StandaloneReviewerRole } from "./standalone-review-kinds";

/** One reviewer for each thing the freeze fixes: the declared types, and what the acceptance tests let through. A finding on either is cheap only before it. */
export const CONTRACT_REVIEWERS: NonEmpty<StandaloneReviewerRole> =
  nonEmptyOf<StandaloneReviewerRole>("type-design-analyzer", "pr-test-analyzer");

/** The byte-section label of the contract review lens in a `contract` review packet. */
export const CONTRACT_REVIEW_LENS_SECTION = "contract-review-lens";

// ---------------------------------------------------------------------------
// The written contracts, and the reviews that read one
// ---------------------------------------------------------------------------

/** The commit the contract Task was populated at: a review of this orchestration read that commit or a later one. */
export type PopulationCommit =
  | Readonly<{ kind: "recorded"; commit: GitSha }>
  /** The Task recorded none, so no review can be told to be older: every recorded one counts. */
  | Readonly<{ kind: "not-recorded" }>
  | Readonly<{ kind: "malformed"; recorded: string }>;

/** A contract whose files its contract Task has written and no Wave Gate has frozen. */
export type WrittenContract = Readonly<{
  id: string;
  contractTask: string;
  population: PopulationCommit;
  files: NonEmpty<string>;
}>;

type ContractGraph = Pick<TaskGraph, "tasks" | "acceptance_contracts" | "current_wave">;

/** The contract Task that has written `contract` in the current Wave, if it has. */
const writerOf = (contract: AcceptanceContract, { tasks, current_wave }: ContractGraph): Task | undefined =>
  tasks.find(({ id, status, wave }) => id === contract.contractTask && status === "implemented" && wave === current_wave);

function populationOf(recorded: string | undefined): PopulationCommit {
  if (recorded === undefined || recorded === "") return { kind: "not-recorded" };
  const commit = parseGitSha(recorded);
  return commit === null ? { kind: "malformed", recorded } : { kind: "recorded", commit };
}

export function writtenContracts(graph: ContractGraph): readonly WrittenContract[] {
  return Object.freeze((graph.acceptance_contracts ?? []).flatMap((contract): readonly WrittenContract[] => {
    const writer = writerOf(contract, graph);
    return contract.freeze.state !== "awaiting-red" || writer === undefined ? []
      : [Object.freeze({ id: contract.id, contractTask: writer.id, population: populationOf(writer.start_sha), files: frozenPaths(contract) })];
  }));
}

const namesAll = (paths: readonly string[], files: readonly string[]): boolean =>
  files.every((file) => paths.some((path) => samePlanPath(path, file)));

/** The heads at which a recorded contract review read every one of `files`, whatever bytes they held then. */
export const contractReviewHeads = (records: readonly Recorded[], files: readonly string[]): readonly GitSha[] =>
  records.filter(isBranchReview)
    .filter(({ record }) => record.reviewKind === CONTRACT_REVIEW_KIND && namesAll(record.reviewed.map(({ path }) => path), files))
    .map(({ record }) => record.headRevision);

/** Whether a recorded review read the contract Task's population commit or a later one, as Git answers it. */
export type ReviewPlacement =
  | Readonly<{ kind: "since-population" }>
  | Readonly<{ kind: "not-since-population" }>
  | Readonly<{ kind: "unknown"; reason: string }>;

// ---------------------------------------------------------------------------
// The contract a start names
// ---------------------------------------------------------------------------

export type ContractReviewRefusal =
  | Readonly<{ kind: "not-a-contract"; declared: readonly Readonly<{ id: string; files: NonEmpty<string> }>[] }>
  | Readonly<{ kind: "already-frozen"; id: string }>
  | Readonly<{ kind: "not-yet-written"; id: string; contractTask: string }>;

/** An Acceptance Contract no Wave Gate holds frozen: the only kind a review of it can still help. */
export type UnfrozenContract = AcceptanceContract & Readonly<{ freeze: Exclude<AcceptanceContract["freeze"], { state: "frozen" }> }>;

/**
 * The one contract whose files are exactly `files`, each named once, while they
 * are not frozen: once its contract Task has written it and before its freeze,
 * or after a Contract Revision and before the gate that freezes it again.
 */
export function contractUnderReview(graph: ContractGraph, files: readonly string[]): DomainResult<UnfrozenContract, ContractReviewRefusal> {
  const contracts = graph.acceptance_contracts ?? [];
  const named = contracts.find((contract) => {
    const paths = frozenPaths(contract);
    return files.length === paths.length && namesAll(files, paths);
  });
  if (named === undefined) {
    return failure({ kind: "not-a-contract", declared: contracts.map((contract) => ({ id: contract.id, files: frozenPaths(contract) })) });
  }
  return match(named.freeze)
    .returnType<DomainResult<UnfrozenContract, ContractReviewRefusal>>()
    .with({ state: "frozen" }, () => failure({ kind: "already-frozen", id: named.id }))
    .with({ state: "revised" }, (freeze) => success({ ...named, freeze }))
    .with({ state: "awaiting-red" }, (freeze) => writerOf(named, graph) === undefined
      ? failure({ kind: "not-yet-written", id: named.id, contractTask: named.contractTask })
      : success({ ...named, freeze }))
    .exhaustive();
}

export function renderContractReviewRefusal(refusal: ContractReviewRefusal): string {
  return match(refusal)
    .with({ kind: "not-a-contract" }, ({ declared }) => {
      const contracts = declared.map(({ id, files }) => `${id}: ${JSON.stringify(files)}`).join("; ");
      return `a contract review's files are exactly one Acceptance Contract's (${contracts === "" ? "the TaskGraph has none" : contracts})`;
    })
    .with({ kind: "already-frozen" }, ({ id }) =>
      `${id} is already frozen, and a contract review comes before the freeze, or after a Contract Revision until the next Wave Gate freezes it again`)
    .with({ kind: "not-yet-written" }, ({ id, contractTask }) =>
      `${contractTask} has not written ${id} in the current Wave, so a review would read files that are still to change; start it once ${contractTask} is implemented`)
    .exhaustive();
}

// ---------------------------------------------------------------------------
// The lens
// ---------------------------------------------------------------------------

const TEST_QUESTIONS = [
  "Name a wrong implementation every test would accept: a constant answer, a missing boundary, a swapped argument, a skipped side effect.",
  "Does each listed Requirement have a test that decides it, at its limits and for its refusals as well as its normal case?",
  "Can a correct implementation pass every test? Name each one it cannot: a generator that yields values the contract excludes, an "
    + "assertion that throws on an empty input, two tests that demand opposite things.",
  "Does a test fix something the contract leaves open, such as an order, a wording or a helper's shape?",
] as const;

/** What the reviewers read, and what of it is expected: a revised contract may already have code built against it. */
const scopeNote = (revision: ContractRevision | undefined): string => revision === undefined
  ? "The frozen scope is one Acceptance Contract as its contract Task wrote it. The code it describes does not exist yet: every acceptance "
    + "test fails on purpose, and a stub that throws is expected. Neither is a finding."
  : `The frozen scope is one Acceptance Contract as Contract Revision ${revision.revision} left it. Code may already be built against it as it was: `
    + "a test that fails until that code follows, and a stub that throws, are expected. Neither is a finding.";

/** The lens both reviewers' packets carry: the contract, the plan's lifecycles its types may hold, and what to judge in its files. */
export function renderContractReviewLens({ id, title, statement, types, acceptance, revisions }: UnfrozenContract, lifecycles: LifecycleReading): string {
  const revision = revisions.at(-1);
  return [
    "## Contract review (engine-issued)",
    scopeNote(revision),
    [
      `### ${id}: ${title}`,
      "",
      `**Statement:** ${statement}`,
      ...(revision === undefined ? [] : [`**Reason for the revision:** ${revision.reason}`]),
      `**Types file:** ${types.kind === "file" ? `\`${types.path}\`` : "none"}`,
      "**Acceptance tests:**",
      ...acceptance.map(({ path, anchors }) => `- \`${path}\` decides ${anchors.join(", ")}`),
    ].join("\n"),
    ...(types.kind === "file" ? ["### The declared types (type-design-analyzer)", CONTRACT_SURFACE_RULE, ...renderLifecycleLens(lifecycles)] : []),
    "### The acceptance tests (pr-test-analyzer)",
    TEST_QUESTIONS.map((question) => `- ${question}`).join("\n"),
  ].join("\n\n") + "\n";
}
