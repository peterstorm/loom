/**
 * JUnit wrapper for the suites of an attempt's own worktree and the copy of
 * the main tree it starts from (ADR-0167, ADR-0038), for critical-repair
 * enrollment. The report path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: attempt-workspace-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: [
    "tests/orchestration/attempt-worktree.test.ts",
    "tests/orchestration/attempt-installer.test.ts",
    "tests/orchestration/owner-mutation-workspace.test.ts",
  ],
  suiteName: "attempt-workspace",
  report,
}));
