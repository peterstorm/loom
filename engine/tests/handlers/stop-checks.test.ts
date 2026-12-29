/**
 * `runStopChecks`, the one stop shell for both stop checks (AD-10), driven
 * with in-memory ports: a runner that answers per check (told apart by report
 * path), an advanceable clock, a recording lock and one counter per check.
 *
 * Every decision the shell acts on is pure and pinned elsewhere (the planner,
 * `stopCheckBlockDecision`, the judges); these tests pin the shell's own
 * work: the sequence, the one lock, the budget, the counters it reads and
 * writes, and that every infrastructure fault fails open with a named note.
 */

import { binding } from "../fixtures/skeleton-builders";
import { attemptDigest, attemptRootAt } from "../fixtures/attempt-code-root";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCEPTANCE_BLOCK_HEADING,
  AFFECTED_BLOCK_HEADING,
  AFFECTED_EXCUSED_HEADING,
  AFFECTED_NOTE_TEXT,
  AFFECTED_OFF_REASON_TEXT,
  AFFECTED_OTHER_TOOLCHAIN_PREFIX,
  AFFECTED_STOP_CHECK_OFF,
  AFFECTED_STOP_CHECK_MAX_BLOCKS,
  LINT_BLOCK_HEADING,
  LINT_STOP_CHECK_MAX_BLOCKS,
  MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  SETTLEMENT_RESERVE_MS,
  STOP_HOOK_BUDGET_MS,
  type ChangedFiles,
  type StopCheckBlockCount,
  type StopCheckCommand,
  type StopCheckName,
  type StopChecksOutcome,
} from "../../src/core/affected-stop-check-types";
import { changedFileLintOf, lintFindingOf } from "../../src/core/changed-file-lint";
import { changedFilesAtStop, NO_CHANGED_FILES } from "../../src/core/changed-files";
import { freezeVerificationManifest, type FrozenVerificationManifest } from "../../src/core/verification-manifest";
import {
  ACCEPTANCE_STOP_CHECK_MAX_BLOCKS,
  PRODUCTION_STOP_CHECK_PORTS,
  REPORT_ONLY_STOP_CHECK_PORTS,
  type StopCheckShellPorts,
} from "../../src/handlers/subagent-stop/acceptance-stop-check";
import {
  epochChangedFiles,
  runStopChecks,
  reportOnlyBlockNote,
  stopChecksReportLine,
  type ChangedFilesObservation,
  type StopChecksInput,
} from "../../src/handlers/subagent-stop/stop-checks";
import { createStopCheckPlanHandler, type LiveAttemptEvidenceFn } from "../../src/handlers/helpers/stop-check-plan";
import { UNKNOWN_TASK_PREFIX } from "../../src/core/stop-check-plan-types";
import type { Evidence } from "../../src/machine";
import type { TaskGraph } from "../../src/types";
import { failure, success } from "../../src/core/orchestration-contract/identity";
import { parseCanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { canonicalTempDir } from "../fixtures/canonical-temp-dir";
import { contract, frozenPaths, gitProject, surface, task, writeStateFile } from "../fixtures/contract-status-fixtures";
import { stopCheckGraph } from "../fixtures/stop-check-plan-fixtures";
import { inMemoryBlockCounters } from "../fixtures/stop-check-block-counters";
import { mochaXunit } from "../fixtures/mocha-report";
import { mixedManifest } from "../fixtures/second-toolchain";
import {
  ACCEPTANCE_REPORT,
  ACCEPTANCE_RUNNER,
  AFFECTED_REPORT,
  AFFECTED_RUNNER,
  affectedArgv,
  argvOf,
  checkNameOf,
  CLEAN_EXIT,
  endingFor,
  HOLDS_THE_AGENT,
  KEEPS_OPEN_NOWHERE,
  observedRun,
  parsedRun,
  SPELL_WRITES_AS_GIVEN,
} from "../fixtures/stop-check-runners";
import { describeMissingReport } from "../../src/core/missing-report";
import { TASK_RECORD_CHECK_OFF } from "../../src/core/task-record";
import { STILL_FAILED, undecided, type OpenStopCheck } from "../../src/core/open-stop-checks";
import { heldReservation, holding } from "../fixtures/graph-agents";

const SURFACE = surface("payload");
const OWED = "AS-001: one valid call wins";
const LEDGER_TEST = "ledger > balances after a debit";

function manifest(runners: Readonly<{ acceptance?: boolean; affected?: Readonly<Record<string, unknown>> | boolean }>): FrozenVerificationManifest {
  const affected = runners.affected === true ? AFFECTED_RUNNER : runners.affected || undefined;
  const frozen = freezeVerificationManifest(new TextEncoder().encode(JSON.stringify({
    schemaVersion: 2,
    kind: "loom-verification-manifest",
    checks: [],
    ...(runners.acceptance === true ? { acceptanceRunner: ACCEPTANCE_RUNNER } : {}),
    ...(affected === undefined ? {} : { affectedRunner: affected }),
  })));
  if (!frozen.ok) throw new Error(frozen.error.errors.join("; "));
  return frozen.value;
}

/** T1 is CT-1's contract Task, T2 a claimant owing `OWED`, T3 a Task that claims nothing. */
function graph(frozen: FrozenVerificationManifest): TaskGraph {
  return {
    current_phase: "execute", phase_artifacts: {}, skipped_phases: [], spec_file: null, plan_file: "plan.md", wave_gates: {},
    tasks: [
      task("T1", 1, [SURFACE.types, SURFACE.acceptance]),
      task("T2", 2, ["src/payload.ts", "src/payload.test.ts"], ["AS-001"]),
      task("T3", 2, ["src/ledger.ts", "src/ledger.test.ts"]),
    ],
    acceptance_contracts: [contract({
      id: "CT-1", surface: SURFACE, anchors: ["AS-001"],
      freeze: { state: "frozen", wave: 1, paths: frozenPaths(SURFACE, "a"), roster: [{ file: SURFACE.acceptance, name: OWED, anchors: ["AS-001"] }] as never },
    })],
    verification_manifest: frozen,
  };
}

/** Wave 1 in progress: CT-1's contract Task T1 and its sibling T4, which claims
 *  nothing, both run while CT-1's acceptance testcases are meant to fail. */
function wave1Graph(frozen: FrozenVerificationManifest): TaskGraph {
  const built = graph(frozen);
  return {
    ...built,
    tasks: [...built.tasks, task("T4", 1, ["src/ledger.ts", "src/ledger.test.ts"])],
    acceptance_contracts: [contract({ id: "CT-1", surface: SURFACE, anchors: ["AS-001"], freeze: { state: "awaiting-red" } })],
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repositoryRoot() {
  const dir = canonicalTempDir("loom-stop-checks-");
  roots.push(dir);
  const parsed = parseCanonicalRepositoryRoot(dir);
  if (!parsed.ok) throw new Error("root fixture");
  return attemptRootAt(parsed.value);
}

// --- Fake runner, clock, lock and counters ---

type Testcase = Readonly<{ file: string; name: string; outcome: "passed" | "failed"; thrown?: string }>;
const failing = (file: string, name: string): Testcase => ({ file, name, outcome: "failed" });
const passing = (file: string, name: string): Testcase => ({ file, name, outcome: "passed" });

const junit = (cases: readonly Testcase[]): Uint8Array => new TextEncoder().encode(
  `<?xml version="1.0"?><testsuites><testsuite name="suite" tests="${cases.length}">` +
  cases.map(({ file, name, outcome, thrown }) => `<testcase classname="${file}" name="${name}">${
    outcome === "passed" ? "" : thrown === undefined ? "<failure/>" : `<failure type="${thrown}"/>`}</testcase>`).join("") +
  "</testsuite></testsuites>");

/** Mocha's xunit shape: each testcase's `file` absolute beneath the root the runner ran in. */
const mochaJunit = (root: string, cases: readonly Testcase[]): Uint8Array =>
  mochaXunit(cases.map(({ file, name, outcome }) => ({ file: `${root}/${file}`, name, ...(outcome === "failed" ? { failure: "AssertionError" } : {}) })));

type Run =
  /** `exitCode` is the one the report explains by default. */
  | Readonly<{ kind: "report"; cases: readonly Testcase[]; tookMs?: number; exitCode?: number }>
  | Readonly<{ kind: "mocha-report"; cases: readonly Testcase[] }>
  | Readonly<{ kind: "timed-out" }>
  | Readonly<{ kind: "killed" }>
  /** Exits 1 by default. */
  | Readonly<{ kind: "no-report"; exitCode?: number }>
  | Readonly<{ kind: "unreadable-report"; message: string }>
  | Readonly<{ kind: "start-failed" }>
  | Readonly<{ kind: "did-not-complete" }>
  | Readonly<{ kind: "report-rewritten" }>
  | Readonly<{ kind: "not-junit" }>
  | Readonly<{ kind: "throws" }>;

/** How far one fake run advances the clock: a report its own `tookMs`, a timeout the whole timeout, anything else one second. */
function elapsedMs(run: Run, timeoutMs: number): number {
  switch (run.kind) {
    case "report": return run.tookMs ?? 1_000;
    case "timed-out": return timeoutMs;
    default: return 1_000;
  }
}

type Launch = Readonly<{ check: StopCheckName; argv: readonly string[]; lockHeld: boolean; atMs: number }>;

type FakeOptions = Readonly<{
  acceptance?: Run;
  affected?: Run;
  blocks?: Readonly<{ acceptance?: StopCheckBlockCount; affected?: StopCheckBlockCount }>;
  lock?: "free" | "held" | "release-fails";
  root?: "ok" | "unavailable";
  clearFails?: boolean;
  keepOpen?: StopCheckShellPorts["keepOpen"];
}>;

function fakePorts(root: ReturnType<typeof repositoryRoot>, options: FakeOptions = {}) {
  const clock = { ms: 1_000_000 };
  const launches: Launch[] = [];
  const reports = new Map<string, Uint8Array>();
  const locks = { acquired: 0, released: 0, held: 0 };
  const { counters: blocks, counts: counters } = inMemoryBlockCounters({
    ...(options.blocks === undefined ? {} : { presets: options.blocks }),
    clearFails: options.clearFails === true ? ["acceptance"] : [],
  });
  type Ended = Readonly<{ timedOut?: boolean; signal?: string; digestOf?: Uint8Array; exitCode?: number }>;
  const runnerResult = (command: StopCheckCommand, bytes: Uint8Array | null, { timedOut, signal, digestOf, exitCode }: Ended = {}) => {
    const check = checkNameOf(command);
    const path = join(root, check === "acceptance" ? ACCEPTANCE_REPORT : AFFECTED_REPORT);
    if (bytes === null) reports.delete(path);
    else reports.set(path, bytes);
    return observedRun(command, bytes, {
      ending: exitCode === undefined ? endingFor(bytes, timedOut, signal) : { ...CLEAN_EXIT, exitCode },
      stdoutTail: `${check} runner stdout`,
      ...(digestOf === undefined ? {} : { digestOf }),
    });
  };
  const ports: StopCheckShellPorts = {
    attemptRoot: () => options.root === "unavailable" ? { ok: false, reason: "no Git repository here" } : { ok: true, root },
    acquireRunner: () => {
      if (options.lock === "held") return { kind: "held", reason: "another stop (pid 7) holds the runner lock" };
      locks.acquired++;
      locks.held++;
      return { kind: "acquired", release: () => { locks.released++; locks.held--; return options.lock === "release-fails" ? "the runner lock x.lock could not be released: EACCES" : null; } };
    },
    runCheck: async (command) => {
      const check = checkNameOf(command);
      launches.push({ check, argv: argvOf(command), lockHeld: locks.held > 0, atMs: clock.ms });
      const run = options[check] ?? { kind: "report", cases: [] };
      clock.ms += elapsedMs(run, command.timeoutMs);
      switch (run.kind) {
        case "report":
          return runnerResult(command, junit(run.cases), { exitCode: run.exitCode });
        case "mocha-report":
          return runnerResult(command, mochaJunit(root, run.cases));
        case "timed-out":
          return runnerResult(command, junit([failing("src/partial.test.ts", "partial")]), { timedOut: true, signal: "SIGKILL" });
        case "killed":
          return runnerResult(command, junit([failing("src/partial.test.ts", "partial")]), { signal: "SIGTERM" });
        case "no-report":
          return runnerResult(command, null, { exitCode: run.exitCode });
        case "unreadable-report":
          return parsedRun({ checkId: command.checkId, scope: "wave", outcome: {
            kind: "observed", ...CLEAN_EXIT, report: { kind: "unreadable", path: AFFECTED_REPORT, message: run.message },
          } });
        case "report-rewritten":
          return runnerResult(command, junit([passing("src/ledger.test.ts", LEDGER_TEST)]), { digestOf: junit([failing("src/ledger.test.ts", LEDGER_TEST)]) });
        case "not-junit":
          return runnerResult(command, new TextEncoder().encode("not xml at all"));
        case "start-failed":
          return parsedRun({ checkId: command.checkId, scope: "wave", outcome: { kind: "spawn-failed", message: `spawn ${command.executable} ENOENT` } });
        case "did-not-complete":
          return { ok: false, error: { kind: "containment-unsupported", message: "no process groups on this host" } };
        case "throws":
          throw new Error("runner port defect");
      }
    },
    readReport: (path) => {
      const bytes = reports.get(path);
      if (bytes === undefined) throw new Error(`ENOENT: ${path}`);
      return bytes;
    },
    blocks,
    pathExists: () => true,
    spellWrite: SPELL_WRITES_AS_GIVEN,
    keepOpen: options.keepOpen ?? KEEPS_OPEN_NOWHERE,
    now: () => clock.ms,
  };
  return { ports, launches, locks, counters, clock };
}

/** Changed files as the owner derives them from FileWrite facts, every file present. */
function changed(root: string, ...files: string[]): ChangedFiles {
  return changedFilesAtStop(files.map((path): Evidence => ({ kind: "FileWrite", path: join(root, path), via: "tool" })), root, () => true);
}

function input(
  frozen: FrozenVerificationManifest,
  taskId: string,
  observation: ChangedFilesObservation,
  startedAtMs = 1_000_000,
  build: (frozen: FrozenVerificationManifest) => TaskGraph = graph,
): StopChecksInput {
  return {
    loadGraph: () => build(frozen),
    stateFilePath: "/repo/.loom/active_task_graph.json",
    taskId,
    attempt: null,
    agentKey: "session.agent",
    changedFiles: () => observation,
    taskMutation: () => TASK_RECORD_CHECK_OFF,
    taskOwnerCheck: () => TASK_RECORD_CHECK_OFF,
    lint: () => ({ ok: true, value: { kind: "clean" } }),
    hookStartedAtMs: startedAtMs,
    undelivered: HOLDS_THE_AGENT,
  };
}

const observed = (files: ChangedFiles): ChangedFilesObservation => ({ kind: "observed", changed: files });
const textOf = (outcome: StopChecksOutcome): string => outcome.kind === "block" || outcome.kind === "note" ? outcome.message : "";
/** The line of a block message that names the test `name`. */
const lineOf = (outcome: StopChecksOutcome, name: string): string | undefined =>
  textOf(outcome).split("\n").find((line) => line.startsWith(`- '${name}'`));

// --- Blocking and passing ---

describe("runStopChecks: the affected check blocks on failing affected tests", () => {
  it("AS-020: a non-claimant with failing affected tests is blocked, each failing test named with its file, and its affected counter counts one block", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST), failing("src/audit.test.ts", "audit > logs"), passing("src/ledger.test.ts", "ledger > opens")] } });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).toContain(AFFECTED_BLOCK_HEADING);
    expect(textOf(outcome)).not.toContain(ACCEPTANCE_BLOCK_HEADING);
    expect(textOf(outcome)).toContain(`'${LEDGER_TEST}' (src/ledger.test.ts)`);
    expect(textOf(outcome)).toContain("'audit > logs' (src/audit.test.ts)");
    expect(textOf(outcome)).not.toContain("ledger > opens");
    expect(textOf(outcome)).toContain(`at most ${AFFECTED_STOP_CHECK_MAX_BLOCKS - 1} more time(s)`);
    // T3 also declares src/ledger.test.ts, so it runs beside the changed file (loom#435).
    expect(fake.launches.map(({ check, argv }) => [check, argv])).toEqual([["affected", affectedArgv("src/ledger.ts", "src/ledger.test.ts")]]);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
    expect(fake.counters.acceptance.has("session.agent")).toBe(false);
  });

  it("marks the failing files outside the Task's list, by who lists them, and blocks all the same (ADR-0178)", async () => {
    const root = repositoryRoot();
    const cases = [failing("src/ledger.test.ts", LEDGER_TEST), failing("src/audit.test.ts", "audit > logs"), failing("src/payload.test.ts", "payload > parses")];
    const fake = fakePorts(root, { affected: { kind: "report", cases } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(lineOf(outcome, LEDGER_TEST)).not.toContain("outside your file list");
    expect(lineOf(outcome, "audit > logs")).toContain("[outside your file list]");
    expect(lineOf(outcome, "payload > parses")).toContain("[outside your file list; unfinished T2 may change it]");
  });

  it("reads a report's names from the runner's directory: a listed file above it is the Task's own, another is shown by its repository path (ADR-0178)", async () => {
    const root = repositoryRoot();
    const present = ["src/ledger.ts", "src/ledger.test.ts", "src/cards.test.ts", "checks/audit.test.ts"];
    const cases = [
      failing("../src/ledger.test.ts", LEDGER_TEST), failing("../checks/audit.test.ts", "audit > logs"),
      failing("cards.test.ts", "cards > deal"), failing("gone.test.ts", "gone > runs"),
    ];
    const { ports } = fakePorts(root, { affected: { kind: "report", cases } });
    const fromSrc = manifest({ affected: { ...AFFECTED_RUNNER, cwd: "src" } });

    const outcome = await runStopChecks(input(fromSrc, "T3", observed(changed(root, "src/ledger.ts"))), { ...ports, pathExists: (_root, path) => present.includes(path) });

    expect(outcome.kind).toBe("block");
    expect(lineOf(outcome, LEDGER_TEST)).not.toContain("outside your file list");
    expect(lineOf(outcome, "audit > logs")).toMatch(/^- 'audit > logs' \(checks\/audit\.test\.ts\) — failed: .* \[outside your file list\]$/u);
    expect(lineOf(outcome, "cards > deal")).toMatch(/^- 'cards > deal' \(src\/cards\.test\.ts\) — failed: .* \[outside your file list\]$/u);
    expect(lineOf(outcome, "gone > runs")).toMatch(/^- 'gone > runs' \(gone\.test\.ts\) — failed: .* \[outside your file list; could not be placed in the repository\]$/u);
  });

  it("shows a name that fits a file beside the runner and one at the root as the report wrote it, even when the Task changed one of them (ADR-0178)", async () => {
    const root = repositoryRoot();
    const present = ["src/ledger.ts", "src/ledger.test.ts", "cards.test.ts", "src/cards.test.ts"];
    const { ports } = fakePorts(root, { affected: { kind: "report", cases: [failing("cards.test.ts", "cards > deal")] } });
    const fromSrc = manifest({ affected: { ...AFFECTED_RUNNER, cwd: "src" } });

    const outcome = await runStopChecks(
      input(fromSrc, "T3", observed(changed(root, "src/ledger.ts", "src/cards.test.ts"))),
      { ...ports, pathExists: (_root, path) => present.includes(path) },
    );

    expect(lineOf(outcome, "cards > deal")).toMatch(/^- 'cards > deal' \(cards\.test\.ts\) — failed: .* \[outside your file list; could not be placed in the repository\]$/u);
  });

  it("marks a failing test outside the Task's list, and not an acceptance testcase refused for its name (ADR-0178)", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing(SURFACE.acceptance, "names no anchor"), failing("src/audit.test.ts", "audit > logs")] } });

    const text = textOf(await runStopChecks(input(manifest({ affected: true }), "T4", observed(changed(root, "src/ledger.ts")), 1_000_000, wave1Graph), fake.ports));

    expect(text).toContain(`'names no anchor' (${SURFACE.acceptance}) — names none of its file's declared anchors`);
    expect(text.split("[outside your file list")).toHaveLength(2);
    expect(text).toContain("'audit > logs' (src/audit.test.ts) — failed");
  });

  it("AS-021: an affected run whose tests all pass is `passed` and clears both counters", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [passing("src/ledger.test.ts", LEDGER_TEST)] }, blocks: { affected: { kind: "count", blocks: 2 } } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome).toEqual({ kind: "passed" });
    // Only a clear drops the preset count, as removing the counter file does.
    expect(fake.ports.blocks.issued("affected", "session.agent")).toEqual({ kind: "count", blocks: 0 });
    expect(fake.counters.affected.has("session.agent")).toBe(false);
    expect(fake.counters.acceptance.has("session.agent")).toBe(false);
  });

  it("AS-023: zero affected tests pass with the zero-tests note", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [] } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "docs/ledger.md"))), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["zero-tests"]);
  });

  it("skips a Task the TaskGraph does not know, and one that changed nothing with no runner frozen, running nothing", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);
    expect(await runStopChecks(input(manifest({ affected: true }), "T9", observed(changed(root, "src/ledger.ts"))), fake.ports)).toEqual({ kind: "skip" });
    expect(await runStopChecks(input(manifest({}), "T3", observed(changed(root))), fake.ports)).toEqual({ kind: "skip" });
    expect(fake.launches).toEqual([]);
    expect(fake.locks.acquired).toBe(0);
  });
});

