/**
 * An attempt's code root for a fixture whose root is only a spelling (a fake
 * port that reads no disk) or a directory the fixture already resolved.
 * Production mints one only in `src/attempt-workspace.ts`.
 */

import type { AttemptRepositoryRoot } from "../../src/attempt-workspace";
import { parseImplementationAuthorityDigest, type ImplementationAuthorityDigest } from "../../src/core/implementation-completion";

export const attemptRootAt = (root: string): AttemptRepositoryRoot => root as AttemptRepositoryRoot;

/** An attempt's authority digest: one hex digit, repeated. */
export function attemptDigest(digit: string): ImplementationAuthorityDigest {
  const digest = parseImplementationAuthorityDigest(digit.repeat(64));
  if (!digest.ok) throw new Error(`not a hex digit: ${digit}`);
  return digest.value;
}
