/**
 * A stand-in acceptance runner that only loads test files (ADR-0185), run as
 * `node loading-runner.mjs <files>`. A file loads when each value it imports
 * from a relative module is exported there. The runner reports one testcase
 * per file, failed as a file that never loaded when it does not. A file named
 * `whole` makes it compile first, as a Java build does: when any test below
 * `tests/` does not load it says so on stderr and leaves no report. A file
 * named `nameless` makes its report name no test file it was given, and one
 * named `stuck` makes it leave a directory that cannot be removed.
 */

export const LOADING_REPORT = ".loom/completion-reports/acceptance.junit.xml";

export const LOADING_RUNNER = `
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
if (existsSync("stuck") && !existsSync("locked")) { mkdirSync("locked/in", { recursive: true }); chmodSync("locked", 0o500); }
const problemOf = (file) => {
  for (const [, names, from] of readFileSync(file, "utf8").matchAll(/^import \\{([^}]*)\\} from "(\\.[^"]*)";/gm)) {
    const target = join(dirname(file), from) + ".ts";
    if (!existsSync(target)) return "cannot find " + target;
    const missing = names.split(",").map((name) => name.trim()).find((name) => !new RegExp("export (const|function) " + name + "\\\\b").test(readFileSync(target, "utf8")));
    if (missing !== undefined) return missing + " is not exported by " + target;
  }
  return null;
};
if (existsSync("whole")) {
  const problems = readdirSync("tests", { recursive: true }).filter((file) => file.endsWith(".ts")).map((file) => problemOf(join("tests", file))).filter((problem) => problem !== null);
  if (problems.length > 0) { console.error(problems.join("; ")); process.exit(1); }
}
const cases = process.argv.slice(2).map((file) => {
  const problem = problemOf(file);
  return '<testcase classname="' + (existsSync("nameless") ? "elsewhere.test.ts" : file) + '" name="' + (problem === null ? "works" : file) + '">' + (problem === null ? "" : '<failure type="Error" message="' + problem + '"/>') + "</testcase>";
});
writeFileSync("${LOADING_REPORT}", '<?xml version="1.0"?><testsuites><testsuite name="s" tests="' + cases.length + '">' + cases.join("") + "</testsuite></testsuites>");
`;

/** Its declaration in a verification manifest. */
export const LOADING_ACCEPTANCE_RUNNER = {
  executable: "node", args: ["loading-runner.mjs", "{files}"], cwd: ".", timeoutMs: 30_000,
  report: { kind: "required-file", path: LOADING_REPORT },
} as const;
