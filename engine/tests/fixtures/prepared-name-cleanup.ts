/**
 * Fault injection for the skeleton writer: while `preparedNameCleanup.failure`
 * is set, every removal of a prepared name throws it. Only the writer's
 * prepared names fail: the State File and its sidecars remove their own files
 * as ever. A suite mocks `utils/no-follow-fs` with `failingPreparedCleanup`
 * and resets the failure after each test.
 *
 * It names the mocked module by type only: importing it would load the module
 * its own mock is being made for.
 */
type NoFollowFs = typeof import("../../src/utils/no-follow-fs");

export const preparedNameCleanup: { failure: Error | null } = { failure: null };

export const failingPreparedCleanup = (actual: NoFollowFs): NoFollowFs => ({
  ...actual,
  removeDirectoryFileNoFollow: (...args) => {
    if (preparedNameCleanup.failure !== null && args[1].includes(".loom-skeleton-")) throw preparedNameCleanup.failure;
    actual.removeDirectoryFileNoFollow(...args);
  },
});
