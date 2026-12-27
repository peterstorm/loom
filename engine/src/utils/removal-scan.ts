/**
 * The repository read behind the Removal and Reshape rules where they judge
 * alone: a plan edit (loom#365) and a Task's start (loom#375). It observes
 * every file the read scope names (`removalNeed`) through the one observation
 * and its fail-closed policy (`observeRepository`). Decompose admission, which
 * judges the pinning tests too, unites that need with theirs instead.
 */

import { removalNeed, type RemovalReadScope, type RemovalSources } from "../core/removals";
import { observeRepository } from "./repository-files";

export type RemovalRead =
  | Readonly<{ ok: true; value: RemovalSources }>
  | Readonly<{ ok: false; error: string }>;

/** The read of a scope that names nothing: no file. */
export const nothingRead = (scope: RemovalReadScope): RemovalRead => ({ ok: true, value: Object.freeze({ scope, texts: new Map() }) });

/** Read every repository file below `root` that `scope` names, path → text. */
export function readRemovalSources(root: string, scope: RemovalReadScope): RemovalRead {
  const seen = observeRepository(root, removalNeed(scope));
  return seen.ok ? { ok: true, value: Object.freeze({ scope, texts: seen.value.texts }) } : seen;
}
