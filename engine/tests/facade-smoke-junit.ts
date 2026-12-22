/**
 * JUnit wrapper for the orchestration façade smoke, for critical-repair
 * enrollment: the script starts a clean and a critical remediation through
 * fresh CLI processes, as an operator does. The report path arrives as argv[2].
 */
import { writeCommandJunitReport } from "./fixtures/junit-report";

const report = process.argv[2];
if (!report) {
  console.error("usage: facade-smoke-junit.ts <report-path>");
  process.exit(2);
}

process.exit(writeCommandJunitReport({
  name: "smoke-orchestration-facades",
  command: ["bun", "../scripts/smoke-orchestration-facades.ts"],
  suiteName: "facade-smoke",
  report,
}));
