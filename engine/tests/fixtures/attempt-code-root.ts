/**
 * An attempt's code root for a fixture whose root is only a spelling (a fake
 * port that reads no disk) or a directory the fixture already resolved.
 * Production mints one only in `src/attempt-workspace.ts`.
 */

import type { AttemptRepositoryRoot } from "../../src/attempt-workspace";

export const attemptRootAt = (root: string): AttemptRepositoryRoot => root as AttemptRepositoryRoot;
