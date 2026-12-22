/**
 * JUnit wrapper for the Changed-File Lint's suites (ADR-0164), for
 * critical-repair enrollment: the suites that own the verdict, the one scope
 * its callers share, the stop that holds and the settlement that refuses. The
 * report path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: changed-file-lint-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: [
    "tests/core/changed-file-lint.test.ts",
    "tests/handlers/helpers/changed-file-lint-observation.test.ts",
    "tests/handlers/helpers/exact-implementation-settlement.test.ts",
    "tests/handlers/stop-checks.test.ts",
  ],
  suiteName: "changed-file-lint",
  report,
}));
