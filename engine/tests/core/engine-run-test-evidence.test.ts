/**
 * Engine-run test evidence (loom#198, Cause 1): the receipt `helper run-tests`
 * prints, the TestRun the recorder mints from it, the TaskGraph's frozen
 * `test_evidence` mode, and the one admission rule the I6 judge and the test
 * verdict read.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  ENGINE_TEST_RUN_RECEIPT_PREFIX,
  engineRunReportNotice,
  formatEngineTestRunReceipt,
  parseEngineTestRunReceipt,
  readEngineRunReport,
  type EngineTestRunReceipt,
  type LeftReport,
} from "../../src/core/engine-test-run";
import { REPORT_REMEDY } from "../../src/core/missing-report";
import {
  adoptEngineRunTestEvidence,
  engineRunTestEvidence,
  parseTestEvidenceField,
  POPULATION_ADOPTION,
  testEvidenceModeNotice,
  testEvidencePolicyOf,
} from "../../src/core/test-evidence-authority";
import { admitsTestRun, AGENT_COMMAND_EVIDENCE, type TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import { judgeRedThenGreen, readRedThenGreen } from "../../src/core/red-then-green";
import { resolveTestEvidence } from "../../src/core/implementation-evidence";
import { extractEvidence } from "../../src/machine/extract-evidence";
import type { Evidence } from "../../src/machine/types";
import { classifiedFiles } from "../fixtures/classified-files";
import { claudeCall } from "../fixtures/claude-tool-call";
import { mutationManifest, junitReport } from "../fixtures/task-mutation";
import { failing, IMPL, passing, report, TEST_A } from "../fixtures/red-then-green-status-fixtures";
import { graphFixture } from "../fixtures/task-lifecycle";
import { AGENT_COMMAND_ORIGIN } from "../../src/machine/types";
import { parseEvidenceLine } from "../../src/machine/evidence";
import { mutationRunFiles } from "../../src/core/task-mutation-check";
import { parseTestcaseIdentity, type TestcaseComparison } from "../../src/core/testcase-comparison";
import { gitSha } from "../fixtures/git-sha";
import { parseRunScope, unobserved, type RunScope } from "../../src/core/run-scope";
import { engineRunOrigin, engineRunOriginWire, preImplementationScope } from "../fixtures/engine-run-policy";

const ROOT = "/repo";
const MANIFEST = mutationManifest();
const DIGEST = MANIFEST.manifestDigest;
const ENGINE_CLI = "/loom/engine/src/cli.ts";
const isEngineCli = (word: string): boolean => word === ENGINE_CLI;
const POPULATED = engineRunTestEvidence(MANIFEST, POPULATION_ADOPTION);
if (!POPULATED.ok) throw new Error(`fixture manifest cannot run engine tests: ${POPULATED.error}`);
/** An implementing attempt whose implementation file did not exist when it began. */
const ENGINE_POLICY: TestEvidencePolicy = testEvidencePolicyOf(POPULATED.value, ROOT, { attempt_artifact_baseline: [{ artifact: IMPL, snapshot: { kind: "missing" } }] });

const REPORT = ".loom/completion-reports/affected.junit.xml";
const NOTHING_LEFT: LeftReport = { kind: "missing", path: REPORT, found: "nothing" };

const STEADY: RunScope = parseRunScope({ kind: "steady", artifacts: [] });

const receipt = (overrides: Partial<EngineTestRunReceipt> = {}): EngineTestRunReceipt => ({
  repositoryRoot: ROOT,
  manifestDigest: DIGEST,
  files: [TEST_A],
  exit: 1,
  report: report([failing(TEST_A)]),
  scope: STEADY,
  ...overrides,
});

const RUN_TESTS = `bun ${ENGINE_CLI} helper run-tests --files ${TEST_A}`;

/** The events one Claude Code Bash call mints, with the engine CLI recognized. */
const mint = (command: string, stdout: string, exit = 0): readonly Evidence[] =>
  extractEvidence(claudeCall("Bash", { command }, { exit_code: exit, stdout }), () => null, isEngineCli).events;

const engineRuns = (events: readonly Evidence[]) =>
  events.filter((event) => event.kind === "TestRun" && event.origin.kind === "engine-run");

