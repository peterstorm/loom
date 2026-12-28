/**
 * The race hook every skeleton-writer race test shares: run a concurrent
 * edit at the skeleton writer's first draw of randomness, its prepared name.
 *
 * The writer draws that name once the no-follow walk and the directory opens
 * are done, before it writes the replacement, reads the target's digest and
 * publishes. The writer entry points and `refreshRevisedSkeletons` draw no
 * randomness before it, so there the first draw is the writer's. The
 * `revise-contract` handler writes under the TaskGraph lock, whose taking
 * draws `LOCK_DRAWS` times first; a caller that goes through it says so.
 *
 * The hook fires once; the caller asserts `fired()`, and what the race did to
 * the file, so a path that draws otherwise fails loudly instead of passing
 * without its race.
 */

import { vi } from "vitest";

export type RaceHook = Readonly<{ fired: () => boolean }>;

/** The draws of taking an uncontended TaskGraph lock: its owner token and the name its claim is prepared under. */
export const LOCK_DRAWS = 2;

/** Run `during` once, at the `Math.random` draw after `earlier` others; every other draw is real. */
export function duringPreparedName(during: () => void, earlier = 0): RaceHook {
  const random = Math.random.bind(Math);
  let draws = 0;
  vi.spyOn(Math, "random").mockImplementation(() => {
    draws += 1;
    if (draws === earlier + 1) during();
    return random();
  });
  return { fired: () => draws > earlier };
}
