/**
 * The stop-check runner fixtures every stop-check suite shares:
 * - `ACCEPTANCE_RUNNER` and `AFFECTED_RUNNER`, the two `vitest` runners an
 *   operator would freeze under the manifest keys `acceptanceRunner` and
 *   `affectedRunner`, and their report paths beneath the protected report root;
 * - `affectedArgv`, `argvOf` and `checkNameOf`: the argv a command launches,
 *   and which check it is, told apart by report path;
 * - `parsedRun` and `observedRun`, completion runner results admitted by the
 *   production parser, so a fake can never hand the shell a result production
 *   would refuse, and no fake needs a cast;
 * - `endingFor`, the exit a runner that left a given report has;
 * - `recordingStopCheckPorts`, the in-memory `StopCheckShellPorts` that runs
 *   every check to a produced report and records what it launched;
 * - `stopsOf` and `outcomeText`: one agent's stops through `runStopChecks`,
 *   with or without a repository root, and the text each outcome shows.
 *
 * A suite that needs a different runner (another cwd, another timeout) spells
 * its own; these are the defaults, not the only legal shape.
 */

import { attemptRootAt } from "./attempt-code-root";
import { join } from "node:path";
import {
  MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  type ChangedFilePath,
  type StopCheckBlockCounters,
  type StopCheckCommand,
  type StopCheckName,
  type StopChecksOutcome,
} from "../../src/core/affected-stop-check-types";
import { parseCompletionCheckResult } from "../../src/core/completion-suite";
import { sha256Bytes } from "../../src/core/digest";
import type { StopCheckShellPorts } from "../../src/handlers/subagent-stop/acceptance-stop-check";
import { UNKEPT_BLOCK_COUNTERS } from "../../src/handlers/subagent-stop/stop-block-counters";
import { runStopChecks, type StopChecksInput } from "../../src/handlers/subagent-stop/stop-checks";
import type { CompletionCheckRunnerResult } from "../../src/orchestration/completion-check-runner";
import type { CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { success } from "../../src/core/orchestration-contract/identity";

export const ACCEPTANCE_REPORT = ".loom/completion-reports/acceptance.junit.xml";
export const AFFECTED_REPORT = ".loom/completion-reports/affected.junit.xml";

/** A write-spelling port for fixtures whose root has no other spelling: every
 *  FileWrite path is already in the root's spelling, so it is returned as given. */
export const SPELL_WRITES_AS_GIVEN: StopCheckShellPorts["spellWrite"] = (_root, path) => success(path);

/** A port for suites that do not look at what a stop leaves open. */
export const KEEPS_OPEN_NOWHERE: StopCheckShellPorts["keepOpen"] = () => null;

/** The stop of an agent that still runs: every block reaches it. */
export const HOLDS_THE_AGENT: StopChecksInput["undelivered"] = async () => null;

/** `vitest run` over the owed acceptance files, from the repository root. */
export const ACCEPTANCE_RUNNER = Object.freeze({
  executable: "vitest",
  args: Object.freeze(["run", "--reporter=junit", `--outputFile=${ACCEPTANCE_REPORT}`, "{files}"]),
  cwd: ".",
  timeoutMs: 120_000,
  report: Object.freeze({ kind: "required-file", path: ACCEPTANCE_REPORT }),
});

/** `vitest related` over the changed files, from the repository root, at the longest allowed timeout. */
export const AFFECTED_RUNNER = Object.freeze({
  executable: "vitest",
  args: Object.freeze(["related", "--run", "--reporter=junit", `--outputFile=${AFFECTED_REPORT}`, "{files}"]),
  cwd: ".",
  timeoutMs: MAX_AFFECTED_RUNNER_TIMEOUT_MS,
  report: Object.freeze({ kind: "required-file", path: AFFECTED_REPORT }),
});

/** The affected runner's argv before its files: everything but `{files}`. */
export const AFFECTED_ARGV_PREFIX: readonly string[] = Object.freeze([AFFECTED_RUNNER.executable, ...AFFECTED_RUNNER.args.slice(0, -1)]);

/** The argv the affected runner launches over `files`. */
export const affectedArgv = (...files: string[]): readonly string[] => [...AFFECTED_ARGV_PREFIX, ...files];

/** The argv a formed command launches. */
export const argvOf = (command: StopCheckCommand): readonly string[] => [command.executable, ...command.args];

/** A stop check that launches a runner: every check but those decided before the lock is taken. */
export type RunnerCheckName = Exclude<StopCheckName, "mutation" | "owner" | "lint">;

/** Which check a formed command runs, told apart by its report path. A command for neither report fails the test. */
export function checkNameOf(command: StopCheckCommand): RunnerCheckName {
  const path = command.reportPolicy.kind === "required-file" ? command.reportPolicy.path : null;
  if (path === ACCEPTANCE_REPORT) return "acceptance";
  if (path === AFFECTED_REPORT) return "affected";
  throw new Error(`fixture runner launched a command for an unknown report path ${String(path)}`);
}

/**
 * A completed runner result whose check result is spelled as plain JSON (any
 * outcome a fake needs: a timeout, a signal, a missing report, a failed
 * spawn) and admitted by the production parser. A refused shape fails the test.
 */
export function parsedRun(checkResult: unknown, stdoutTail = ""): CompletionCheckRunnerResult {
  const parsed = parseCompletionCheckResult(checkResult);
  if (!parsed.ok) throw new Error(`fixture check result refused: ${JSON.stringify(parsed.error)}`);
  return {
    ok: true,
    value: { checkResult: parsed.value, diagnostics: { stdoutTail, stderrTail: "", stdoutTruncated: false, stderrTruncated: false } },
  };
}

/** How an observed run ended. A clean exit is the default. */
export type RunEnding = Readonly<{ exitCode: number | null; timedOut: boolean; signal: string | null }>;

export const CLEAN_EXIT: RunEnding = Object.freeze({ exitCode: 0, timedOut: false, signal: null });

export const FAILED_EXIT: RunEnding = Object.freeze({ ...CLEAN_EXIT, exitCode: 1 });

/** How a fake runner that left `report` ends: killed on a timeout or a signal, else failed when there is no report or it holds a `<failure>` (an `<error>` is not looked for). */
export function endingFor(report: Uint8Array | null, timedOut = false, signal: string | null = null): RunEnding {
  if (timedOut || signal !== null) return { exitCode: null, timedOut, signal };
  return report === null || new TextDecoder().decode(report).includes("<failure") ? FAILED_EXIT : CLEAN_EXIT;
}

export type ObservedRunOptions = Readonly<{
  /** Defaults to a clean exit. */
  ending?: RunEnding;
  stdoutTail?: string;
  /** The bytes the runner reported a digest of, when they differ from the
   *  bytes left on disk: a report rewritten after the runner produced it. */
  digestOf?: Uint8Array;
}>;

/** The report a run leaves, as the production parser reads it: none owed,
 *  owed but missing, or produced with a digest of the bytes it left. */
type ObservedReport =
  | Readonly<{ kind: "not-required" }>
  | Readonly<{ kind: "missing"; path: string }>
  | Readonly<{ kind: "produced"; path: string; digest: string; byteLength: number }>;

/** The report a run leaves under `policy`, with `digested`'s digest when produced. */
function observedReport(policy: StopCheckCommand["reportPolicy"], digested: Uint8Array | null): ObservedReport {
  if (policy.kind === "not-required") return { kind: "not-required" };
  if (digested === null) return { kind: "missing", path: policy.path };
  return { kind: "produced", path: policy.path, digest: sha256Bytes(digested), byteLength: digested.byteLength };
}

/** `command` having run, leaving `bytes` as its report, or no report when null. */
export function observedRun(command: StopCheckCommand, bytes: Uint8Array | null, options: ObservedRunOptions = {}): CompletionCheckRunnerResult {
  const report = observedReport(command.reportPolicy, options.digestOf ?? bytes);
  return parsedRun({ checkId: command.checkId, scope: "wave", outcome: { kind: "observed", ...(options.ending ?? CLEAN_EXIT), report } }, options.stdoutTail);
}

export type RecordingStopCheckPortsOptions = Readonly<{
  root: CanonicalRepositoryRoot;
  /** The report bytes a launch of `command` produces. */
  report: (command: StopCheckCommand) => Uint8Array;
  /** Defaults to `UNKEPT_BLOCK_COUNTERS`: nothing is counted. */
  blocks?: StopCheckBlockCounters;
  /** Defaults to every changed file existing. */
  pathExists?: (root: CanonicalRepositoryRoot, path: ChangedFilePath) => boolean;
  /** The Test Support reach capability; absent by default, so no support file is resolved. */
  testSupportReach?: StopCheckShellPorts["testSupportReach"];
  /** The clock's first reading; defaults to 0. */
  startMs?: number;
  /** How far each launch advances the clock; defaults to 0. */
  msPerRun?: number;
}>;

/**
 * In-memory stop-check ports that run every launched check to a clean exit
 * with the report `options.report` gives, under a lock that is always free.
 * `launches` holds each formed command in launch order.
 */
export function recordingStopCheckPorts(options: RecordingStopCheckPortsOptions): Readonly<{ ports: StopCheckShellPorts; launches: readonly StopCheckCommand[] }> {
  const launches: StopCheckCommand[] = [];
  const reports = new Map<string, Uint8Array>();
  const clock = { ms: options.startMs ?? 0 };
  const ports: StopCheckShellPorts = {
    attemptRoot: () => ({ ok: true, root: attemptRootAt(options.root) }),
    acquireRunner: () => ({ kind: "acquired", release: () => null }),
    runCheck: async (command) => {
      launches.push(command);
      const bytes = options.report(command);
      if (command.reportPolicy.kind === "required-file") reports.set(join(options.root, command.reportPolicy.path), bytes);
      clock.ms += options.msPerRun ?? 0;
      return observedRun(command, bytes);
    },
    readReport: (path) => reports.get(path) ?? new Uint8Array(),
    blocks: options.blocks ?? UNKEPT_BLOCK_COUNTERS,
    pathExists: options.pathExists ?? (() => true),
    spellWrite: SPELL_WRITES_AS_GIVEN,
    keepOpen: KEEPS_OPEN_NOWHERE,
    ...(options.testSupportReach === undefined ? {} : { testSupportReach: options.testSupportReach }),
    now: () => clock.ms,
  };
  return { ports, launches };
}

/**
 * One agent's stops over `input`: each call is one stop through
 * `runStopChecks`, the counters in `ports` persisting between them. With
 * `root: "unavailable"` the shell finds no repository root, as a stop outside
 * a Git repository does.
 */
export function stopsOf(input: StopChecksInput, ports: StopCheckShellPorts, root?: "unavailable"): () => Promise<StopChecksOutcome> {
  const shell: StopCheckShellPorts = root === "unavailable"
    ? { ...ports, attemptRoot: () => ({ ok: false as const, reason: "no Git repository here" }) }
    : ports;
  return () => runStopChecks(input, shell);
}

/** The text a blocked or noted stop shows; empty for one that passed or skipped. */
export const outcomeText = (outcome: StopChecksOutcome): string => outcome.kind === "block" || outcome.kind === "note" ? outcome.message : "";