describe("the engine test-run receipt", () => {
  it("round-trips through its one format and parse", () => {
    const line = formatEngineTestRunReceipt(receipt());
    const parsed = parseEngineTestRunReceipt(`run-tests: exit 1\n${line}\n`);
    expect(parsed).toEqual({ ok: true, value: receipt() });
  });

  it("is read only from the last non-empty line: a receipt a test printed earlier is not one", () => {
    const forged = formatEngineTestRunReceipt(receipt({ exit: 0, report: report([passing(TEST_A)]) }));
    expect(parseEngineTestRunReceipt(`${forged}\nsome later runner output\n`).ok).toBe(false);
  });

  it("refuses a receipt with an extra key, a relative root, a bad digest, a repeated file or a non-integer exit", () => {
    const wire = (patch: Record<string, unknown>): string => {
      const body = JSON.parse(formatEngineTestRunReceipt(receipt()).slice(ENGINE_TEST_RUN_RECEIPT_PREFIX.length)) as Record<string, unknown>;
      return `${ENGINE_TEST_RUN_RECEIPT_PREFIX}${JSON.stringify({ ...body, ...patch })}`;
    };
    for (const patch of [
      { extra: true },
      { repositoryRoot: "repo" },
      { manifestDigest: "abc" },
      { files: [TEST_A, TEST_A] },
      { files: [] },
      { exit: 0.5 },
      { kind: "other" },
      { schemaVersion: 4 },
      // Schema 2 carries no run scope.
      { schemaVersion: 2 },
      { scope: { kind: "steady" } },
      { scope: null },
      // Schema 1 carries no comparisons.
      { schemaVersion: 1 },
    ]) {
      expect(parseEngineTestRunReceipt(wire(patch)).ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it("refuses a report the summary constructor would not mint", () => {
    const body = JSON.parse(formatEngineTestRunReceipt(receipt()).slice(ENGINE_TEST_RUN_RECEIPT_PREFIX.length)) as Record<string, unknown>;
    const forged = { ...body, report: { ...(body.report as Record<string, unknown>), failed: 99 } };
    expect(parseEngineTestRunReceipt(`${ENGINE_TEST_RUN_RECEIPT_PREFIX}${JSON.stringify(forged)}`).ok).toBe(false);
  });
});

describe("the receipt's baseline comparisons (ADR-0118)", () => {
  const LATE = parseTestcaseIdentity("window late");
  if (LATE === null) throw new Error("fixture names are never blank");
  const COMPARED: TestcaseComparison = {
    file: TEST_A,
    baselineRevision: gitSha("7".repeat(40)),
    baseline: { kind: "observed", testcases: [] },
    current: { kind: "observed", testcases: [{ identity: LATE, outcome: "passed" }] },
  };
  const body = (overrides: Partial<EngineTestRunReceipt> = {}): Record<string, unknown> =>
    JSON.parse(formatEngineTestRunReceipt(receipt(overrides)).slice(ENGINE_TEST_RUN_RECEIPT_PREFIX.length)) as Record<string, unknown>;
  const wire = (raw: Record<string, unknown>): string => `${ENGINE_TEST_RUN_RECEIPT_PREFIX}${JSON.stringify(raw)}`;

  it("round-trips through the receipt, and mints onto the engine-run TestRun", () => {
    const line = formatEngineTestRunReceipt(receipt({ exit: 0, report: report([passing(TEST_A)]), testcases: [COMPARED] }));
    expect(parseEngineTestRunReceipt(line)).toMatchObject({ ok: true, value: { testcases: [COMPARED] } });
    expect(engineRuns(mint(RUN_TESTS, `${line}\n`)))
      .toEqual([expect.objectContaining({ testcases: { kind: "compared", comparisons: [COMPARED] } })]);
  });

  it("mints no testcases field when the run compared nothing: every other TestRun line keeps its shape", () => {
    const [run] = engineRuns(mint(RUN_TESTS, `${formatEngineTestRunReceipt(receipt())}\n`));
    expect(run).not.toHaveProperty("testcases");
  });

  it("has one representation for no comparison: absent in memory, `[]` on the schema 2 wire, absent again once parsed", () => {
    expect(body().testcases).toEqual([]);
    const parsed = parseEngineTestRunReceipt(formatEngineTestRunReceipt(receipt()));
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value).not.toHaveProperty("testcases");
  });

  it("still parses a schema 1 receipt, printed by an earlier engine's helper, comparing nothing", () => {
    const { testcases: _none, scope: _scope, ...schema1 } = body();
    const parsed = parseEngineTestRunReceipt(wire({ ...schema1, schemaVersion: 1 }));
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value).not.toHaveProperty("testcases");
  });

  it("refuses a comparison of a file the run did not name, and a malformed one", () => {
    expect(parseEngineTestRunReceipt(wire({ ...body(), testcases: [{ ...COMPARED, file: "src/other.test.ts" }] })).ok).toBe(false);
    expect(parseEngineTestRunReceipt(wire({ ...body(), testcases: [{ ...COMPARED, credited: 1 }] })).ok).toBe(false);
    expect(parseEngineTestRunReceipt(wire({ ...body(), testcases: null })).ok).toBe(false);
  });
});

describe("the receipt's Run Scope (ADR-0127)", () => {
  const SCOPE = parseRunScope({ kind: "steady", artifacts: [{ artifact: IMPL, snapshot: { kind: "sha256", digest: "a".repeat(64) } }] });
  const MOVED = parseRunScope({ kind: "moved", artifacts: [IMPL], held: [{ artifact: TEST_A, snapshot: { kind: "missing" } }] });
  if (SCOPE.kind !== "steady" || MOVED.kind !== "moved") throw new Error("fixture scopes must parse");
  const body = (): Record<string, unknown> =>
    JSON.parse(formatEngineTestRunReceipt(receipt()).slice(ENGINE_TEST_RUN_RECEIPT_PREFIX.length)) as Record<string, unknown>;
  const wire = (raw: Record<string, unknown>): string => `${ENGINE_TEST_RUN_RECEIPT_PREFIX}${JSON.stringify(raw)}`;

  it("round-trips a steady and a moved scope, and mints each onto the engine-run TestRun", () => {
    for (const scope of [SCOPE, MOVED]) {
      const line = formatEngineTestRunReceipt(receipt({ scope }));
      expect(parseEngineTestRunReceipt(line)).toMatchObject({ ok: true, value: { scope } });
      expect(engineRuns(mint(RUN_TESTS, `${line}\n`))).toEqual([expect.objectContaining({ origin: expect.objectContaining({ scope }) })]);
    }
  });

  it("reads a schema 2 or schema 1 receipt, printed by an earlier engine, as a run whose scope was not observed", () => {
    const { scope: _none, ...schema2 } = body();
    const { testcases: _comparisons, ...schema1 } = schema2;
    for (const raw of [{ ...schema2, schemaVersion: 2 }, { ...schema1, schemaVersion: 1 }]) {
      expect(parseEngineTestRunReceipt(wire(raw))).toMatchObject({ ok: true, value: { scope: { kind: "unobserved" } } });
    }
  });

  it("refuses a schema 3 receipt with a malformed scope whole", () => {
    expect(parseEngineTestRunReceipt(wire({ ...body(), scope: { kind: "moved", artifacts: [], held: [] } })).ok).toBe(false);
    expect(parseEngineTestRunReceipt(wire({ ...body(), scope: { kind: "moved", artifacts: [IMPL] } })).ok).toBe(false);
    expect(parseEngineTestRunReceipt(wire({ ...body(), scope: { kind: "steady", artifacts: [{ artifact: "/abs", snapshot: { kind: "missing" } }] } })).ok).toBe(false);
  });
});

describe("the ledger's engine-run scope, read back (ADR-0127)", () => {
  const epoch = "agent-1:code-implementer-agent";
  const line = (event: Record<string, unknown>): string =>
    JSON.stringify({ epoch, event: { kind: "TestRun", command: "run", exit: 1, report: null, ...event } });
  const BINDING = { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST };
  const originOf = (event: Record<string, unknown>) => {
    const parsed = parseEvidenceLine(line(event));
    if (!parsed.ok || parsed.value.event.kind !== "TestRun") throw new Error("expected a TestRun line");
    return parsed.value.event.origin;
  };
  const STEADY_WIRE = { kind: "steady", artifacts: [{ artifact: IMPL, snapshot: { kind: "missing" } }] };

  it("re-mints the scope an engine-run origin carries", () => {
    expect(originOf({ origin: { ...BINDING, scope: STEADY_WIRE } })).toEqual({ ...BINDING, scope: STEADY_WIRE });
  });

  it("reads an engine-run origin recorded before Run Scopes as unobserved, saying so", () => {
    expect(originOf({ origin: BINDING })).toEqual({
      ...BINDING,
      scope: { kind: "unobserved", reason: "the ledger line was recorded before Run Scopes, so it carries none" },
    });
  });

  it.each<[string, unknown]>([
    ["a malformed scope", { kind: "steady" }],
    ["a truncated field", null],
    ["a moved scope that names no artifact", { kind: "moved", artifacts: [], held: [] }],
  ])("reads %s back as unobserved, never as steady", (_label, scope) => {
    expect(originOf({ origin: { ...BINDING, scope } })).toMatchObject({ kind: "engine-run", scope: { kind: "unobserved" } });
  });

  it("gives an agent's own command no scope: only an engine run's receipt can carry one", () => {
    expect(originOf({ origin: undefined, scope: STEADY_WIRE })).toEqual(AGENT_COMMAND_ORIGIN);
  });

  it("writes the minted fact to the ledger as exactly the line that reads it back (the domain shape is the wire shape)", () => {
    for (const scope of [STEADY, preImplementationScope([IMPL]), parseRunScope({ kind: "moved", artifacts: [IMPL], held: [] }), unobserved("EACCES")]) {
      const [minted] = engineRuns(mint(RUN_TESTS, `${formatEngineTestRunReceipt(receipt({ scope }))}\n`));
      if (minted === undefined) throw new Error("expected an engine run");
      const parsed = parseEvidenceLine(JSON.stringify({ epoch, event: minted }));
      expect(parsed.ok && parsed.value.event).toEqual(minted);
    }
  });
});

describe("readEngineRunReport: what a finished engine run yields", () => {
  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const wrote = (content: string): LeftReport => ({ kind: "text", path: REPORT, text: content });

  it("is the runner's JUnit report, whatever the exit", () => {
    const junit = text(junitReport([{ file: TEST_A, name: "t", outcome: "failed" }]));
    const read = readEngineRunReport([TEST_A], 1, wrote(junit));
    expect(read).toMatchObject({ kind: "summarized", summary: { source: "junit-xml", total: 1, failed: 1 } });
    expect(engineRunReportNotice(read)).toBeNull();
  });

  it("is the runner's Vitest JSON report, read as the format it is", () => {
    const vitest = JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0 });
    expect(readEngineRunReport([TEST_A], 0, wrote(vitest))).toMatchObject({ kind: "summarized", summary: { source: "vitest-json", total: 1, failed: 0 } });
  });

  it("is a runner-crash summary when the runner exited non-zero without a report", () => {
    const crash = readEngineRunReport([TEST_A], 1, NOTHING_LEFT);
    expect(crash).toMatchObject({ kind: "absent", summary: { source: "runner-crash", total: 1, failed: 1 } });
    expect(crash.summary?.files).toEqual({ kind: "recorded", results: [expect.objectContaining({ file: TEST_A, collectionError: true })] });
    // The runner's own output explains a crash, so no remedy follows.
    expect(engineRunReportNotice(crash)).toBe(`the runner wrote no report: nothing is at ${REPORT}; the run counts as a runner crash`);
  });

  it("is nothing when the runner exited 0 without one: an exit alone proves nothing, and the notice says what to do", () => {
    const stale = { kind: "missing", path: REPORT, found: "stale-file" } as const;
    const absent = readEngineRunReport([TEST_A], 0, stale);
    expect(absent).toEqual({ kind: "absent", missing: stale, summary: null });
    expect(engineRunReportNotice(absent)).toBe(
      `the runner wrote no report: the file at ${REPORT} is from before the run; ` +
      `the run counts as having no readable report, which proves nothing: ${REPORT_REMEDY}`,
    );
  });

  it("is nothing when the report is empty, and the notice says that it is, not that its format is unknown", () => {
    const empty = readEngineRunReport([TEST_A], 0, wrote(" \n"));
    expect(empty).toEqual({ kind: "empty", path: REPORT, summary: null });
    expect(engineRunReportNotice(empty)).toBe(
      `the runner's report ${REPORT} is empty; the run counts as having no readable report, which proves nothing: ${REPORT_REMEDY}`,
    );
    expect(readEngineRunReport([TEST_A], 1, wrote(""))).toMatchObject({ kind: "empty", summary: { source: "runner-crash" } });
  });

  it("names why a report it left yields no summary, and counts the run as a crash or as no report", () => {
    const unrecognized = readEngineRunReport([TEST_A], 1, wrote("not a report"));
    expect(unrecognized).toMatchObject({ kind: "refused", refusal: { kind: "unrecognized" }, summary: { source: "runner-crash" } });
    expect(engineRunReportNotice(unrecognized))
      .toBe("the runner's report is neither Vitest JSON nor JUnit XML; the run counts as a runner crash");
    const notWellFormed = '<testsuite tests="1">\n<testcase classname="c" name="a"><system-out>\uFFFF</system-out></testcase>\n</testsuite>';
    const malformed = readEngineRunReport([TEST_A], 0, wrote(notWellFormed));
    expect(malformed).toEqual({
      kind: "refused",
      refusal: { kind: "malformed-xml", defect: { kind: "illegal-character", codePoint: 0xffff, line: 2, column: 46 } },
      summary: null,
    });
    expect(engineRunReportNotice(malformed)).toBe(
      "the runner's report is not well-formed XML: U+FFFF at line 2, column 46 is not an XML 1.0 character; " +
      "the run counts as having no readable report",
    );
  });
});

