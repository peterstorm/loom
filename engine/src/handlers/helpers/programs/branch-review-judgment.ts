/** The Branch Review of a working directory (loom#425): Git's change set and bytes, against what the ledger says was read. */
import { isBranchReview, judgeBranchReview, type BranchReviewRecord, type BranchReviewVerdict, type PlacedReview, type Recorded } from "../../../core/branch-review";
import { planFixReview, planFullReview, type BranchFiles, type FileSize, type FixReviewTrial, type NextReview, type ReviewPlan } from "../../../core/branch-review-plan";
import { importsAmong } from "../../../core/change-imports";
import { failure, success, type DomainResult } from "../../../core/orchestration-contract/identity";
import { obligatedUnits } from "../../../core/standalone-read-coverage";
import type { StandaloneReviewKind } from "../../../core/standalone-review-kinds";
import { repositoryLedger, type BranchReviewLedger } from "../../../orchestration/branch-review-ledger";
import { readRepositoryText, repositoryHoldsFile } from "../../../orchestration/mutation-run-steps";
import { describeCause } from "../../../utils/describe-cause";
import { resolveCanonicalGitRepositoryRoot, type CanonicalRepositoryRoot } from "../../../utils/workspace-digest";
import type { DerivedChangedPaths } from "./changed-paths";
import { prepareFixReviewStart } from "./fix-review-start";
import { gitAt, observeBranch } from "./observed-branch";
import type { FixReviewStartInput } from "./registration";
import { frozenScopeDiff, frozenScopeFile, standaloneReadCoverageStart } from "./standalone-requests";

/**
 * What each file of `scope` adds to a review of `changed`, by the readers and
 * the read obligation `start` itself uses. A file they refuse is one `start`
 * refuses too, so it is named with that cause and the others are still judged.
 */
function sizesOf(root: CanonicalRepositoryRoot, kind: StandaloneReviewKind, changed: DerivedChangedPaths, scope: readonly string[]): readonly FileSize[] {
  const obligation = standaloneReadCoverageStart(kind, changed, scope);
  return scope.map((path): FileSize => {
    try {
      const file = frozenScopeFile(path, obligation, root);
      if (!file.ok) return { kind: "unreadable", path, why: file.error };
      const diff = frozenScopeDiff([file.value], obligation, changed.authority.head_revision, gitAt(root));
      return { kind: "readable", path, units: obligatedUnits(diff) };
    } catch (cause) {
      return { kind: "unreadable", path, why: describeCause(cause) };
    }
  });
}

/** Take a Fix Review through the preflight its start runs, and measure what it would read. */
async function tryFixReview(root: CanonicalRepositoryRoot, since: FixReviewStartInput["since"], ledger: BranchReviewLedger): Promise<FixReviewTrial> {
  const prepared = await prepareFixReviewStart({ kind: "fix", files: null, dryRun: false, since }, ledger, root);
  if (!prepared.ok) return { kind: "refused", reason: prepared.message };
  return { kind: "prepared", files: sizesOf(root, "fix", prepared.value.changed, prepared.value.scope) };
}

/** Judge the branch checked out at `cwd` against the repository's ledger, and plan the reviews it owes. Read-only; lets a Git fault throw. */
export async function judgeBranchAt(cwd: string): Promise<DomainResult<BranchReviewVerdict<ReviewPlan>, string>> {
  const root = resolveCanonicalGitRepositoryRoot(cwd);
  if (!root.ok) return failure(`no Git repository was found from ${cwd}: ${JSON.stringify(root.error)}`);
  const branch = observeBranch(root.value);
  if (!branch.ok) return branch;
  const ledger = repositoryLedger(root.value);
  if (!ledger.ok) return ledger;
  const records = ledger.value.read();
  if (!records.ok) return records;
  const placed: PlacedReview[] = [];
  const elsewhere: Recorded<BranchReviewRecord>[] = [];
  for (const recorded of records.value) {
    if (!isBranchReview(recorded)) continue;
    const onBranch = branch.value.place(recorded);
    if (onBranch === null) elsewhere.push(recorded);
    else placed.push(onBranch);
  }
  const verdict = judgeBranchReview(branch.value.changed, { head: branch.value.head, placed, elsewhere });
  if (!("next" in verdict)) return success(verdict);
  const files: BranchFiles = {
    measure: (scope) => sizesOf(root.value, "all", branch.value.derived, scope),
    importsAmong: (paths) => importsAmong(paths, {
      holds: (path) => repositoryHoldsFile(root.value, path),
      read: (path) => readRepositoryText(root.value, path),
    }),
  };
  const plan = async (next: NextReview): Promise<ReviewPlan> => {
    if (next.kind === "full-review") return planFullReview(next, files);
    return planFixReview(next, next.repair === "to-come" ? { kind: "nothing-yet" } : await tryFixReview(root.value, next.since, ledger.value), files);
  };
  return success({ ...verdict, next: await plan(verdict.next) });
}
