/**
 * What the stop-check planner asks of an attempt's tree beyond its changed
 * files. The shell builds one value for the tree it resolved, so a plan can
 * never pair one tree's Test Support reach with another's files.
 */

import type { ReviewPath } from "./review-packet";
import { NO_TEST_SUPPORT_REACH, type TestSupportReach } from "./test-support-reach";

export type AttemptTree = Readonly<{
  /** The reach of each changed Test Support File (ADR-0111); a file it does
   *  not resolve goes to the runner as itself. */
  reach: TestSupportReach;
  /** Whether a file exists at stop time, asked of the test files the Task
   *  declares. In the shell this reads the filesystem. */
  exists: (path: ReviewPath) => boolean;
}>;

/** No tree to ask: nothing resolves and no declared file is there. For a stop
 *  without a live attempt, and for a caller that reads only the acceptance arm. */
export const NO_ATTEMPT_TREE: AttemptTree = Object.freeze({ reach: NO_TEST_SUPPORT_REACH, exists: () => false });
