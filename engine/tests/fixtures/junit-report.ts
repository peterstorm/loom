/**
 * The JUnit report mechanics both critical-repair enrollment wrappers share:
 * run a vitest suite list, decide one testcase from its exit code, and write a
 * fresh parseable report at the exact path the engine's required-file check
 * names (an allowlisted executable writes it anew on every run).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Run `suites` with vitest and write the report. Returns the vitest exit code:
 * 0 with a passing testcase, non-zero with a failure carrying the output.
 */
export function writeVitestJunitReport(input: Readonly<{
  suites: readonly string[];
  suiteName: string;
  report: string;
}>): number {
  let output = "";
  let rc = 0;
  try {
    output = execFileSync("npx", ["vitest", "run", ...input.suites, "--reporter=default"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (thrown) {
    const error = thrown as { status?: number; stdout?: string; stderr?: string };
    rc = typeof error.status === "number" ? error.status : 1;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const summary = output.trimEnd().split("\n").pop() ?? "suite failed";
  const failures = rc === 0 ? 0 : 1;
  const name = `vitest ${input.suites.join(" ")}`;
  const testcase = failures === 0
    ? `    <testcase name="${esc(name)}" classname="loom.engine"/>\n`
    : `    <testcase name="${esc(name)}" classname="loom.engine">\n` +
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
