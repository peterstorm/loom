/**
 * JUnit wrapper for the Branch Review and Fix Review suites (ADR-0166), for
 * critical-repair enrollment: the pure judgment, and the branch driven through
 * the orchestration helper with the ledger records that leaves and the files its reviewers leave (ADR-0181). The report path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: branch-review-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: [
    "tests/core/branch-review.test.ts",
    "tests/core/fix-review.test.ts",
    "tests/handlers/helpers/batch-tree.integration.test.ts",
    "tests/handlers/helpers/branch-review.integration.test.ts",
    "tests/handlers/helpers/programs/branch-review-judgment.integration.test.ts",
    "tests/handlers/helpers/programs/branch-review-record.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-native.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-readers.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-refusals.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-successor.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-successor-verifier.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-restart-verifier.integration.test.ts",
    "tests/handlers/helpers/programs/standalone-resume-failures.integration.test.ts",
  ],
  suiteName: "branch-review",
  report,
}));