describe("runStopChecks: the lint arm (ADR-0164)", () => {
  const FINDING = lintFindingOf({ path: "src/ledger.ts", line: 3, rule: "no-nested-ternary", text: "a ? b : c ? d : e", fixHint: "use match" });
  const failingLint: StopChecksInput["lint"] = () => ({ ok: true, value: changedFileLintOf([FINDING], null) });
  const stopWith = (root: string, lint: StopChecksInput["lint"], ...files: string[]): StopChecksInput =>
    ({ ...input(manifest({}), "T3", observed(changed(root, ...files))), lint });

  it("holds the stop with each finding, with no runner declared, until its own cap; then names the cap", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);
    for (let blocks = 1; blocks <= LINT_STOP_CHECK_MAX_BLOCKS; blocks += 1) {
      const outcome = await runStopChecks(stopWith(root, failingLint, "src/ledger.ts"), fake.ports);
      expect(outcome.kind).toBe("block");
      expect(textOf(outcome)).toContain(LINT_BLOCK_HEADING);
      expect(textOf(outcome)).toContain(FINDING);
      expect(fake.counters.lint.get("session.agent")).toBe(blocks);
    }
    const last = await runStopChecks(stopWith(root, failingLint, "src/ledger.ts"), fake.ports);
    const capped = expect.stringContaining("the lint stop check reached its 3-block cap");
    expect(last).toEqual({ kind: "note", message: capped, unanswered: [capped] });
    expect(fake.launches).toEqual([]);
    expect(fake.locks.acquired).toBe(0);
  });

  it("lints what this attempt and the Task's earlier ones changed, each path once", async () => {
    const root = repositoryRoot();
    const asked: (readonly string[])[] = [];
    const lint: StopChecksInput["lint"] = (_root, _task, paths) => { asked.push(paths); return { ok: true, value: { kind: "clean" } }; };
    const base = stopWith(root, lint, "src/ledger.ts");
    const loadGraph = (): TaskGraph => {
      const loaded = base.loadGraph();
      return { ...loaded, tasks: loaded.tasks.map((task) => ({ ...task, files_modified: ["src/earlier.ts", "src/ledger.ts"] })) };
    };
    expect(await runStopChecks({ ...base, loadGraph }, fakePorts(root).ports)).toEqual({ kind: "passed" });
    expect(asked).toEqual([["src/ledger.ts", "src/earlier.ts"]]);
  });

  it("proceeds with a note when the lint cannot judge a file, or throws", async () => {
    const root = repositoryRoot();
    const unjudged: StopChecksInput["lint"] = () => ({ ok: false, error: "rules directory unreadable" });
    const crashing: StopChecksInput["lint"] = () => { throw new Error("rules directory unreadable"); };
    for (const lint of [unjudged, crashing]) {
      expect(await runStopChecks(stopWith(root, lint, "src/ledger.ts"), fakePorts(root).ports))
        .toEqual({
          kind: "note", message: "lint stop check for T3 did not decide (rules directory unreadable); the stop proceeds and the settlement judges",
          unanswered: ["rules directory unreadable"],
        });
    }
  });

  it("still holds the stop on a finding when a runner crashes under the lock, and names the crash", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "throws" } });
    const stop = { ...input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), lint: failingLint };
    const outcome = await runStopChecks(stop, fake.ports);
    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).toContain(FINDING);
    expect(textOf(outcome)).toContain("stop checks for T3 crashed and did not decide: runner port defect");
    expect(fake.locks).toMatchObject({ acquired: 1, released: 1, held: 0 });
  });

  it("says that it did not lint a stop whose changed files cannot be observed", async () => {
    const root = repositoryRoot();
    const never: StopChecksInput["lint"] = () => { throw new Error("must not run"); };
    expect(await runStopChecks({ ...stopWith(root, never), changedFiles: () => ({ kind: "unavailable", reason: "no ledger" }) }, fakePorts(root).ports))
      .toEqual({ kind: "note", message: "lint stop check for T3 did not decide (no ledger); the stop proceeds and the settlement judges", unanswered: ["no ledger"] });
  });
});

