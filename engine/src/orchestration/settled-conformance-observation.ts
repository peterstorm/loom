/**
 * Whether the files completed Waves settled still conform to the contracts
 * revised since (ADR-0197), read from the repository as it is now. Which files
 * those are, and what repairs one, is `core/settled-claimants.ts`.
 *
 * A graph with no such file reads nothing. Each file is judged as a settlement
 * judges it (`judgeOwedConformance`): a missing one is absent, so its bound
 * exports are `deleted` and it breaks nothing else. A types file that does not
 * read as a surface, and a file whose read fails, leave no verdict.
 */

import { isNonEmpty } from "../core/orchestration-contract";
import { settledBreaches, settledBreachLines, settledScopes, type SettledBreach, type SettledConformance } from "../core/settled-claimants";
import type { TaskGraph } from "../types";
import { resolveCanonicalGitRepositoryRoot, workspaceFailureMessage } from "../utils/workspace-digest";
import { judgeOwedConformance, resolveRepositoryRoot } from "./contract-conformance-observation";
import { readRepositoryLeafNoFollow } from "./repository-leaf";

const unobservable = (reason: string): SettledConformance => Object.freeze({ kind: "unobservable", reason });

/** The verdict over the repository that holds `startPath`, which may be any directory in it. */
export function observeSettledConformance(startPath: string, graph: TaskGraph): SettledConformance {
  const scopes = settledScopes(graph);
  if (scopes.length === 0) return Object.freeze({ kind: "clear" });
  const repository = resolveCanonicalGitRepositoryRoot(startPath);
  const root = repository.ok ? resolveRepositoryRoot(repository.value) : { ok: false as const, error: workspaceFailureMessage(repository.error) };
  if (!root.ok) return unobservable(root.error);
  const breaches: SettledBreach[] = [];
  for (const settled of scopes) {
    const judged = judgeOwedConformance(root.value, settled.scope, (path) => readRepositoryLeafNoFollow(root.value, path));
    if (!judged.ok) return unobservable(judged.error);
    breaches.push(...settledBreaches(settled, judged.value));
  }
  const lines = settledBreachLines(graph, breaches);
  return isNonEmpty(lines) ? Object.freeze({ kind: "breached", lines }) : Object.freeze({ kind: "clear" });
}
