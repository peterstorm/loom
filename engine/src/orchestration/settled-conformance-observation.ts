/**
 * Whether the files completed Waves settled still conform to the contracts
 * revised since (ADR-0196), read from the repository as it is now. Which files
 * those are, and what repairs one, is `core/settled-claimants.ts`.
 *
 * A graph with no such file reads nothing. A file or a types file that cannot
 * be read is an error, never a pass.
 */

import type { DomainResult } from "../core/orchestration-contract";
import { settledBreaches, settledBreachLines, settledScopes, type SettledBreach } from "../core/settled-claimants";
import type { TaskGraph } from "../types";
import { judgeOwedConformance, resolveRepositoryRoot } from "./contract-conformance-observation";
import { readRepositoryLeafNoFollow } from "./repository-leaf";

/** One line per settled file that breaks a revised contract, with its repair. */
function observeSettledConformance(root: string, graph: TaskGraph): DomainResult<readonly string[], string> {
  const scopes = settledScopes(graph);
  if (scopes.length === 0) return { ok: true, value: [] };
  const realRoot = resolveRepositoryRoot(root);
  if (!realRoot.ok) return realRoot;
  const breaches: SettledBreach[] = [];
  for (const settled of scopes) {
    const judged = judgeOwedConformance(realRoot.value, settled.scope, (path) => readRepositoryLeafNoFollow(realRoot.value, path));
    if (!judged.ok) return judged;
    breaches.push(...settledBreaches(settled, judged.value));
  }
  return { ok: true, value: settledBreachLines(graph, breaches) };
}

/** Why no Wave Gate may freeze the revised contracts of `graph` yet, or null. */
export function settledConformanceRefusal(root: string, graph: TaskGraph): string | null {
  const observed = observeSettledConformance(root, graph);
  if (!observed.ok) return `the files completed Waves settled could not be judged against the revised contracts: ${observed.error}`;
  return observed.value.length === 0 ? null
    : `code of completed Waves breaks a contract revised since, so the revision cannot be frozen:\n${observed.value.map((line) => `  - ${line}`).join("\n")}`;
}