describe("runStopChecks: expected-RED acceptance failures do not block (the Wave Gate's rule)", () => {
  const OTHER_RED = "AS-001: a second call is refused";

  it.each([
    ["the contract Task", "T1", SURFACE.acceptance],
    ["a sibling that claims nothing", "T4", "src/ledger.ts"],
  ])("a Wave 1 stop by %s whose only failures are CT-1's acceptance testcases passes with a note naming them, and its counter never counts a block", async (_label, taskId, file) => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      affected: { kind: "report", cases: [failing(SURFACE.acceptance, OWED), failing(SURFACE.acceptance, OTHER_RED), passing("src/ledger.test.ts", LEDGER_TEST)] },
      blocks: { affected: { kind: "count", blocks: 1 } },
    });

    const outcome = await runStopChecks(input(manifest({ affected: true }), taskId, observed(changed(root, file)), undefined, wave1Graph), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(`affected stop check for ${taskId}: ${AFFECTED_NOTE_TEXT["acceptance-red-excused"]}`);
    expect(textOf(outcome)).toContain(`'${OWED}' (${SURFACE.acceptance}); '${OTHER_RED}' (${SURFACE.acceptance})`);
    expect(fake.launches.map(({ check }) => check)).toEqual(["affected"]);
    expect(fake.counters.affected.has("session.agent")).toBe(false);
  });

  it("a Wave 1 stop still blocks for a failure outside the acceptance files, listing the acceptance failures as not blocking", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing(SURFACE.acceptance, OWED), failing("src/ledger.test.ts", LEDGER_TEST)] } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T4", observed(changed(root, "src/ledger.ts")), undefined, wave1Graph), fake.ports);

    expect(outcome.kind).toBe("block");
    const message = textOf(outcome);
    expect(message).toContain(`- '${LEDGER_TEST}' (src/ledger.test.ts) — failed`);
    expect(message).toContain(`${AFFECTED_EXCUSED_HEADING}\n- '${OWED}' (${SURFACE.acceptance})`);
    expect(message).not.toContain(`- '${OWED}' (${SURFACE.acceptance}) — failed`);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
  });

  it("loom#320: the contract Task's stop blocks for acceptance testcases its Wave Gate would refuse as unanchored, naming each, its file and the file's anchors", async () => {
    const root = repositoryRoot();
    const mislabelled = ["FR-052, SC-010: one valid call wins", "FR-046: a Requirement this file does not declare"];
    const fake = fakePorts(root, {
      affected: { kind: "report", cases: [failing(SURFACE.acceptance, OWED), ...mislabelled.map((name) => failing(SURFACE.acceptance, name))] },
    });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T1", observed(changed(root, SURFACE.acceptance)), undefined, wave1Graph), fake.ports);

    expect(outcome.kind).toBe("block");
    const message = textOf(outcome);
    for (const name of mislabelled) {
      expect(message).toContain(`- '${name}' (${SURFACE.acceptance}) — names none of its file's declared anchors (AS-001): `);
    }
    expect(message).toContain("'<ANCHOR>: …' (e.g. 'AS-001: …')");
    expect(message).toContain(`${AFFECTED_EXCUSED_HEADING}\n- '${OWED}' (${SURFACE.acceptance})`);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
  });

  it("a Wave 2 claimant whose due acceptance testcase fails is still blocked", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing(SURFACE.acceptance, OWED)] } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).toContain(`- '${OWED}' (${SURFACE.acceptance}) — failed`);
    expect(textOf(outcome)).not.toContain(AFFECTED_EXCUSED_HEADING);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
  });
});

