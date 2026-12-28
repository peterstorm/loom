/**
 * A stand-in test runner for the collection question (ADR-0175), run as
 * `node runner.mjs <files>`. `collect.json` holds the path prefixes it
 * collects; it reports each collected file as one testcase, failed when the
 * file cannot be loaded. A file named `fail-setup` makes its own setup fail,
 * which writes the same empty report as collecting nothing (as Vitest does),
 * `no-report` makes it leave none, `one-report` makes only its first run
 * leave one, and `slow` makes it take 20 seconds.
 */
import { VITEST_COLLECTED_NOTHING } from "./test-collection";

export const RUNNER_REPORT = ".loom/completion-reports/affected.junit.xml";

/** The runner's source; `toRoot` leads from its directory to the repository's, where it writes `report`. */
export const collectingRunnerSource = (toRoot = "", report = RUNNER_REPORT): string => `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const files = process.argv.slice(2);
const prefixes = JSON.parse(readFileSync("collect.json", "utf8"));
const collected = existsSync("fail-setup") ? [] : files.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)));
if (existsSync("slow")) await new Promise((resolve) => setTimeout(resolve, 20_000));
if (existsSync("no-report")) process.exit(1);
if (existsSync("one-report")) {
  if (readFileSync("one-report", "utf8") === "left") process.exit(1);
  writeFileSync("one-report", "left");
}
const cases = collected.map((file) => {
  const loads = !readFileSync(file, "utf8").includes("loom collection probe");
  return '<testcase classname="' + file + '" name="load">' + (loads ? "" : "<failure/>") + "</testcase>";
});
writeFileSync("${toRoot}${report}", cases.length === 0 ? ${JSON.stringify(VITEST_COLLECTED_NOTHING)} :
  '<?xml version="1.0"?><testsuites><testsuite name="s" tests="' + cases.length + '">' + cases.join("") + "</testsuite></testsuites>");
process.exit(1);
`;
