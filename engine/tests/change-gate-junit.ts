/**
 * JUnit wrapper for the Change Gate's suites (ADR-0162), for critical-repair
 * enrollment: the engine's required-file report needs a fresh parseable JUnit
 * XML at an exact path on every run, produced by an allowlisted executable
 * (bun). Runs the suites that own the gate's verdicts, its typecheck placement
 * and what a remediation asks of its receipts (ADR-0163). The report path arrives as argv[2].
 */
import { writeVitestJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: change-gate-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeVitestJunitReport({
  suites: [
    "tests/core/change-gate.test.ts",
    "tests/core/type-check-program.test.ts",
    "tests/core/remediation-gate.test.ts",
    "tests/orchestration/change-gate-evidence.test.ts",
    "tests/handlers/helpers/change-check.test.ts",
  ],
  suiteName: "change-gate",
  report,
}));