describe("runStopChecks: the changed files", () => {
  it("AS-022: no changed files skips the affected check with its note, takes no lock and runs nothing", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(NO_CHANGED_FILES)), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["no-changed-files"]);
    expect(fake.launches).toEqual([]);
    expect(fake.locks.acquired).toBe(0);
  });

  it("names each changed file outside the affected runner cwd in the no-changed-files note", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);

    const outcome = await runStopChecks(input(manifest({ affected: { ...AFFECTED_RUNNER, cwd: "engine" } }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["no-changed-files"]);
    expect(textOf(outcome)).toContain("outside the affected runner cwd: src/ledger.ts");
  });

  it("loom#322: names each changed file whose runner is another toolchain's, and runs nothing", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);

    const outcome = await runStopChecks(input(mixedManifest(), "T3", observed(changed(root, "scripts/f.ts"))), fake.ports);

    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["other-toolchain"]);
    expect(textOf(outcome)).toContain(`${AFFECTED_OTHER_TOOLCHAIN_PREFIX}: scripts/f.ts`);
    expect(fake.launches).toEqual([]);
  });

  it("AS-024: the epoch's changed files exclude a file deleted by stop time and carry a renamed file under its new path", () => {
    const root = repositoryRoot();
    const present = new Set(["src/ledger.ts", "src/new-name.ts"]);
    const events: Evidence[] = [
      { kind: "FileWrite", path: join(root, "src/old-name.ts"), via: "tool" },
      { kind: "FileWrite", path: join(root, "src/ledger.ts"), via: "tool" },
      // `mv src/old-name.ts src/new-name.ts` mints a shell FileWrite for its destination.
      { kind: "FileWrite", path: join(root, "src/new-name.ts"), via: "shell" },
    ];

    const observation = epochChangedFiles({ kind: "read", events }, {
      pathExists: (_root, path) => present.has(path),
      spellWrite: SPELL_WRITES_AS_GIVEN,
    })(root);

    expect(observation).toEqual({ kind: "observed", changed: { kind: "some", files: ["src/ledger.ts", "src/new-name.ts"] } });
  });

  // ADR-0116, "Comparing supplied paths": the Agent's tool may name the
  // repository through a symlink to it; that write is still a changed file.
  it("counts a write named through a symlink to the repository root as the file it names", () => {
    const root = repositoryRoot();
    const aliasParent = canonicalTempDir("loom-stop-checks-alias-");
    roots.push(aliasParent);
    symlinkSync(root, join(aliasParent, "repo"), "dir");
    const events: Evidence[] = [{ kind: "FileWrite", path: join(aliasParent, "repo", "src/ledger.ts"), via: "tool" }];

    const observation = epochChangedFiles({ kind: "read", events }, {
      pathExists: (_root, path) => path === "src/ledger.ts",
      spellWrite: PRODUCTION_STOP_CHECK_PORTS.spellWrite,
    })(root);

    expect(observation).toEqual({ kind: "observed", changed: { kind: "some", files: ["src/ledger.ts"] } });
  });

  // A symlink loop proves the prefix resolves nothing, so the write names no
  // repository file now: external evidence, set aside like any write outside
  // the root, while the epoch's other writes are still observed.
  it("sets aside a write whose prefix reaches nothing (a symlink loop) as external, observing the others", () => {
    const root = repositoryRoot();
    const loopParent = canonicalTempDir("loom-stop-checks-loop-");
    roots.push(loopParent);
    const loop = join(loopParent, "loop");
    symlinkSync(loop, loop);
    const events: Evidence[] = [
      { kind: "FileWrite", path: join(loop, "src/ledger.ts"), via: "tool" },
      { kind: "FileWrite", path: join(root, "src/payload.ts"), via: "tool" },
    ];

    const observation = epochChangedFiles({ kind: "read", events }, {
      pathExists: () => true,
      spellWrite: PRODUCTION_STOP_CHECK_PORTS.spellWrite,
    })(root);

    expect(observation).toEqual({ kind: "observed", changed: { kind: "some", files: ["src/payload.ts"] } });
  });

  // A prefix that could not be inspected (EACCES, EIO) may still name the
  // root, so the write could be a repository file: never silently left out.
  it("is unavailable, naming the prefix, when a write that could be inside the root cannot be spelled on it", () => {
    const root = repositoryRoot();
    const events: Evidence[] = [
      { kind: "FileWrite", path: join(root, "src/payload.ts"), via: "tool" },
      { kind: "FileWrite", path: "/sealed/inner/src/ledger.ts", via: "tool" },
    ];
    const reason = "cannot tell whether /sealed/inner names the resolved base: EACCES: permission denied";

    const observation = epochChangedFiles({ kind: "read", events }, {
      pathExists: () => true,
      spellWrite: (_root, path) => (path.startsWith("/sealed/") ? failure({ reaches: "unknown", reason }) : success(path)),
    })(root);

    expect(observation).toEqual({ kind: "unavailable", reason: `a write's path cannot be spelled on the repository root: ${reason}` });
  });

  // The epoch never resolves the root: it reaches the join already canonical.
  // A root that cannot be resolved is the stop shell's `repositoryRoot` port
  // answering no root, which the check notes as repository-unavailable.
  it("leaves an unresolvable root to the repository-root port, which answers no root for it", () => {
    const missing = join(repositoryRoot(), "removed");
    expect(parseCanonicalRepositoryRoot(missing)).toMatchObject({
      ok: false,
      error: { kind: "invalid-repository-root", message: expect.stringMatching(/cannot be resolved: ENOENT/) },
    });
    expect(PRODUCTION_STOP_CHECK_PORTS.attemptRoot(join(missing, ".claude", "state.json"), "T1")).toEqual({
      ok: false,
      reason: expect.stringMatching(/^the protected TaskGraph's repository root is unavailable: ./),
    });
  });

  it("an unreadable epoch is unavailable rather than no changed files, and the affected check notes it", async () => {
    const root = repositoryRoot();
    const observation = epochChangedFiles(
      { kind: "unreadable", reason: "ledger is corrupt" },
      { pathExists: () => true, spellWrite: SPELL_WRITES_AS_GIVEN },
    )(root);
    expect(observation).toEqual({ kind: "unavailable", reason: "the attempt's ledger epoch is unreadable: ledger is corrupt" });

    const fake = fakePorts(root);
    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observation), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT.crashed);
    expect(textOf(outcome)).toContain("ledger is corrupt");
    expect(fake.launches).toEqual([]);
  });
});

