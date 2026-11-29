/**
 * JUnit wrapper for the retry-appendix round-trip suites, for critical-repair
 * enrollment: the engine's required-file report needs a fresh parseable JUnit
 * XML at an exact path on every run, produced by an allowlisted executable
 * (bun). Runs the real vitest suites that own the round trip — the frame/parse
 * definitions, the observation arms, and the stored-authority observation — and
 * its exit code and summary decide the testcase status. The report path arrives
 * as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: retry-appendix-roundtrip-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: [
    "tests/core/reviewer-retry.test.ts",
    "tests/handlers/retry-appendix-observation.test.ts",
    "tests/handlers/wave-attempt-two-stored-authority.test.ts",
  ],
  suiteName: "retry-appendix-roundtrip",
  report,
}));
