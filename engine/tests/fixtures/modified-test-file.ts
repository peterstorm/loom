/**
 * A modified Jupiter test class and its engine runs (ADR-0118): the Surefire
 * report of the class before and after a change, each arm's identities as the
 * receipt records them, and the ledger facts settlement reads. Shared by the
 * modified-file decision's tests and the new-test verdict's.
 */

import { readTestReportText, testRunSummary } from "../../src/core/structured-test-report";
import {
  parseTestcaseIdentity,
  recordedComparisons,
  UNREADABLE_COMPARISONS,
  type ArmObservation,
  type ObservedOutcome,
  type RecordedComparisons,
  type TestcaseComparison,
  type TestcaseComparisons,
} from "../../src/core/testcase-comparison";
import { AGENT_COMMAND_ORIGIN, type Evidence } from "../../src/machine/types";
import { gitSha } from "./git-sha";
import { engineRunPolicy } from "./engine-run-policy";

export const ROOT = "/work/alert-bridge";
export const EXISTING_TEST = "src/test/java/dk/acme/alert/AlertRouterTest.java";
export const ROUTER = "dk.acme.alert.AlertRouterTest";
export const START_SHA = gitSha("5".repeat(40));

/** A Jupiter class in the same module: qualified classname, dynamic and repeated invocations. */
export const JUPITER_ROUTER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite version="3.0" name="dk.acme.alert.AlertRouterTest" time="0.112" tests="3" errors="0" skipped="0" failures="0">
  <testcase name="routesByTenant" classname="dk.acme.alert.AlertRouterTest" time="0.040"/>
  <testcase name="retries()[1]" classname="dk.acme.alert.AlertRouterTest" time="0.003"/>
  <testcase name="retries()[2]" classname="dk.acme.alert.AlertRouterTest" time="0.002"/>
</testsuite>
`;

type TestRunOrigin = Extract<Evidence, { kind: "TestRun" }>["origin"];

/** One TestRun fact of a JUnit report, an agent's own command unless an origin is given. */
export function run(xml: string, exit = 0, origin: TestRunOrigin = AGENT_COMMAND_ORIGIN): Evidence {
  const report = testRunSummary(readTestReportText(xml), "junit-xml");
  if (report === null) throw new Error("fixture report must parse as a JUnit TestRun summary");
  return { kind: "TestRun", origin, command: "mvn -q test", exit, report };
}

export const write = (path: string): Evidence => ({ kind: "FileWrite", path, via: "tool" });

/** One arm as the receipt records it: each name the router class's testcase, passed unless the entry says otherwise. */
export const arm = (...entries: readonly (string | readonly [string, ObservedOutcome])[]): ArmObservation => ({
  kind: "observed",
  testcases: entries.map((entry) => {
    const [name, outcome] = typeof entry === "string" ? [entry, "passed" as const] : entry;
    const identity = parseTestcaseIdentity(`${ROUTER}#${name}`);
    if (identity === null) throw new Error("fixture names are never blank");
    return { identity, outcome };
  }),
});

export const BASELINE_ROUTER = arm("routesByTenant", "retries()[1]", "retries()[2]");

export const comparison = (current: ArmObservation, overrides: Partial<TestcaseComparison> = {}): TestcaseComparison =>
  ({ file: EXISTING_TEST, baselineRevision: START_SHA, baseline: BASELINE_ROUTER, current, ...overrides });

/** The router class's Surefire report after the change, one more testcase per name given. */
export const routerXml = (...added: readonly (readonly [string, "passed" | "skipped"])[]): string => JUPITER_ROUTER_XML
  .replace('tests="3"', `tests="${3 + added.length}"`)
  .replace('skipped="0"', `skipped="${added.filter(([, outcome]) => outcome === "skipped").length}"`)
  .replace("</testsuite>", `${added.map(([name, outcome]) =>
    `  <testcase name="${name}" classname="${ROUTER}" time="0.001">${outcome === "skipped" ? '<skipped message="@Disabled"/>' : ""}</testcase>\n`).join("")}</testsuite>`);

export const ENGINE = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "e".repeat(64) } as const;
/** The policy that admits `ENGINE` runs: an implementing attempt, whose runs count whatever their scope. */
export const ENGINE_POLICY = engineRunPolicy(ROOT, ENGINE.manifestDigest);

/** An engine run whose fact records `testcases` as given. */
function engineRunRecording(xml: string, testcases: RecordedComparisons): Evidence {
  const plain = run(xml, 0, ENGINE);
  if (plain.kind !== "TestRun") throw new Error("unreachable");
  return { ...plain, testcases };
}

/** An engine run that compared the modified file with its baseline. */
export const comparedRun = (xml: string, comparisons: TestcaseComparisons): Evidence =>
  engineRunRecording(xml, recordedComparisons(comparisons));

/** An engine run whose ledger line carried a `testcases` field its parse refused. */
export const unreadableRun = (xml: string): Evidence => engineRunRecording(xml, UNREADABLE_COMPARISONS);