describe("runStopChecks: failing open", () => {
  it(`AS-025: blocks ${AFFECTED_STOP_CHECK_MAX_BLOCKS} times, then fails open with the cap note without launching the runner`, async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST)] } });
    const stop = () => runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    const outcomes: StopChecksOutcome[] = [];
    for (let attempt = 0; attempt <= AFFECTED_STOP_CHECK_MAX_BLOCKS; attempt++) outcomes.push(await stop());

    expect(outcomes.map(({ kind }) => kind)).toEqual([...Array(AFFECTED_STOP_CHECK_MAX_BLOCKS).fill("block"), "note"]);
    expect(textOf(outcomes.at(-1)!)).toContain(AFFECTED_NOTE_TEXT["cap-reached"]);
    expect(fake.launches).toHaveLength(AFFECTED_STOP_CHECK_MAX_BLOCKS);
    expect(fake.counters.affected.has("session.agent")).toBe(false);
  });

  it("AS-025: an unreadable affected counter fails open naming it, and the runner never launches", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      affected: { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST)] },
      blocks: { affected: { kind: "unreadable", reason: "counter.json is not JSON" } },
    });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(`${AFFECTED_NOTE_TEXT["counter-unreadable"]}: counter.json is not JSON`);
    expect(fake.launches).toEqual([]);
  });

  it.each<[string, Run, keyof typeof AFFECTED_NOTE_TEXT]>([
    ["times out", { kind: "timed-out" }, "timed-out"],
    ["is killed", { kind: "killed" }, "killed"],
    ["leaves no report", { kind: "no-report" }, "no-readable-report"],
    ["leaves a report that changed after it was produced", { kind: "report-rewritten" }, "no-readable-report"],
    ["leaves a report that is not JUnit", { kind: "not-junit" }, "no-readable-report"],
    ["cannot start", { kind: "start-failed" }, "start-failed"],
    ["does not complete", { kind: "did-not-complete" }, "did-not-complete"],
  ])("AS-026: an affected runner that %s fails open with its named note, under one lock released once", async (_label, run, kind) => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: run });
    fake.counters.affected.set("session.agent", 1);

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT[kind]);
    expect(fake.counters.affected.has("session.agent")).toBe(false);
    expect(fake.locks).toMatchObject({ acquired: 1, released: 1 });
  });

  it("names the path of a report that cannot be read, and why", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "unreadable-report", message: "EACCES" } });
    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);
    expect(textOf(outcome)).toContain(`${AFFECTED_NOTE_TEXT["no-readable-report"]} (${AFFECTED_REPORT} could not be read: EACCES)`);
  });

  it.each<[string, readonly Testcase[], number]>([
    ["every reported test passed", [passing("src/ledger.test.ts", LEDGER_TEST)], 1],
    ["it reported no test", [], 7],
  ])("loom#420: a runner that exits as failed though %s is undecided, naming the exit code and how its output ends, and never a pass", async (_label, cases, exitCode) => {
    const root = repositoryRoot();
    const kept: (readonly OpenStopCheck[])[] = [];
    const fake = fakePorts(root, { affected: { kind: "report", cases, exitCode }, keepOpen: (_attempt, open) => { kept.push(open); return null; } });
    const stop = input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts")));

    const outcome = await runStopChecks({ ...stop, attempt: attemptDigest("a") }, fake.ports);

    const reason = `${AFFECTED_NOTE_TEXT["failed-exit"]} (exit code ${exitCode}; stdout ends: affected runner stdout)`;
    expect(outcome).toEqual({ kind: "note", message: `affected stop check for T3: ${reason}; the stop proceeds`, unanswered: [reason] });
    expect(kept).toEqual([[{ check: "affected", standing: undecided(reason) }]]);
  });

  it("loom#250: a contract the engine stubbed has each RED ask why it failed; one with a file somebody else wrote does not", async () => {
    const root = repositoryRoot();
    const digest = "a".repeat(64);
    const stubbedGraph = (frozen: FrozenVerificationManifest): TaskGraph => ({
      ...wave1Graph(frozen),
      export_bindings: [binding("src/payload.ts", "CT-1", ["pay", "PayFn"])],
      skeletons: [{ path: "src/payload.ts", contract: "CT-1", language: "typescript", origin: "contract-stub", engineSha256: digest, typesSha256: digest, stale: null }],
    });
    const stopOver = (graphOf: typeof wave1Graph) => runStopChecks(
      input(manifest({ affected: true }), "T4", observed(changed(root, "src/ledger.ts")), undefined, graphOf),
      fakePorts(root, { affected: { kind: "report", cases: [{ ...failing(SURFACE.acceptance, OWED), thrown: "TypeError" }] } }).ports,
    );
    const stubbed = await stopOver(stubbedGraph);
    expect(stubbed.kind).toBe("block");
    expect(textOf(stubbed)).toContain("failed, but not by an assertion or a stub's marker: TypeError");
    expect(textOf(await stopOver((frozen) => ({ ...stubbedGraph(frozen), skeletons: [] })))).toContain(AFFECTED_NOTE_TEXT["acceptance-red-excused"]);
  });

  it("loom#420: a failed exit its report explains keeps its verdict: a failing test blocks, and an expected-RED one is excused", async () => {
    const root = repositoryRoot();
    const stopWith = (file: string, name: string) => runStopChecks(
      input(manifest({ affected: true }), "T4", observed(changed(root, "src/ledger.ts")), undefined, wave1Graph),
      fakePorts(root, { affected: { kind: "report", cases: [failing(file, name)], exitCode: 1 } }).ports,
    );
    expect((await stopWith("src/ledger.test.ts", LEDGER_TEST)).kind).toBe("block");
    expect(textOf(await stopWith(SURFACE.acceptance, OWED))).toContain(AFFECTED_NOTE_TEXT["acceptance-red-excused"]);
  });

  it("AS-026: an affected command the builder refuses fails open with the refusal, running nothing", async () => {
    const root = repositoryRoot();
    const nodeRunner = {
      executable: "node",
      args: ["--test", "--test-reporter=junit", `--test-reporter-destination=${AFFECTED_REPORT}`, "{files}"],
      cwd: ".",
      timeoutMs: MAX_AFFECTED_RUNNER_TIMEOUT_MS,
      report: { kind: "required-file", path: AFFECTED_REPORT },
    };
    const fake = fakePorts(root);

    const outcome = await runStopChecks(input(manifest({ affected: nodeRunner }), "T3", observed(changed(root, "src/ledger.test.js", "-e"))), fake.ports);

    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["command-refused"]);
    expect(textOf(outcome)).toContain("node arguments do not select an allowed project script");
    expect(fake.launches).toEqual([]);
  });

  it("an unavailable repository root fails both on-checks open, each with its own note", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { root: "unavailable" });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain("acceptance stop check for T2 did not decide (no Git repository here)");
    expect(textOf(outcome)).toContain(`${AFFECTED_NOTE_TEXT["repository-unavailable"]} (no Git repository here)`);
    expect(fake.launches).toEqual([]);
  });

  it("AS-031: a runner lock another stop holds fails both checks open with a note, running nothing", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { lock: "held" });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain("acceptance stop check for T2 did not decide (another stop (pid 7) holds the runner lock)");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["lock-held"]);
    expect(fake.launches).toEqual([]);
  });

  it("names a lock that would not release, and still blocks a failing stop", async () => {
    const root = repositoryRoot();
    const passingFake = fakePorts(root, { lock: "release-fails", affected: { kind: "report", cases: [passing("src/ledger.test.ts", LEDGER_TEST)] } });
    const passed = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), passingFake.ports);
    expect(passed).toEqual({ kind: "note", message: "stop checks for T3: the runner lock x.lock could not be released: EACCES", unanswered: [] });

    const failingFake = fakePorts(root, { lock: "release-fails", affected: { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST)] } });
    const blocked = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), failingFake.ports);
    expect(blocked.kind).toBe("block");
    expect(textOf(blocked)).toContain("could not be released: EACCES");
  });

  it("names both the crash and a lock that would not release when a runner throws under the lock", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { lock: "release-fails", affected: { kind: "throws" } });
    fake.counters.affected.set("session.agent", 1);

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome).toEqual({
      kind: "note",
      message: "stop checks for T3 crashed and did not decide: runner port defect\nstop checks for T3: the runner lock x.lock could not be released: EACCES",
      unanswered: ["the check crashed: runner port defect"],
    });
    expect(fake.locks).toMatchObject({ acquired: 1, released: 1, held: 0 });
    expect(fake.counters.affected.has("session.agent")).toBe(false);
  });

  it("turns a thrown fault, including an unloadable TaskGraph, into a crash note", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root);
    const unloadable = { ...input(manifest({ affected: true }), "T3", observed(NO_CHANGED_FILES)), loadGraph: () => { throw new Error("state file is corrupt"); } };

    expect(await runStopChecks(unloadable, fake.ports)).toEqual({
      kind: "note", message: "stop checks for T3 crashed and did not decide: state file is corrupt", unanswered: ["the checks crashed: state file is corrupt"],
    });
  });

  it("notes a counter that could not be cleared when the stop proceeds", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { clearFails: true, affected: { kind: "report", cases: [passing("src/ledger.test.ts", LEDGER_TEST)] } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fake.ports);

    expect(outcome).toEqual({ kind: "note", message: "stop checks for T3: a block counter could not be cleared: EROFS: counter directory is read-only", unanswered: [] });
  });
});

