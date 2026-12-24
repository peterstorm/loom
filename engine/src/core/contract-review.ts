/**
 * The contract review (loom#250, ADR-0170): a Standalone Review of kind
 * `contract` that reads one Acceptance Contract's files once their contract
 * Task has written them. A finding costs one reopened Task then, and after the
 * Wave Gate has started it costs an abandoned run as well.
 *
 * One review is owed per contract and orchestration, never one per edit: the
 * Wave Gate reads what is changed afterwards. It blocks nothing.
 *
 * Pure: which contracts are owed a review, which one a start names, and what
 * its reviewers are asked. The shell reads the State File, the ledger and Git.
 */
import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { frozenPaths, type AcceptanceContract } from "./acceptance-contract";
import { isBranchReview, type Recorded } from "./branch-review";
import { CONTRACT_SURFACE_RULE } from "./contract-surface-section";
import { parseGitSha, type GitSha } from "./git-sha";
import { failure, nonEmptyOf, success, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
import { samePlanPath } from "./plan-path-match";
import { CONTRACT_REVIEW_KIND, type StandaloneReviewerRole } from "./standalone-review-kinds";

/** The two lenses the freeze makes late: the declared types, and what the acceptance tests let through. */
export const CONTRACT_REVIEWERS: NonEmpty<StandaloneReviewerRole> =
  nonEmptyOf<StandaloneReviewerRole>("type-design-analyzer", "pr-test-analyzer");

/** The byte-section label of the contract review lens in a `contract` review packet. */
export const CONTRACT_REVIEW_LENS_SECTION = "contract-review-lens";

// ---------------------------------------------------------------------------
// Which contracts are owed a review
// ---------------------------------------------------------------------------

/** A contract whose files its contract Task has written and no Wave Gate has frozen. */
export type WrittenContract = Readonly<{
  id: string;
  contractTask: string;
  /** The commit the contract Task was populated at, or null when it recorded none: a review of this orchestration read that commit or a later one. */
  populatedAt: GitSha | null;
  files: NonEmpty<string>;
}>;

export function writtenContracts(
  { tasks, acceptance_contracts, current_wave }: Pick<TaskGraph, "tasks" | "acceptance_contracts" | "current_wave">,
): readonly WrittenContract[] {
  return Object.freeze((acceptance_contracts ?? []).flatMap((contract): readonly WrittenContract[] => {
    const writer = tasks.find(({ id }) => id === contract.contractTask);
    return contract.freeze.state !== "awaiting-red" || writer?.status !== "implemented" || writer.wave !== current_wave ? []
      : [Object.freeze({ id: contract.id, contractTask: writer.id, populatedAt: parseGitSha(writer.start_sha), files: frozenPaths(contract) })];
  }));
}

const namesAll = (paths: readonly string[], files: readonly string[]): boolean =>
  files.every((file) => paths.some((path) => samePlanPath(path, file)));

/** The heads at which a recorded contract review read every one of `files`, whatever bytes they held then. */
export const contractReviewHeads = (records: readonly Recorded[], files: readonly string[]): readonly GitSha[] =>
  records.filter(isBranchReview)
    .filter(({ record }) => record.reviewKind === CONTRACT_REVIEW_KIND && namesAll(record.reviewed.map(({ path }) => path), files))
    .map(({ record }) => record.headRevision);

/** A written contract with no contract review of this orchestration on record, or none that can be told. */
export type OwedContractReview = Readonly<{
  contract: WrittenContract;
  standing: Readonly<{ kind: "unreviewed" }> | Readonly<{ kind: "unknown"; reason: string }>;
}>;

/** The operator line of one owed review, with the exact start input. */
export function renderOwedContractReview({ contract: { id, contractTask, files }, standing }: OwedContractReview): string {
  const unread = match(standing)
    .with({ kind: "unreviewed" }, () => "no contract review has read them")
    .with({ kind: "unknown" }, ({ reason }) => `status cannot tell whether a contract review has read them (${reason})`)
    .exhaustive();
  return `${contractTask} has written ${id}'s files and ${unread}. The next Wave Gate freezes them; before it starts, run a standalone-review with ` +
    `input ${JSON.stringify({ kind: CONTRACT_REVIEW_KIND, files, dryRun: false })}`;
}

// ---------------------------------------------------------------------------
// The contract a start names
// ---------------------------------------------------------------------------

export type ContractReviewRefusal =
  | Readonly<{ kind: "not-a-contract"; declared: readonly Readonly<{ id: string; files: NonEmpty<string> }>[] }>
  | Readonly<{ kind: "already-frozen"; id: string }>;

/** The one contract whose files are exactly `files`, before its freeze. */
export function contractUnderReview(
  contracts: readonly AcceptanceContract[],
  files: readonly string[],
): DomainResult<AcceptanceContract, ContractReviewRefusal> {
  const named = contracts.find((contract) => namesAll(files, frozenPaths(contract)) && namesAll(frozenPaths(contract), files));
  if (named === undefined) {
    return failure({ kind: "not-a-contract", declared: contracts.map((contract) => ({ id: contract.id, files: frozenPaths(contract) })) });
  }
  return named.freeze.state === "awaiting-red" ? success(named) : failure({ kind: "already-frozen", id: named.id });
}

export function renderContractReviewRefusal(refusal: ContractReviewRefusal): string {
  return match(refusal)
    .with({ kind: "not-a-contract" }, ({ declared }) => {
      const contracts = declared.map(({ id, files }) => `${id}: ${JSON.stringify(files)}`).join("; ");
      return `a contract review's files are exactly one Acceptance Contract's (${contracts === "" ? "the TaskGraph has none" : contracts})`;
    })
    .with({ kind: "already-frozen" }, ({ id }) =>
      `${id} is already frozen, and a contract review comes before the freeze; only a Contract Revision changes it now`)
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

/** The lens both reviewers' packets carry: the contract, and what to judge in its files. */
export function renderContractReviewLens({ id, title, statement, types, acceptance }: AcceptanceContract): string {
  return [
    "## Contract review (engine-issued)",
    "The frozen scope is one Acceptance Contract as its contract Task wrote it. The code it describes does not exist yet: every acceptance "
      + "test fails on purpose, and a stub that throws is expected. Neither is a finding.",
    [
      `### ${id}: ${title}`,
      "",
      `**Statement:** ${statement}`,
      `**Types file:** ${types.kind === "file" ? `\`${types.path}\`` : "none"}`,
      "**Acceptance tests:**",
      ...acceptance.map(({ path, anchors }) => `- \`${path}\` decides ${anchors.join(", ")}`),
    ].join("\n"),
    ...(types.kind === "file" ? ["### The declared types (type-design-analyzer)", CONTRACT_SURFACE_RULE] : []),
    "### The acceptance tests (pr-test-analyzer)",
    TEST_QUESTIONS.map((question) => `- ${question}`).join("\n"),
  ].join("\n\n") + "\n";
}