describe("minting: only a sole bare engine invocation with a receipt is an engine run", () => {
  const stdout = `run-tests: exit 1\n${formatEngineTestRunReceipt(receipt())}\n`;

  it("mints an engine-run TestRun bound to the receipt's root and manifest", () => {
    const [run] = engineRuns(mint(RUN_TESTS, stdout));
    expect(run).toMatchObject({ kind: "TestRun", origin: { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST }, exit: 1 });
  });

  it("mints it from the command as Loom prints it, with bun started in /", () => {
    expect(engineRuns(mint(RUN_TESTS.replace(/^bun /, "bun --cwd=/ "), stdout))).toHaveLength(1);
  });

  it.each([
    ["an environment prefix", `CI=1 ${RUN_TESTS}`],
    ["a chain", `cd /repo && ${RUN_TESTS}`],
    ["a second command", `${RUN_TESTS}; true`],
    ["a pipe", `${RUN_TESTS} | tail -1`],
    ["a redirect", `${RUN_TESTS} > /tmp/out.txt`],
    ["a command substitution", `bun $(echo ${ENGINE_CLI}) helper run-tests --files ${TEST_A}`],
    ["a look-alike CLI", `bun /elsewhere/cli.ts helper run-tests --files ${TEST_A}`],
    ["bun started in another directory", `bun --cwd=/elsewhere ${ENGINE_CLI} helper run-tests --files ${TEST_A}`],
    ["another helper", `bun ${ENGINE_CLI} helper mutation-check --task T1`],
    ["a printed receipt", `printf '%s\\n' receipt`],
  ])("mints none through %s", (_label, command) => {
    expect(engineRuns(mint(command, stdout))).toEqual([]);
  });

  it("mints none when the receipt is not the last line", () => {
    expect(engineRuns(mint(RUN_TESTS, `${stdout}trailing\n`))).toEqual([]);
  });

  it("an agent's own test command is still recorded, as an agent-command run", () => {
    const events = mint("npx vitest run", "", 0);
    expect(events.filter((event) => event.kind === "TestRun")).toEqual([expect.objectContaining({ origin: { kind: "agent-command" } })]);
  });
});