describe("runStopChecks: what a stop leaves open (ADR-0171)", () => {
  const ATTEMPT = attemptDigest("a");
  /** What one stop of T2 by `ATTEMPT` keeps, over both runners, with `overrides` on its input and `portsOf` on its ports. */
  async function kept(options: FakeOptions, overrides: Partial<StopChecksInput> = {}, portsOf = (ports: StopCheckShellPorts) => ports) {
    const root = repositoryRoot();
    const calls: (readonly OpenStopCheck[])[] = [];
    const fake = fakePorts(root, {
      ...options,
      keepOpen: (attempt, open) => {
        expect(attempt).toBe(ATTEMPT);
        calls.push(open);
        return null;
      },
    });
    const stop = input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts")), fake.clock.ms);
    const outcome = await runStopChecks({ ...stop, attempt: ATTEMPT, ...overrides }, portsOf(fake.ports));
    return { outcome, calls };
  }
  const PASSES: FakeOptions = {
    acceptance: { kind: "report", cases: [passing(SURFACE.acceptance, OWED)] },
    affected: { kind: "report", cases: [passing("src/payload.test.ts", "payload > parses")] },
  };

  it("keeps an empty set when every check passed, so an earlier stop's is replaced", async () => {
    expect(await kept(PASSES)).toEqual({ outcome: { kind: "passed" }, calls: [[]] });
  });

  const FAILING: FakeOptions = { ...PASSES, affected: { kind: "report", cases: [failing("src/payload.test.ts", "payload > parses")] } };

  it("keeps a failing check as failed, whether its block holds the agent or cannot reach it", async () => {
    for (const [undelivered, kind] of [[HOLDS_THE_AGENT, "block"], [async () => "it handed back", "note"]] as const) {
      const { outcome, calls } = await kept(FAILING, { undelivered });
      expect(outcome.kind).toBe(kind);
      expect(calls).toEqual([[{ check: "affected", standing: STILL_FAILED }]]);
    }
  });

  it("counts a stop as held only once its block reaches the agent: one that does not is the harness's note, and its counters are cleared (ADR-0216)", async () => {
    const ends: string[] = [];
    const asked: string[] = [];
    let blocks: StopCheckShellPorts["blocks"] | null = null;
    const watched = (ports: StopCheckShellPorts): StopCheckShellPorts => {
      blocks = ports.blocks;
      return { ...ports, keepOpen: (_attempt, _open, end) => { ends.push(end); return null; } };
    };
    const issued = () => blocks?.issued("affected", "session.agent");
    // Asked before this stop is kept: only the one before it is there.
    const undelivered = async (message: string) => { asked.push(message); expect(ends).toEqual(["held"]); return "it handed back"; };

    await kept(FAILING, {}, watched);
    expect(issued()).toEqual({ kind: "count", blocks: 1 });
    expect((await kept(FAILING, { undelivered }, watched)).outcome)
      .toEqual({ kind: "note", message: "it handed back", unanswered: ["a check failed, and the agent could not be held"] });
    expect(asked).toEqual([expect.stringContaining("payload > parses")]);
    expect(issued()).toEqual({ kind: "count", blocks: 0 });
    // Nothing to deliver: the harness is not asked.
    await kept({ ...PASSES, affected: { kind: "killed" } }, { undelivered }, watched);
    expect(asked).toHaveLength(1);
    expect(ends).toEqual(["held", "went-ahead", "went-ahead"]);
  });

  it("lets the stop proceed, uncounted, when the harness cannot say whether its block arrives", async () => {
    const ends: string[] = [];
    const { outcome } = await kept(FAILING, { undelivered: async () => { throw new Error("no transcript"); } }, (ports) =>
      ({ ...ports, keepOpen: (_attempt, _open, end) => { ends.push(end); return null; } }));
    expect(outcome).toMatchObject({ kind: "note", unanswered: ["the checks crashed: no transcript"] });
    expect(ends).toEqual(["went-ahead"]);
  });

  it("keeps each check that did not decide, with its reason and none of its note's framing", async () => {
    const { calls } = await kept({ acceptance: { kind: "no-report", exitCode: 0 }, affected: { kind: "killed" } });
    const missing = describeMissingReport({ kind: "missing", path: ACCEPTANCE_REPORT }, { exitCode: 0, signal: null });
    expect(calls).toEqual([[
      { check: "acceptance", standing: undecided(`the runner produced no report (${missing})`) },
      { check: "affected", standing: undecided("the affected runner was killed (SIGTERM)") },
    ]]);
  });

  it("sends a check whose runner failed without a report to the runner's output, and shows how it ends", async () => {
    const { calls } = await kept({ acceptance: { kind: "no-report", exitCode: 2 }, affected: { kind: "no-report", exitCode: 3 } });
    const why = (path: string, exitCode: number, check: StopCheckName) =>
      `no new report is at ${path}; the command ended with exit code ${exitCode}, and its own output explains it; stdout ends: ${check} runner stdout`;
    expect(calls).toEqual([[
      { check: "acceptance", standing: undecided(`the runner produced no report (${why(ACCEPTANCE_REPORT, 2, "acceptance")})`) },
      { check: "affected", standing: undecided(`${AFFECTED_NOTE_TEXT["no-readable-report"]} (${why(AFFECTED_REPORT, 3, "affected")})`) },
    ]]);
  });

  it("gives an affected runner that exits 0 without a report the path it must write, and no output", async () => {
    const { calls } = await kept({ ...PASSES, affected: { kind: "no-report", exitCode: 0 } });
    const missing = describeMissingReport({ kind: "missing", path: AFFECTED_REPORT }, { exitCode: 0, signal: null });
    expect(calls).toEqual([[{ check: "affected", standing: undecided(`${AFFECTED_NOTE_TEXT["no-readable-report"]} (${missing})`) }]]);
  });

  it("keeps nothing for a check that had nothing to answer, though the stop notes it", async () => {
    const { outcome, calls } = await kept({ ...PASSES, affected: { kind: "report", cases: [] } });
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["zero-tests"]);
    const unchanged = await kept(PASSES, { changedFiles: () => observed(NO_CHANGED_FILES) });
    expect(textOf(unchanged.outcome)).toContain(AFFECTED_NOTE_TEXT["no-changed-files"]);
    expect([calls, unchanged.calls]).toEqual([[[]], [[]]]);
  });

  it("loom#322: keeps a passing run open over files another toolchain owns, naming them, and a failing one failed", async () => {
    const over = (...files: readonly string[]): Partial<StopChecksInput> => {
      const graphed = { ...graph(mixedManifest({ affectedRunner: AFFECTED_RUNNER, taskMutationCheck: "off" })), acceptance_contracts: [] };
      return { loadGraph: () => graphed, changedFiles: () => observed(changed("/work/repo", ...files)) };
    };
    const JAVA = "src/main/java/a/A.java";
    const green: FakeOptions = { affected: { kind: "report", cases: [passing("src/test/java/a/ATest.java", "works")] } };
    const reason = `${AFFECTED_NOTE_TEXT["other-toolchain"]} (${AFFECTED_OTHER_TOOLCHAIN_PREFIX}: scripts/f.ts)`;
    const mixed = await kept(green, over(JAVA, "scripts/f.ts"));
    expect(mixed.calls).toEqual([[{ check: "affected", standing: undecided(reason) }]]);
    expect(mixed.outcome).toEqual({ kind: "note", message: `affected stop check for T2: ${reason}; the stop proceeds`, unanswered: [reason] });
    const empty = await kept({ affected: { kind: "report", cases: [] } }, over(JAVA, "scripts/f.ts"));
    expect(empty.calls).toEqual(mixed.calls);
    expect(textOf(empty.outcome)).toContain(AFFECTED_NOTE_TEXT["zero-tests"]);
    expect((await kept(green, over("scripts/f.ts"))).calls).toEqual(mixed.calls);
    expect((await kept(green, over(JAVA))).calls).toEqual([[]]);
    const red = await kept({ affected: { kind: "report", cases: [failing("src/test/java/a/ATest.java", "works")] } }, over(JAVA, "scripts/f.ts"));
    expect(red.calls).toEqual([[{ check: "affected", standing: STILL_FAILED }]]);
  });

  it("keeps a check past its cap as undecided, naming the cap", async () => {
    const { calls } = await kept({ ...PASSES, blocks: { acceptance: { kind: "count", blocks: ACCEPTANCE_STOP_CHECK_MAX_BLOCKS } } });
    expect(calls).toEqual([[{ check: "acceptance", standing: undecided(`the acceptance stop check reached its ${ACCEPTANCE_STOP_CHECK_MAX_BLOCKS}-block cap`) }]]);
  });

  it("keeps a record check by how its record stands, and never the lint check", async () => {
    const command = "run it";
    const { calls } = await kept(PASSES, {
      taskMutation: () => { throw new Error("EIO"); },
      lint: () => ({ ok: false, error: "rules directory unreadable" }),
    });
    // T2 owes the mutation check under this manifest; its record could not be asked for.
    expect(calls).toEqual([[{ check: "mutation", standing: undecided("EIO") }]]);
    const missing = await kept(PASSES, { taskMutation: () => ({ kind: "observed", standing: { kind: "not-run" }, command }) });
    expect(missing.calls).toEqual([[{ check: "mutation", standing: undecided("it never ran") }]]);
  });

  const CRASHED = "stop checks for T2 crashed and did not decide: runner port defect";
  const CRASH_REASON = "the check crashed: runner port defect";
  const CRASH = undecided(CRASH_REASON);

  it("keeps the acceptance answer when the affected runner crashes after it, and says the crash once", async () => {
    const { outcome, calls } = await kept({ ...PASSES, affected: { kind: "throws" } });
    expect(outcome).toEqual({ kind: "note", message: CRASHED, unanswered: [CRASH_REASON] });
    expect(calls).toEqual([[{ check: "affected", standing: CRASH }]]);
  });

  it("still blocks for failing acceptance tests when the affected runner crashes after them", async () => {
    const { outcome, calls } = await kept({ acceptance: { kind: "report", cases: [failing(SURFACE.acceptance, OWED)] }, affected: { kind: "throws" } });
    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).toContain(OWED);
    expect(textOf(outcome).split(CRASHED)).toHaveLength(2);
    expect(calls).toEqual([[{ check: "acceptance", standing: STILL_FAILED }, { check: "affected", standing: CRASH }]]);
  });

  it("keeps both runner checks as undecided when the acceptance runner crashes: the affected one then never runs", async () => {
    const { outcome, calls } = await kept({ ...PASSES, acceptance: { kind: "throws" } });
    expect(outcome).toEqual({ kind: "note", message: CRASHED, unanswered: [CRASH_REASON] });
    expect(calls).toEqual([[{ check: "acceptance", standing: CRASH }, { check: "affected", standing: CRASH }]]);
  });

  it.each<[string, Partial<StopChecksInput>, string]>([
    ["before any check answered", { changedFiles: () => { throw new Error("ledger port defect"); } }, "ledger port defect"],
    ["because the TaskGraph does not load", { loadGraph: () => { throw new Error("state file is corrupt"); } }, "state file is corrupt"],
  ])("keeps the whole stop as undecided when it crashes %s", async (_label, overrides, cause) => {
    expect(await kept(PASSES, overrides)).toEqual({
      outcome: { kind: "note", message: `stop checks for T2 crashed and did not decide: ${cause}`, unanswered: [`the checks crashed: ${cause}`] },
      calls: [[{ check: "all", standing: undecided(`they crashed: ${cause}`) }]],
    });
  });

  it("keeps the whole stop as undecided when a block cannot be counted, and lets the stop proceed", async () => {
    const { outcome, calls } = await kept(FAILING, {}, (ports) => ({ ...ports, blocks: { ...ports.blocks, record: () => { throw new Error("EROFS"); } } }));
    expect(outcome).toEqual({ kind: "note", message: "stop checks for T2 crashed and did not decide: EROFS", unanswered: ["the checks crashed: EROFS"] });
    expect(calls).toEqual([[{ check: "all", standing: undecided("they crashed: EROFS") }]]);
  });

  it("keeps a superseded agent's late stop under its own attempt, never the one now in flight", async () => {
    const newer = heldReservation("T2", "2026-12-24T00:00:00.000Z", { wave: 2 });
    expect(newer.active_implementation_attempt?.authorityDigest).not.toBe(ATTEMPT);
    const { calls } = await kept({ ...PASSES, affected: { kind: "timed-out" } }, {
      loadGraph: () => holding(graph(manifest({ acceptance: true, affected: true })), "T2", newer),
    });
    expect(calls).toHaveLength(1);
  });

  it("asks the store nothing for a stop whose attempt the harness cannot name", async () => {
    const root = repositoryRoot();
    const { ports } = fakePorts(root, { ...PASSES, keepOpen: () => { throw new Error("must not be asked"); } });
    const stop = input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts")));
    expect(await runStopChecks(stop, ports)).toEqual({ kind: "passed" });
  });

  it("says so when what stays open could not be kept, on a stop that passes, notes or blocks", async () => {
    const root = repositoryRoot();
    const said = "what stays open could not be kept for status: EROFS";
    const failed: Run = { kind: "report", cases: [failing("src/payload.test.ts", "payload > parses")] };
    const outcomes: StopChecksOutcome[] = [];
    for (const affected of [PASSES.affected, { kind: "timed-out" } as const, failed]) {
      const fake = fakePorts(root, { ...PASSES, ...(affected === undefined ? {} : { affected }), keepOpen: () => "EROFS" });
      const stop = input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts")), fake.clock.ms);
      outcomes.push(await runStopChecks({ ...stop, attempt: ATTEMPT }, fake.ports));
    }
    expect(outcomes.map(({ kind }) => kind)).toEqual(["note", "note", "block"]);
    expect(outcomes[0]).toEqual({ kind: "note", message: `stop checks for T2: ${said}`, unanswered: [] });
    expect(textOf(outcomes[1]!)).toContain(`\n${said}`);
    expect(textOf(outcomes[2]!)).toMatch(new RegExp(`\n\n${said}$`));
  });
});

