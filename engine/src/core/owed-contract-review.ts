/**
 * The contract reviews a run owes (loom#250), one union for its two cases:
 *
 * - `written` (ADR-0170): a contract Task has written the contract, and no Wave
 *   Gate has frozen it. One review per orchestration settles it, whatever was
 *   edited since.
 * - `revised` (ADR-0222): a Contract Revision changed a types file that may hold
 *   a lifecycle's states, and nothing else compares the new types with the
 *   plan's transitions before the next Wave Gate freezes them. A review settles
 *   it when it read the types file at its present bytes and its lens put the
 *   plan's lifecycles to the reviewers.
 *
 * Neither blocks anything, and a missing answer is said, never read as "no".
 *
 * Pure. The shell reads the plan and the ledger, and asks Git.
 */
import { match } from "ts-pattern";
import type { TaskGraph } from "../types";
import { frozenPaths, settledTypesPath, type AcceptanceContract, type FrozenPathDigest } from "./acceptance-contract";
import { isBranchReview, type Recorded } from "./branch-review";
import type { LifecycleReading } from "./contract-lifecycles";
import type { ReviewPlacement, WrittenContract } from "./contract-review";
import { mapNonEmpty, type DomainResult, type NonEmpty } from "./orchestration-contract/identity";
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

type Unknown = Extract<ReviewPlacement, { kind: "unknown" }>;

export type OwedContractReview =
  | Readonly<{ kind: "written"; contract: WrittenContract; standing: Readonly<{ kind: "unreviewed" }> | Unknown }>
  | Readonly<{ kind: "revised"; contract: RevisedTypes; standing: Readonly<{ kind: "unreviewed"; lifecycles: NonEmpty<string> }> | Unknown }>;

type OwedFor<K extends OwedContractReview["kind"]> = Extract<OwedContractReview, { kind: K }>;

/**
 * What a written `contract` is still owed, given where each recorded review of
 * its files stands, or why the records cannot be read; null once a review of
 * this orchestration is on record.
 */
export function owedWrittenReview(contract: WrittenContract, placements: DomainResult<readonly ReviewPlacement[], string>): OwedFor<"written"> | null {
  if (!placements.ok) return { kind: "written", contract, standing: { kind: "unknown", reason: placements.error } };
  if (placements.value.some(({ kind }) => kind === "since-population")) return null;
  return { kind: "written", contract, standing: placements.value.find((placement) => placement.kind === "unknown") ?? { kind: "unreviewed" } };
}

function revisedTypesOf(contract: AcceptanceContract): readonly RevisedTypes[] {
  const { id, contractTask, freeze } = contract;
  if (freeze.state !== "revised") return [];
  const path = settledTypesPath(contract);
  const types = freeze.paths.find((frozen) => frozen.path === path);
  if (types === undefined) return [];
  const last = lastRevisionOf(contract, types.path);
  return last === undefined ? [] : [{ id, contractTask, revision: last.revision, types, files: frozenPaths(contract) }];
}

/** The contracts now `revised` whose types file any Contract Revision changed, even one whose types a Wave Gate froze before a later revision of the tests alone. */
export const revisedTypes = ({ acceptance_contracts = [] }: Pick<TaskGraph, "acceptance_contracts">): readonly RevisedTypes[] =>
  acceptance_contracts.flatMap(revisedTypesOf);

/**
 * Whether a recorded contract review compared the types file, at exactly the
 * bytes it has now, with a plan's lifecycles. A record that names no plan
 * compared none: its lens had none to show, or it is older than ADR-0222.
 */
export const comparedAtDigest = (records: readonly Recorded[], { types }: RevisedTypes): boolean =>
  records.filter(isBranchReview).some(({ record: { reviewKind, reviewed, lifecyclePlan } }) =>
    reviewKind === CONTRACT_REVIEW_KIND && lifecyclePlan !== undefined
    && reviewed.some(({ path, sha256 }) => path === types.path && sha256 === types.sha256));

/** What a revised `contract` is owed, given the plan's lifecycles and whether its types were compared with them; null when nothing is. */
export function owedRevisionReview(contract: RevisedTypes, lifecycles: LifecycleReading, compared: DomainResult<boolean, string>): OwedFor<"revised"> | null {
  if (lifecycles.kind === "none" || (compared.ok && compared.value)) return null;
  if (lifecycles.kind === "unread" || !compared.ok) {
    // A project that cannot be told fails both readings for one reason, which is said once.
    const reasons = new Set([...(lifecycles.kind === "unread" ? [lifecycles.reason] : []), ...(compared.ok ? [] : [compared.error])]);
    return { kind: "revised", contract, standing: { kind: "unknown", reason: [...reasons].join("; ") } };
  }
  return { kind: "revised", contract, standing: { kind: "unreviewed", lifecycles: mapNonEmpty(lifecycles.lifecycles, ({ id }) => id) } };
}

function writtenLine({ contract: { id, contractTask }, standing }: OwedFor<"written">): string {
  const unread = match(standing)
    .with({ kind: "unreviewed" }, () => "no contract review has read them")
    .with({ kind: "unknown" }, ({ reason }) => `status cannot tell whether a contract review has read them (${reason})`)
    .exhaustive();
  return `${contractTask} has written ${id}'s files and ${unread}. The next Wave Gate freezes them; before it starts, run`;
}

function revisedLine({ contract: { id, revision }, standing }: OwedFor<"revised">): string {
  const why = match(standing)
    .with({ kind: "unreviewed" }, ({ lifecycles }) =>
      `The plan declares ${lifecycles.join(", ")}, and no contract review has compared the changed types with them.`)
    .with({ kind: "unknown" }, ({ reason }) =>
      `Loom cannot tell whether they still need to be compared with a lifecycle of the plan (${reason}).`)
    .exhaustive();
  return `Contract Revision ${revision} changed ${id}'s types file. ${why} It blocks nothing; before the next Wave Gate freezes them, run`;
}

/** The operator line of one owed review, ending in the exact input that starts it. */
export function renderOwedContractReview(owed: OwedContractReview): string {
  const line = match(owed)
    .with({ kind: "written" }, writtenLine)
    .with({ kind: "revised" }, revisedLine)
    .exhaustive();
  return `${line} a standalone-review with input ${JSON.stringify({ kind: CONTRACT_REVIEW_KIND, files: owed.contract.files, dryRun: false })}`;
}
