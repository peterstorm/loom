/**
 * The repository read behind the Removal and Reshape rules where they judge
 * alone: a plan edit (loom#365) and a Task's start (loom#375). It asks for the
 * sources of the read scope (`removalQuestion`) through the one observation
 * and its fail-closed policy (`observeRepository`). Decompose admission, which
 * judges the pinning tests too, asks both questions together instead.
 */

import { removalQuestion, removalSources, type RemovalReadScope, type RemovalSources } from "../core/removals";
import { observeRepository, type RepositoryAnswer } from "./repository-files";

export type RemovalRead = RepositoryAnswer<RemovalSources>;

/** The read of a scope that names nothing: no file. */
export const nothingRead = (scope: RemovalReadScope): RemovalRead => ({ ok: true, value: removalSources(scope, new Map()) });

/** Read every repository file below `root` that `scope` names, path → text. */
export const readRemovalSources = (root: string, scope: RemovalReadScope): RemovalRead => observeRepository(root, removalQuestion(scope));