describe("runStopChecks: one lock, one sequence, one message, one budget", () => {
  it("AS-028: a claimant runs acceptance then affected under one lock, and one message carries each check's failures under its heading", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "report", cases: [failing(SURFACE.acceptance, OWED)] },
      affected: { kind: "report", cases: [failing("src/payload.test.ts", "payload > parses")] },
    });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(fake.launches.map(({ check }) => check)).toEqual(["acceptance", "affected"]);
    expect(fake.launches.every(({ lockHeld }) => lockHeld)).toBe(true);
    expect(fake.locks).toMatchObject({ acquired: 1, released: 1 });
    const message = textOf(outcome);
    expect(message.indexOf(ACCEPTANCE_BLOCK_HEADING)).toBe(0);
    expect(message.indexOf(OWED)).toBeGreaterThan(0);
    expect(message.indexOf(AFFECTED_BLOCK_HEADING)).toBeGreaterThan(message.indexOf(OWED));
    expect(message.indexOf("'payload > parses' (src/payload.test.ts)")).toBeGreaterThan(message.indexOf(AFFECTED_BLOCK_HEADING));
    expect(fake.counters.acceptance.get("session.agent")).toBe(1);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
  });

  it("reads a Mocha report's absolute files against the repository root: both checks judge them as the declared paths", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "mocha-report", cases: [failing(SURFACE.acceptance, OWED)] },
      affected: { kind: "mocha-report", cases: [failing("src/payload.test.ts", "payload > parses")] },
    });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    const message = textOf(outcome);
    expect(message).toContain(ACCEPTANCE_BLOCK_HEADING);
    expect(message).toContain(OWED);
    expect(message).toContain("'payload > parses' (src/payload.test.ts)");
    expect(message).not.toContain(root);
  });

  it("an all-passing Mocha report under the repository root passes both checks", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "mocha-report", cases: [passing(SURFACE.acceptance, OWED)] },
      affected: { kind: "mocha-report", cases: [passing("src/payload.test.ts", "payload > parses")] },
    });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome).toEqual({ kind: "passed" });
  });

  it("AS-029: each check keeps its own cap: at the acceptance cap only the affected check blocks, and the acceptance runner does not run", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "report", cases: [failing(SURFACE.acceptance, OWED)] },
      affected: { kind: "report", cases: [failing("src/payload.test.ts", "payload > parses")] },
      blocks: { acceptance: { kind: "count", blocks: ACCEPTANCE_STOP_CHECK_MAX_BLOCKS } },
    });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).not.toContain(ACCEPTANCE_BLOCK_HEADING);
    expect(textOf(outcome)).toContain(AFFECTED_BLOCK_HEADING);
    expect(textOf(outcome)).toContain(`the acceptance stop check reached its ${ACCEPTANCE_STOP_CHECK_MAX_BLOCKS}-block cap`);
    expect(fake.launches.map(({ check }) => check)).toEqual(["affected"]);
    expect(fake.counters.affected.get("session.agent")).toBe(1);
    expect(fake.counters.acceptance.has("session.agent")).toBe(false);
  });

  it("AS-029: at the affected cap only the acceptance check blocks", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "report", cases: [failing(SURFACE.acceptance, OWED)] },
      affected: { kind: "report", cases: [failing("src/payload.test.ts", "payload > parses")] },
      blocks: { affected: { kind: "count", blocks: AFFECTED_STOP_CHECK_MAX_BLOCKS } },
    });

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts"))), fake.ports);

    expect(outcome.kind).toBe("block");
    expect(textOf(outcome)).toContain(ACCEPTANCE_BLOCK_HEADING);
    expect(textOf(outcome)).not.toContain(AFFECTED_BLOCK_HEADING);
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["cap-reached"]);
    expect(fake.counters.acceptance.get("session.agent")).toBe(1);
    expect(fake.counters.affected.has("session.agent")).toBe(false);
  });

  const deadline = STOP_HOOK_BUDGET_MS - SETTLEMENT_RESERVE_MS;

  it.each<[string, number, boolean]>([
    ["one millisecond less than", deadline - MAX_AFFECTED_RUNNER_TIMEOUT_MS + 1, false],
    ["exactly", deadline - MAX_AFFECTED_RUNNER_TIMEOUT_MS, true],
    ["more than", 1_000, true],
  ])("AS-030: an acceptance run leaving %s the affected timeout decides the launch, and the full timeout is never clipped", async (_label, acceptanceMs, launches) => {
    const root = repositoryRoot();
    const fake = fakePorts(root, {
      acceptance: { kind: "report", cases: [passing(SURFACE.acceptance, OWED)], tookMs: acceptanceMs },
      affected: { kind: "timed-out" },
    });
    const startedAtMs = fake.clock.ms;

    const outcome = await runStopChecks(input(manifest({ acceptance: true, affected: true }), "T2", observed(changed(root, "src/payload.ts")), startedAtMs), fake.ports);

    expect(fake.launches.map(({ check }) => check)).toEqual(launches ? ["acceptance", "affected"] : ["acceptance"]);
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT[launches ? "timed-out" : "budget-exhausted"]);
    expect(fake.clock.ms - startedAtMs).toBeLessThanOrEqual(deadline);
  });

  it("AS-030: a hook that started long ago leaves no budget, so the affected runner never launches", async () => {
    const root = repositoryRoot();
    const fake = fakePorts(root, { affected: { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST)] } });

    const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts")), fake.clock.ms - STOP_HOOK_BUDGET_MS), fake.ports);

    expect(outcome.kind).toBe("note");
    expect(textOf(outcome)).toContain(AFFECTED_NOTE_TEXT["budget-exhausted"]);
    expect(fake.launches).toEqual([]);
  });

  it("AS-027: every outcome carries only its kind, text and reasons, never a report, digest or testcase record", async () => {
    const root = repositoryRoot();
    const runs: readonly Run[] = [
      { kind: "report", cases: [passing("src/ledger.test.ts", LEDGER_TEST)] },
      { kind: "report", cases: [failing("src/ledger.test.ts", LEDGER_TEST)] },
      { kind: "report", cases: [] },
      { kind: "timed-out" },
      { kind: "no-report" },
    ];
    for (const run of runs) {
      const outcome = await runStopChecks(input(manifest({ affected: true }), "T3", observed(changed(root, "src/ledger.ts"))), fakePorts(root, { affected: run }).ports);
      expect(Object.keys(outcome).every((key) => ["kind", "message", "unanswered"].includes(key))).toBe(true);
    }
  });
});