describe("the test_evidence field", () => {
  it("parses population and operator adoptions bound to the frozen manifest", () => {
    expect(parseTestEvidenceField({ kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "population" }, MANIFEST))
      .toEqual({ ok: true, value: { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "population" } });
    expect(parseTestEvidenceField({ kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "operator", reason: "mocha" }, MANIFEST))
      .toEqual({ ok: true, value: { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "operator", reason: "mocha" } });
    expect(parseTestEvidenceField(undefined, MANIFEST)).toEqual({ ok: true, value: undefined });
  });

  it.each([
    ["another manifest's digest", { kind: "engine-run", manifestDigest: "f".repeat(64), adoptedBy: "population" }, MANIFEST],
    ["a manifest without an affectedRunner", { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "population" }, mutationManifest({ affectedRunner: undefined })],
    ["no manifest", { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "population" }, undefined],
    ["a reason on a population adoption", { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "population", reason: "x" }, MANIFEST],
    ["an operator adoption without a reason", { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "operator" }, MANIFEST],
    ["an unknown adopter", { kind: "engine-run", manifestDigest: DIGEST, adoptedBy: "agent" }, MANIFEST],
    ["another kind", { kind: "agent-command", manifestDigest: DIGEST, adoptedBy: "population" }, MANIFEST],
  ])("refuses %s", (_label, raw, manifest) => {
    expect(parseTestEvidenceField(raw, manifest).ok).toBe(false);
  });
});

