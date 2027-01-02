/**
 * How the time of some work grows with its size, for work whose steps nothing
 * counts (a search by a regular expression). A limit in seconds says how busy
 * the machine is; how much longer four times the text takes does not.
 *
 * Where the work is paid from a budget, assert on what was spent instead.
 */

/** The time of four times the work, over the time of the work: 4 where it takes time by its size, 16 where by its square. */
export const LINEAR_AT_MOST = 8;

const timeOf = (work: () => void): number => {
  const from = performance.now();
  work();
  return performance.now() - from;
};

/**
 * How many times longer `work` takes for `large` than for `small`. Each is timed
 * in turn, and the fastest of its `rounds` counts: other processes only ever make
 * one slower.
 */
export function growth<Input>(work: (input: Input) => void, small: Input, large: Input, rounds = 4): number {
  // The first run is compiled as it goes, which would make the small one look slow and the growth small.
  work(small);
  const times = Array.from({ length: rounds }, () => [timeOf(() => work(small)), timeOf(() => work(large))] as const);
  return Math.min(...times.map(([, slow]) => slow)) / Math.min(...times.map(([fast]) => fast));
}
