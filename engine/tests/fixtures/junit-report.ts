/**
 * The JUnit report mechanics the critical-repair enrollment wrappers share:
 * run one command, decide one testcase from its exit code, and write a
 * fresh parseable report at the exact path the engine's required-file check
 * names (an allowlisted executable writes it anew on every run).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type ReportTarget = Readonly<{ suiteName: string; report: string }>;

/** Run `suites` with vitest and write the report, as `writeCommandJunitReport` does. */
export const writeVitestJunitReport = ({ suites, ...target }: ReportTarget & Readonly<{ suites: readonly string[] }>): number =>
  writeCommandJunitReport({ ...target, name: `vitest ${suites.join(" ")}`, command: ["npx", "vitest", "run", ...suites, "--reporter=default"] });

/**
 * Run `command` and write the report. Returns its exit code: 0 with a passing
 * testcase, non-zero with a failure carrying the output.
 */
export function writeCommandJunitReport(input: ReportTarget & Readonly<{
  name: string;
  command: readonly [executable: string, ...args: string[]];
}>): number {
  const [executable, ...args] = input.command;
  let output = "";
  let rc = 0;
  try {
    output = execFileSync(executable, args,
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (thrown) {
    const error = thrown as { status?: number; stdout?: string; stderr?: string };
    rc = typeof error.status === "number" ? error.status : 1;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const summary = output.trimEnd().split("\n").pop() ?? "suite failed";
  const failures = rc === 0 ? 0 : 1;
  const testcase = failures === 0
    ? `    <testcase name="${esc(input.name)}" classname="loom.engine"/>\n`
    : `    <testcase name="${esc(input.name)}" classname="loom.engine">\n` +
      `      <failure message="${esc(summary)}"><![CDATA[${output}]]></failure>\n` +
      `    </testcase>\n`;
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n` +
    `  <testsuite name="${esc(input.suiteName)}" tests="1" failures="${failures}" errors="0" skipped="0">\n` +
    testcase +
    `  </testsuite>\n</testsuites>\n`;
  const absolute = path.isAbsolute(input.report) ? input.report : path.resolve(process.cwd(), "..", input.report);
  mkdirSync(path.dirname(absolute), { recursive: true });
  const tmp = `${absolute}.tmp-${process.pid}`;
  writeFileSync(tmp, xml);
  renameSync(tmp, absolute);
  return rc;
}