describe("adoptEngineRunTestEvidence: the operator's adoption", () => {
  const graph = { ...graphFixture([]), verification_manifest: MANIFEST };

  it("installs the mode with the operator's reason, and is idempotent", () => {
    const adopted = adoptEngineRunTestEvidence(graph, "the project runs mocha");
    expect(adopted).toMatchObject({ ok: true, value: { kind: "adopted", testEvidence: { adoptedBy: "operator", reason: "the project runs mocha", manifestDigest: DIGEST } } });
    if (!adopted.ok || adopted.value.kind !== "adopted") throw new Error("expected adoption");
    expect(adoptEngineRunTestEvidence(adopted.value.graph, "again")).toMatchObject({ ok: true, value: { kind: "already-adopted" } });
  });

  it.each([
    ["outside execute", { ...graph, current_phase: "decompose" as const }, "why"],
    ["while an attempt is reserved", { ...graph, executing_tasks: ["T1"] }, "why"],
    ["without an affectedRunner", { ...graph, verification_manifest: mutationManifest({ affectedRunner: undefined }) }, "why"],
    ["with a blank reason", graph, "  "],
    ["with a multi-line reason", graph, "a\nb"],
  ])("refuses %s", (_label, candidate, reason) => {
    expect(adoptEngineRunTestEvidence(candidate, reason).ok).toBe(false);
  });
});

describe("admission: the one rule", () => {
  const agentRun: Extract<Evidence, { kind: "TestRun" }> = { kind: "TestRun", origin: { kind: "agent-command" }, command: "npx vitest", exit: 0, report: null };
  const engineRun = (repositoryRoot: string, manifestDigest: string): Extract<Evidence, { kind: "TestRun" }> =>
    ({ kind: "TestRun", origin: { kind: "engine-run", repositoryRoot, manifestDigest, scope: STEADY }, command: RUN_TESTS, exit: 0, report: null });

  it("a graph without the mode admits every run", () => {
    expect(admitsTestRun(AGENT_COMMAND_EVIDENCE, agentRun)).toBe(true);
    expect(admitsTestRun(AGENT_COMMAND_EVIDENCE, engineRun("/elsewhere", "0".repeat(64)))).toBe(true);
  });

  it("an engine-run graph admits only its own repository's runs under its own manifest", () => {
    fc.assert(fc.property(fc.constantFrom(ROOT, "/elsewhere"), fc.constantFrom(DIGEST, "0".repeat(64)), (root, digest) => {
      expect(admitsTestRun(ENGINE_POLICY, engineRun(root, digest))).toBe(root === ROOT && digest === DIGEST);
    }));
    expect(admitsTestRun(ENGINE_POLICY, agentRun)).toBe(false);
  });
});

describe("loom#323: an attesting attempt's runs count only over its attempt baseline (ADR-0127)", () => {
  const SHA_ORIGINAL = { kind: "sha256", digest: "1".repeat(64) } as const;
  const BASELINE = [{ artifact: IMPL, snapshot: SHA_ORIGINAL }, { artifact: TEST_A, snapshot: { kind: "sha256", digest: "2".repeat(64) } as const }];
  const ATTESTING = { implementation_attestation: true as const, attempt_artifact_baseline: BASELINE };
  const POLICY = testEvidencePolicyOf(POPULATED.value, ROOT, ATTESTING);
  /** The receipt `helper run-tests` prints over the scope as it stood around the runner. */
  const runOver = (impl: { kind: "missing" } | typeof SHA_ORIGINAL, exit: number, red: boolean): Evidence => {
    const scope = parseRunScope({ kind: "steady", artifacts: [{ artifact: IMPL, snapshot: impl }, BASELINE[1]] });
    const stdout = `${formatEngineTestRunReceipt(receipt({ exit, report: report([red ? failing(TEST_A) : passing(TEST_A)]), scope }))}\n`;
    const [run] = engineRuns(mint(RUN_TESTS, stdout));
    if (run === undefined) throw new Error("the receipt must mint an engine run");
    return run;
  };

  it("refuses the red run over a deleted scope file and admits the green run over the restored bytes", () => {
    // The exact sequence: copy the implementation away, delete it, run-tests (red),
    // restore it cmp-identical, run-tests again (green). No FileWrite is minted:
    // the moves were Bash with no write target the recorder sees.
    const red = runOver({ kind: "missing" }, 1, true);
    const green = runOver(SHA_ORIGINAL, 0, false);
    if (red.kind !== "TestRun" || green.kind !== "TestRun") throw new Error("expected TestRuns");
    expect(admitsTestRun(POLICY, red)).toBe(false);
    expect(admitsTestRun(POLICY, green)).toBe(true);
    expect(resolveTestEvidence([red, green], POLICY, "", false).result).toEqual({ verdict: "trusted-pass" });
    expect(resolveTestEvidence([green, red], POLICY, "", false).result).toEqual({ verdict: "trusted-pass" });
  });

  it("refuses a run whose scope moved while the runner ran, and a run whose receipt carried no scope", () => {
    const moved = engineRuns(mint(RUN_TESTS, `${formatEngineTestRunReceipt(receipt({ exit: 0, report: report([passing(TEST_A)]), scope: parseRunScope({ kind: "moved", artifacts: [IMPL], held: [] }) }))}\n`))[0];
    if (moved?.kind !== "TestRun" || moved.origin.kind !== "engine-run") throw new Error("expected an engine-run TestRun");
    expect(admitsTestRun(POLICY, moved)).toBe(false);
    const unscoped = { ...moved, origin: { ...moved.origin, scope: unobserved("a schema 2 receipt carries no run scope") } };
    expect(admitsTestRun(POLICY, unscoped)).toBe(false);
  });

  it("leaves an implementing attempt's runs admitted whatever their scope: only its red is bound", () => {
    const implementing = testEvidencePolicyOf(POPULATED.value, ROOT, { attempt_artifact_baseline: BASELINE });
    const red = runOver({ kind: "missing" }, 1, true);
    if (red.kind !== "TestRun") throw new Error("expected a TestRun");
    expect(admitsTestRun(implementing, red)).toBe(true);
  });

  it("binds nothing under a graph that never adopted engine-run evidence", () => {
    expect(testEvidencePolicyOf(undefined, ROOT, ATTESTING)).toEqual(AGENT_COMMAND_EVIDENCE);
  });
});

