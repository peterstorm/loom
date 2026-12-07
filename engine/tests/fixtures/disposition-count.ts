/**
 * A Review Run's `dispositions_seen`, minted through the production parser, so
 * a suite never casts a number to the brand.
 */
import { parseDispositionCount } from "../../src/core/disposition-count";
import type { DispositionCount } from "../../src/core/findings-shape";

export function dispositionCount(count: number): DispositionCount {
  const parsed = parseDispositionCount(count);
  if (parsed === null) throw new Error(`${count} is not a disposition count`);
  return parsed;
}