describe("stopChecksReportLine (Pi report-only)", () => {
  it("prints nothing for a skip and one operator line naming both checks otherwise", () => {
    expect(stopChecksReportLine("T2", { kind: "skip" })).toBeNull();
    expect(stopChecksReportLine("T2", { kind: "passed" })).toBe("stop checks: every acceptance, affected-test, Task mutation, Task owner and lint check that ran for T2 passes");
    expect(stopChecksReportLine("T2", { kind: "note", message: "did not decide", unanswered: [] })).toBe("did not decide");
    expect(stopChecksReportLine("T2", { kind: "block", message: "still failing" })).toBe("still failing");
    expect(reportOnlyBlockNote("T2", "still failing")).toBe("stop checks (report-only on Pi; the agent has already ended): T2\nstill failing");
  });
});

describe("helper stop-check-plan: the liveAttemptEvidence port", () => {
  const savedState = process.env.LOOM_STATE_PATH;
  afterEach(() => {
    if (savedState === undefined) delete process.env.LOOM_STATE_PATH;
    else process.env.LOOM_STATE_PATH = savedState;
  });

  /** A State File for `graph(...)` in a fresh Git project, with `LOOM_STATE_PATH` pointed at it. */
  function stateFile(frozen: FrozenVerificationManifest): string {
    const root = gitProject("loom-stop-checks-helper-", roots);
    const built = graph(frozen);
    const { json } = stopCheckGraph({ tasks: built.tasks, contracts: built.acceptance_contracts ?? [], manifest: frozen });
    const path = writeStateFile(root, json);
    process.env.LOOM_STATE_PATH = path;
    return path;
  }

  const plan = async (live: LiveAttemptEvidenceFn, taskId = "T3") => {
    const written: string[] = [];
    const result = await createStopCheckPlanHandler((text) => { written.push(text); }, undefined, live)("", ["--task", taskId]);
    return { result, text: written.join("") };
  };

  it("AS-032: renders the changed files of the epoch the port returns, asking it about the named Task and this TaskGraph", async () => {
    const path = stateFile(manifest({ affected: true }));
    const asked: string[] = [];
    const root = dirname(dirname(path));
    const { result, text } = await plan((taskId, statePath) => {
      asked.push(`${taskId} ${statePath}`);
      return { kind: "live", ledger: { kind: "read", events: [{ kind: "FileWrite", path: join(root, "src/ledger.ts"), via: "tool" }] } };
    });

    expect(result).toEqual({ kind: "passthrough" });
    expect(asked).toEqual([`T3 ${path}`]);
    // The file does not exist in the project, so the stop-time existence filter drops it.
    expect(text).toContain(AFFECTED_OFF_REASON_TEXT["no-changed-files"]);
  });

  it("AS-033: no live attempt renders no changed files", async () => {
    stateFile(manifest({ affected: true }));
    const { text } = await plan(() => ({ kind: "no-live-attempt" }));
    expect(text).toContain(`${AFFECTED_STOP_CHECK_OFF} — ${AFFECTED_OFF_REASON_TEXT["no-changed-files"]}`);
  });

  it("FR-029: a live attempt whose epoch cannot be read is refused naming why, and nothing is printed", async () => {
    stateFile(manifest({ affected: true }));
    const { result, text } = await plan(() => ({ kind: "live", ledger: { kind: "unreadable", reason: "evidence ledger is corrupt" } }));
    expect(result).toEqual({ kind: "error", message: "stop-check-plan: the attempt's ledger epoch is unreadable: evidence ledger is corrupt" });
    expect(text).toBe("");
  });

  it("FR-029: an unknown Task id is still refused naming it", async () => {
    stateFile(manifest({ affected: true }));
    const { result, text } = await plan(() => ({ kind: "no-live-attempt" }), "T9");
    expect(result).toEqual({ kind: "error", message: `${UNKNOWN_TASK_PREFIX} T9 in the TaskGraph` });
    expect(text).toBe("");
  });
});

describe("production stop-check ports", () => {
  const savedDir = process.env.LOOM_SUBAGENT_DIR;
  afterEach(() => {
    if (savedDir === undefined) delete process.env.LOOM_SUBAGENT_DIR;
    else process.env.LOOM_SUBAGENT_DIR = savedDir;
  });
  const subagentDir = (): string => {
    const dir = canonicalTempDir("loom-stop-checks-subagents-");
    roots.push(dir);
    process.env.LOOM_SUBAGENT_DIR = dir;
    return dir;
  };

  it("AS-029: keeps the affected counter in its own file, independent of the acceptance counter", () => {
    const dir = subagentDir();
    const ports = PRODUCTION_STOP_CHECK_PORTS;
    ports.blocks.record("acceptance", "s.a", 2);
    ports.blocks.record("affected", "s.a", 1);
    expect(ports.blocks.issued("acceptance", "s.a")).toEqual({ kind: "count", blocks: 2 });
    expect(ports.blocks.issued("affected", "s.a")).toEqual({ kind: "count", blocks: 1 });
    expect(existsSync(join(dir, "s.a.affected-stop-check.json"))).toBe(true);
    ports.blocks.clear("affected", "s.a");
    expect(existsSync(join(dir, "s.a.affected-stop-check.json"))).toBe(false);
    expect(ports.blocks.issued("acceptance", "s.a")).toEqual({ kind: "count", blocks: 2 });
    ports.blocks.clear("acceptance", "s.a");
    expect(ports.blocks.issued("affected", "s.a")).toEqual({ kind: "count", blocks: 0 });
  });

  it("reads a corrupt affected counter as unreadable, naming the file", () => {
    const dir = subagentDir();
    writeFileSync(join(dir, "s.a.affected-stop-check.json"), "{not json");
    expect(PRODUCTION_STOP_CHECK_PORTS.blocks.issued("affected", "s.a")).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("is not JSON") });
  });

  it("answers whether a changed file exists beneath the repository root", () => {
    const root = repositoryRoot();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/ledger.ts"), "");
    const exists = PRODUCTION_STOP_CHECK_PORTS.pathExists;
    const files = changed(root, "src/ledger.ts", "src/gone.ts");
    if (files.kind !== "some") throw new Error("fixture");
    expect(files.files.map((path) => exists(root, path))).toEqual([true, false]);
  });

  it("keeps no affected counter in the Pi report-only form", () => {
    const dir = subagentDir();
    REPORT_ONLY_STOP_CHECK_PORTS.blocks.record("affected", "pi.T2", 1);
    expect(REPORT_ONLY_STOP_CHECK_PORTS.blocks.issued("affected", "pi.T2")).toEqual({ kind: "count", blocks: 0 });
    expect(existsSync(join(dir, "pi.T2.affected-stop-check.json"))).toBe(false);
  });
});