describe("the I6 red is bound to the code before the Task's implementation (ADR-0127)", () => {
  const CLASSIFIED = classifiedFiles([TEST_A, IMPL]);
  const ORIGINAL = { kind: "sha256", digest: "1".repeat(64) } as const;
  const IMPLEMENTED = { kind: "sha256", digest: "3".repeat(64) } as const;
  const POLICY = testEvidencePolicyOf(POPULATED.value, ROOT, { attempt_artifact_baseline: [{ artifact: IMPL, snapshot: ORIGINAL }] });
  const runOver = (scope: RunScope, exit: number, red: boolean): Evidence => {
    const [minted] = engineRuns(mint(RUN_TESTS, `${formatEngineTestRunReceipt(receipt({ exit, report: report([red ? failing(TEST_A) : passing(TEST_A)]), scope }))}\n`));
    if (minted === undefined) throw new Error("expected an engine run");
    return minted;
  };
  type ImplBytes = { kind: "missing" } | { kind: "sha256"; digest: string };
  const implScope = (impl: ImplBytes): RunScope => parseRunScope({ kind: "steady", artifacts: [{ artifact: IMPL, snapshot: impl }] });
  const run = (impl: ImplBytes, exit: number, red: boolean): Evidence => runOver(implScope(impl), exit, red);
  /** A red whose bytes were not observed: it shows no pre-implementation bytes and witnesses no write. */
  const unboundRed = (): Evidence => runOver(unobserved("the attempt scope could not be captured: EACCES"), 1, true);
  const write: Evidence = { kind: "FileWrite", path: IMPL, via: "tool" };

  it("shows red-then-green when the red ran over the implementation as the attempt began", () => {
    expect(judgeRedThenGreen([run(ORIGINAL, 1, true), write, run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, false, POLICY))
      .toMatchObject({ kind: "shown" });
  });

  it("reads a red that ran with the implementation moved away as a red after the first implementation write: the move is a write (ADR-0154)", () => {
    const epoch = [run({ kind: "missing" }, 1, true), write, run(IMPLEMENTED, 0, false)];
    expect(judgeRedThenGreen(epoch, CLASSIFIED, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "red-after-first-implementation-write" } });
    expect(readRedThenGreen(epoch, CLASSIFIED, ROOT, POLICY)).toEqual({
      progress: { kind: "order-broken", implementationWrite: IMPL, laterRed: { index: 0, command: RUN_TESTS } },
      holdsUntrustedRun: false,
    });
  });

  it("refuses a red whose bytes were not observed: the red is missing, on untrusted runs", () => {
    expect(judgeRedThenGreen([unboundRed(), write, run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: true } });
  });

  it("loom#397: an admitted run with no per-file report still witnesses the write, and counts as an untrusted run", () => {
    const reportless: Evidence = {
      kind: "TestRun",
      origin: { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: DIGEST, scope: implScope(IMPLEMENTED) },
      command: RUN_TESTS,
      exit: 0,
      report: null,
    };
    expect(readRedThenGreen([run(ORIGINAL, 1, true), reportless, run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, POLICY)).toEqual({
      progress: { kind: "shown", red: at(0), implementationWrite: IMPL, green: at(2) },
      holdsUntrustedRun: true,
    });
  });

  it("loom#397: a red over the proof baseline the I6 retry restores witnesses no write; the scripted implementation after it does", () => {
    const FIRST = { kind: "sha256", digest: "5".repeat(64) } as const;
    const retry = testEvidencePolicyOf(POPULATED.value, ROOT, {
      attempt_artifact_baseline: [{ artifact: IMPL, snapshot: ORIGINAL }],
      artifact_baseline: [{ artifact: IMPL, snapshot: FIRST }],
    });
    expect(readRedThenGreen([run(FIRST, 1, true), run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, retry)).toEqual({
      progress: { kind: "shown", red: at(0), implementationWrite: IMPL, green: at(1) },
      holdsUntrustedRun: false,
    });
  });

  it("loom#397: shows red-then-green when the implementation was written outside Edit/Write and the next engine run observed it", () => {
    expect(judgeRedThenGreen([run(ORIGINAL, 1, true), run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, false, POLICY)).toEqual({
      kind: "shown",
      red: { index: 0, command: RUN_TESTS },
      implementationWrite: IMPL,
      green: { index: 1, command: RUN_TESTS },
    });
  });

  // The byte binding is the qualifying red's alone: a red after the first
  // implementation write is never that red, so it is not bound, and the
  // order fault it shows keeps its own gap (code-reviewer-1).
  const testWrite: Evidence = { kind: "FileWrite", path: TEST_A, via: "tool" };
  const at = (index: number) => ({ index, command: RUN_TESTS });

  it("reads write test, write implementation, failing run as a red after the first implementation write", () => {
    const epoch = [testWrite, write, run(IMPLEMENTED, 1, true)];
    expect(judgeRedThenGreen(epoch, CLASSIFIED, ROOT, false, POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "red-after-first-implementation-write" } });
    expect(readRedThenGreen(epoch, CLASSIFIED, ROOT, POLICY)).toEqual({
      progress: { kind: "order-broken", implementationWrite: IMPL, laterRed: at(2) },
      holdsUntrustedRun: false,
    });
  });

  it("reads an unbound red before the write and a red after it as the red after the write, still marking the untrusted run", () => {
    expect(readRedThenGreen([unboundRed(), write, run(IMPLEMENTED, 1, true)], CLASSIFIED, ROOT, POLICY)).toEqual({
      progress: { kind: "order-broken", implementationWrite: IMPL, laterRed: at(2) },
      holdsUntrustedRun: true,
    });
  });

  it("selects the first bound red before the write, past an unbound one", () => {
    expect(readRedThenGreen([unboundRed(), run(ORIGINAL, 1, true), write, run(IMPLEMENTED, 0, false)], CLASSIFIED, ROOT, POLICY))
      .toEqual({
        progress: { kind: "shown", red: at(1), implementationWrite: IMPL, green: at(3) },
        holdsUntrustedRun: true,
      });
  });

  it("owes a red while only an unbound one ran, and holds a bound one open before any write", () => {
    expect(readRedThenGreen([unboundRed()], CLASSIFIED, ROOT, POLICY))
      .toEqual({ progress: { kind: "red-owed" }, holdsUntrustedRun: true });
    expect(readRedThenGreen([run(ORIGINAL, 1, true)], CLASSIFIED, ROOT, POLICY))
      .toEqual({ progress: { kind: "implementation-open", red: at(0), green: null }, holdsUntrustedRun: false });
  });
});

describe("the I6 judge and the test verdict under an engine-run graph", () => {
  const CLASSIFIED = classifiedFiles([TEST_A, IMPL]);
  const run = (origin: Extract<Evidence, { kind: "TestRun" }>["origin"], exit: number, red: boolean): Evidence =>
    ({ kind: "TestRun", origin, command: "run", exit, report: report([red ? failing(TEST_A) : passing(TEST_A)]) });
  const ENGINE = engineRunOrigin(ROOT, DIGEST, [IMPL]);
  const AGENT = AGENT_COMMAND_ORIGIN;
  const epoch = (origin: typeof ENGINE | typeof AGENT): readonly Evidence[] => [
    run(origin, 1, true),
    { kind: "FileWrite", path: IMPL, via: "tool" },
    run(origin, 0, false),
  ];

  it("shows red-then-green from engine runs", () => {
    expect(judgeRedThenGreen(epoch(ENGINE), CLASSIFIED, ROOT, false, ENGINE_POLICY)).toMatchObject({ kind: "shown" });
  });

  it("counts an agent's own runs as untrusted, never as the red", () => {
    expect(judgeRedThenGreen(epoch(AGENT), CLASSIFIED, ROOT, false, ENGINE_POLICY))
      .toEqual({ kind: "unproven", gap: { kind: "red-missing", untrustedOnly: true } });
    expect(judgeRedThenGreen(epoch(AGENT), CLASSIFIED, ROOT, false, AGENT_COMMAND_EVIDENCE)).toMatchObject({ kind: "shown" });
  });

  it("the test verdict admits only engine runs, and names why an agent's pass is not one", () => {
    expect(resolveTestEvidence([run(ENGINE, 0, false)], ENGINE_POLICY, "", false).result).toEqual({ verdict: "trusted-pass" });
    const agent = resolveTestEvidence([run(AGENT, 0, false)], ENGINE_POLICY, "", false);
    expect(agent.result).toMatchObject({ verdict: "untrusted" });
    expect(agent.result.verdict === "untrusted" ? agent.result.label : "").toContain("not admitted");
  });

  it("an agent's later exit-0 run does not make an engine run's trusted failure stale", () => {
    expect(resolveTestEvidence([run(ENGINE, 1, true), run(AGENT, 0, false)], ENGINE_POLICY, "", false).result)
      .toEqual({ verdict: "trusted-fail" });
  });
});

describe("the ledger's TestRun origin, read back (loom#198)", () => {
  const line = (event: Record<string, unknown>): string =>
    JSON.stringify({ epoch: "agent-1:code-implementer-agent", event: { kind: "TestRun", command: "run", exit: 1, report: null, ...event } });
  const originOf = (event: Record<string, unknown>) => {
    const parsed = parseEvidenceLine(line(event));
    if (!parsed.ok || parsed.value.event.kind !== "TestRun") throw new Error("expected a TestRun line");
    return parsed.value.event.origin;
  };
  const BINDING = { repositoryRoot: ROOT, manifestDigest: DIGEST };

  it("round-trips an engine-run origin", () => {
    expect(originOf({ origin: engineRunOriginWire(ROOT, DIGEST) })).toEqual(engineRunOrigin(ROOT, DIGEST));
  });

  it("reads a line without an origin as an agent command, as every line before engine runs", () => {
    expect(originOf({})).toEqual(AGENT_COMMAND_ORIGIN);
  });

  it.each([
    ["an extra key", { kind: "engine-run", ...BINDING, extra: 1 }],
    ["a relative root", { kind: "engine-run", repositoryRoot: "repo", manifestDigest: DIGEST }],
    ["a digest that is no sha256", { kind: "engine-run", repositoryRoot: ROOT, manifestDigest: "abc" }],
    ["a missing digest", { kind: "engine-run", repositoryRoot: ROOT }],
    ["another kind", { kind: "other", ...BINDING }],
    ["an array", [BINDING]],
  ])("fails closed to an agent command on %s", (_label, origin) => {
    expect(originOf({ origin })).toEqual(AGENT_COMMAND_ORIGIN);
  });

  describe("baseline comparisons on a ledger line (ADR-0118)", () => {
    const late = parseTestcaseIdentity("window late");
    const compared = {
      file: TEST_A,
      baselineRevision: "7".repeat(40),
      baseline: { kind: "observed", testcases: [] },
      current: { kind: "observed", testcases: [{ identity: late, outcome: "passed" }] },
    };
    const ENGINE_RUN = { kind: "engine-run", ...BINDING };
    const read = (origin: unknown, testcases: unknown) => {
      const parsed = parseEvidenceLine(line({ origin, testcases }));
      if (!parsed.ok || parsed.value.event.kind !== "TestRun") throw new Error("expected a TestRun line");
      return parsed.value.event;
    };

    it("re-mints the comparisons an engine run recorded, and records none where the line carries none", () => {
      expect(read(ENGINE_RUN, { kind: "compared", comparisons: [compared] }).testcases).toEqual({ kind: "compared", comparisons: [compared] });
      expect(read(ENGINE_RUN, undefined)).not.toHaveProperty("testcases");
    });

    it.each<[string, unknown, unknown]>([
      ["a malformed comparison", ENGINE_RUN, { kind: "compared", comparisons: [{ ...compared, credited: 1 }] }],
      ["an empty list, which no run records", ENGINE_RUN, { kind: "compared", comparisons: [] }],
      ["an extra key", ENGINE_RUN, { kind: "compared", comparisons: [compared], extra: 1 }],
      ["a bare list", ENGINE_RUN, [compared]],
      ["a truncated field", ENGINE_RUN, null],
      ["any field on an agent's own command, whose receipt cannot carry one", undefined, { kind: "compared", comparisons: [compared] }],
    ])("reads %s back as unreadable, never as absent: damaged evidence stays distinct from none", (_label, origin, testcases) => {
      expect(read(origin, testcases).testcases).toEqual({ kind: "unreadable" });
    });
  });

  it("keeps a runner-crash report only on the engine run that minted it", () => {
    const crash = readEngineRunReport([TEST_A], 1, NOTHING_LEFT).summary;
    const read = (origin: unknown) => {
      const parsed = parseEvidenceLine(line({ origin, report: crash }));
      return parsed.ok && parsed.value.event.kind === "TestRun" ? parsed.value.event.report : "unparsed";
    };
    expect(read({ kind: "engine-run", ...BINDING })).toMatchObject({ source: "runner-crash" });
    expect(read(undefined)).toBeNull();
  });
});

describe("the receipt refuses a runner-crash report on a clean exit", () => {
  it("is refused whole", () => {
    const crash = readEngineRunReport([TEST_A], 1, NOTHING_LEFT).summary;
    expect(parseEngineTestRunReceipt(formatEngineTestRunReceipt(receipt({ exit: 0, report: crash }))).ok).toBe(false);
    expect(parseEngineTestRunReceipt(formatEngineTestRunReceipt(receipt({ exit: 2, report: crash }))).ok).toBe(true);
  });
});

describe("mutationRunFiles: what one mutation run hands the runner", () => {
  it("is the mutated file, then the Task's tests without it", () => {
    expect(mutationRunFiles("src/a.ts", ["src/a.test.ts", "src/b.test.ts"])).toEqual(["src/a.ts", "src/a.test.ts", "src/b.test.ts"]);
    expect(mutationRunFiles("src/a.ts", [])).toEqual(["src/a.ts"]);
    expect(mutationRunFiles("src/a.test.ts", ["src/a.test.ts"])).toEqual(["src/a.test.ts"]);
  });
});

describe("testEvidenceModeNotice: population says which mode it froze", () => {
  it("names engine runs, or why an agent's own commands are admitted", () => {
    expect(testEvidenceModeNotice(POPULATED.value, MANIFEST)).toContain("only engine runs");
    expect(testEvidenceModeNotice(undefined, mutationManifest({ affectedRunner: undefined }))).toContain("declares no affectedRunner");
    expect(testEvidenceModeNotice(undefined, MANIFEST)).toContain("has not adopted engine-run evidence");
  });
});
