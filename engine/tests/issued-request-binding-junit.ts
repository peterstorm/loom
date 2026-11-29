/**
 * JUnit wrapper for the issued-request binding suite, for critical-repair
 * enrollment: the engine's required-file report needs a fresh parseable JUnit
 * XML at an exact path on every run, produced by an allowlisted executable
 * (bun). Runs the real vitest suite; its exit code and summary decide the
 * testcase status. The report path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: issued-request-binding-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: ["tests/handlers/helpers/programs/issued-request-binding.test.ts"],
  suiteName: "issued-request-binding",
  report,
}));
