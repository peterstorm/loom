/**
 * `helper run-tests` over recording ports, for the suites that pin it: a fake
 * runner that leaves what the test says, one lock, a still clock and no
 * baseline arm. The scope is captured from the real workspace. Also the graph
 * whose one executing Task owes new tests, the only one that gets a baseline arm.
 */
import { join } from "node:path";
import type { StopCheckCommand } from "../../src/core/affected-stop-check-types";
import { redThenGreenEra } from "../../src/core/proof-obligations";
import type { FrozenVerificationManifest } from "../../src/core/verification-manifest";
import { createRunTestsHandler, PRODUCTION_RUN_TESTS_PORTS, type RunTestsPorts } from "../../src/handlers/helpers/run-tests";
import type { HookResult } from "../../src/types";
import type { CanonicalRepositoryRoot } from "../../src/utils/workspace-digest";
import { attemptRootAt } from "./attempt-code-root";
import { task } from "./contract-status-fixtures";
import { observedRun } from "./stop-check-runners";
import { executingGraphFixture, graphFixture, pendingTaskProof, taskFixture } from "./task-lifecycle";

export const START_SHA = "b".repeat(40);

/** A State File whose T1 is executing, declares `declared`, owes new tests and records `START_SHA`. */
export function owingNewTests(frozen: FrozenVerificationManifest, declared: readonly string[]): unknown {
  const { proof: _waived, ...stored } = task("T1", 1, [...declared]);
  const owing = taskFixture({ ...stored, new_tests_required: true, start_sha: START_SHA });
  const graph = executingGraphFixture({ ...graphFixture([owing]), spec_trace_version: 2 }, ["T1"]);
  // The fixture graph freezes the pre-I6 manifest; under this one the Proof is the one its red-then-green era derives.
  const proof = pendingTaskProof([...declared], true, redThenGreenEra(frozen));
  return { ...graph, tasks: graph.tasks.map((entry) => ({ ...entry, proof })), verification_manifest: frozen };
}

/** What one runner leaves: the bytes of its report, or null for none, and how it ended (a clean exit by default). */
export type FakeRun = Readonly<{ bytes: Uint8Array | null; ending?: Parameters<typeof observedRun>[2] }>;

export type HelperRun = Readonly<{ result: HookResult; stdout: string; stderr: string; launches: readonly StopCheckCommand[]; released: number }>;

/** Run the helper with `args` against the State File at `statePath`, each launched command leaving what `leaves` says. */
export async function runTestsHelper(
  { root, statePath }: Readonly<{ root: CanonicalRepositoryRoot; statePath: string }>,
  args: readonly string[],
  leaves: (command: StopCheckCommand) => FakeRun,
  overrides: Partial<RunTestsPorts> = {},
): Promise<HelperRun> {
  process.env.LOOM_STATE_PATH = statePath;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const launches: StopCheckCommand[] = [];
  const reports = new Map<string, Uint8Array>();
  let released = 0;
  const unplanned = (): never => { throw new Error("no baseline arm was planned"); };
  const handler = createRunTestsHandler({
    write: (text) => { stdout.push(text); },
    writeDiagnostic: (text) => { stderr.push(text); },
    callerRoot: () => ({ ok: true, root: attemptRootAt(root) }),
    acquireRunner: () => ({ kind: "acquired", release: () => { released++; return null; } }),
    runCheck: async (command) => {
      if (released > 0) throw new Error("a runner ran after the lock was released");
      launches.push(command);
      const { bytes, ending } = leaves(command);
      if (bytes !== null && command.reportPolicy.kind === "required-file") reports.set(join(root, command.reportPolicy.path), bytes);
      return observedRun(command, bytes, ending);
    },
    readReport: (path) => {
      const bytes = reports.get(path);
      if (bytes === undefined) throw new Error(`no report at ${path}`);
      return bytes;
    },
    sleep: async () => undefined,
    now: () => 0,
    fileAtRevision: unplanned,
    currentText: unplanned,
    runBaselineArm: async () => unplanned(),
    captureScope: PRODUCTION_RUN_TESTS_PORTS.captureScope,
    ...overrides,
  });
  return { result: await handler("", [...args]), stdout: stdout.join(""), stderr: stderr.join(""), launches, released };
}
