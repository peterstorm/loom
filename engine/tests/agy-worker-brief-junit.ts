/**
 * JUnit wrapper for the suites that prove an agy worker is given the brief of
 * the request it judges (ADR-0038), for critical-repair enrollment. The report
 * path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: agy-worker-brief-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: ["tests/pi/agy-worker-brief.test.ts", "tests/pi/agy-worker-e2e.test.ts"],
  suiteName: "agy-worker-brief",
  report,
}));
