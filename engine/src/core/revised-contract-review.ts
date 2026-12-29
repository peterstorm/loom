/**
 * The contract review a Contract Revision owes (loom#250, ADR-0222).
 *
 * The review before the first freeze (`contract-review.ts`) read the types as
 * they were then. A revision may change types that hold a lifecycle's states,
 * and nothing else compares the new ones with the plan's transitions before
 * the next Wave Gate freezes them.
 *
 * It is settled by digest: once a contract review has read the types file at
 * its present bytes, nothing is owed until they change again. It blocks
 * nothing, and a missing answer is said, never read as "no".
 *
 * Pure. The shell reads the plan and the ledger.
 */
import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { frozenPaths, settledTypesPath, type AcceptanceContract, type FrozenPathDigest } from "./acceptance-contract";
import { isBranchReview, type Recorded } from "./branch-review";
import type { LifecycleReading } from "./contract-lifecycles";
import { contractReviewInput } from "./contract-review";
import type { DomainResult, NonEmpty } from "./orchestration-contract/identity";
import { lastRevisionOf } from "./settled-types-notice";
import { CONTRACT_REVIEW_KIND } from "./standalone-review-kinds";

/** A revised contract whose types file a revision changed, with that file as it is recorded now. */
export type RevisedTypes = Readonly<{
  id: string;
  contractTask: string;
  /** The last revision that changed the types file; a later one may have changed only the tests. */
  revision: number;
  types: FrozenPathDigest;
  files: NonEmpty<string>;
}>;

function revisedTypesOf(contract: AcceptanceContract): readonly RevisedTypes[] {
  const { id, contractTask, freeze } = contract;
  if (freeze.state !== "revised") return [];
  const path = settledTypesPath(contract);
  const types = freeze.paths.find((frozen) => frozen.path === path);
  const last = types === undefined ? undefined : lastRevisionOf(contract, types.path);
  return types === undefined || last === undefined ? [] : [{ id, contractTask, revision: last.revision, types, files: frozenPaths(contract) }];
}

/** The contracts whose types a revision changed and no Wave Gate has frozen again. */
export const revisedTypes = ({ acceptance_contracts = [] }: Pick<TaskGraph, "acceptance_contracts">): readonly RevisedTypes[] =>
  acceptance_contracts.flatMap(revisedTypesOf);

/** Whether a recorded contract review read the types file at exactly the bytes it has now. */
export const reviewedAtDigest = (records: readonly Recorded[], { types }: RevisedTypes): boolean =>
  records.filter(isBranchReview).some(({ record: { reviewKind, reviewed } }) =>
    reviewKind === CONTRACT_REVIEW_KIND && reviewed.some(({ path, sha256 }) => path === types.path && sha256 === types.sha256));

/** A revision whose types no contract review has compared with the plan's lifecycles, or for which that cannot be told. */
export type OwedRevisionReview = Readonly<{
  contract: RevisedTypes;
  standing: Readonly<{ kind: "unreviewed"; lifecycles: NonEmpty<string> }> | Readonly<{ kind: "unknown"; reason: string }>;
}>;

/** What `contract` is owed, given the plan's lifecycles and whether its types were reviewed; null when nothing is. */
export function owedRevisionReview(contract: RevisedTypes, lifecycles: LifecycleReading, reviewed: DomainResult<boolean, string>): OwedRevisionReview | null {
  if (lifecycles.kind === "none" || (reviewed.ok && reviewed.value)) return null;
  const unread = [...(lifecycles.kind === "unread" ? [lifecycles.reason] : []), ...(reviewed.ok ? [] : [reviewed.error])];
  if (lifecycles.kind === "unread" || unread.length > 0) return { contract, standing: { kind: "unknown", reason: unread.join("; ") } };
  const [first, ...rest] = lifecycles.lifecycles;
  return { contract, standing: { kind: "unreviewed", lifecycles: [first.id, ...rest.map(({ id }) => id)] } };
}

/** The operator line of one owed review, with the exact start input. */
export function renderOwedRevisionReview({ contract: { id, revision, files }, standing }: OwedRevisionReview): string {
  const why = match(standing)
    .with({ kind: "unreviewed" }, ({ lifecycles }) =>
      `The plan declares ${lifecycles.join(", ")}, and no contract review has compared the changed types with them.`)
    .with({ kind: "unknown" }, ({ reason }) =>
      `Loom cannot tell whether they still need to be compared with a lifecycle of the plan (${reason}).`)
    .exhaustive();
  return `Contract Revision ${revision} changed ${id}'s types file. ${why} It blocks nothing; before the next Wave Gate freezes them, ` +
    `run a standalone-review with input ${contractReviewInput(files)}`;
}
