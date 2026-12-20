/**
 * Which TestRun facts a TaskGraph accepts as a Task's test evidence
 * (loom#198, Cause 1). The one admission rule: the I6 judge, implementation
 * settlement and the I6 status view all read it, so the three can never
 * disagree about which runs count.
 *
 * - `agent-command`: a graph frozen before engine-run evidence existed (no
 *   `test_evidence` field). Every TestRun is admitted, exactly as before.
 * - `engine-run`: the graph froze engine-run evidence. Only a TestRun the
 *   engine ran is admitted, and only one bound to THIS graph: the canonical
 *   repository root its settlement resolves and the digest of the
 *   Verification Manifest it froze. An agent's own command still reaches the
 *   ledger for the record, but it is never admitted.
 *
 * Under `engine-run` a run is also evidence only for the bytes it ran over
 * (ADR-0127): the policy carries the judged attempt's `AttemptBytes`, so an
 * attesting attempt admits only a run whose Run Scope shows its whole attempt
 * baseline, and an implementing attempt's I6 red qualifies only over the code
 * before its implementation (`redShowsPreImplementationBytes`). The Run Scope
 * lives on the `engine-run` origin alone; an agent's own command carries
 * none, so an `agent-command` graph binds no bytes.
 *
 * Pure.
 */

import type { Evidence } from "../machine/types";
import { implementationFileShownWritten, runCountsForAttempt, runShowsPreImplementationBytes, type AttemptBytes } from "./attempt-bytes";

type TestRunFact = Extract<Evidence, { kind: "TestRun" }>;

export type TestEvidencePolicy =
  | Readonly<{ kind: "agent-command" }>
  | Readonly<{ kind: "engine-run"; repositoryRoot: string; manifestDigest: string; attempt: AttemptBytes }>;

export const AGENT_COMMAND_EVIDENCE: TestEvidencePolicy = Object.freeze({ kind: "agent-command" });

/** Whether `policy` admits `run` as a Task's test evidence. */
export function admitsTestRun(policy: TestEvidencePolicy, run: TestRunFact): boolean {
  if (policy.kind === "agent-command") return true;
  return run.origin.kind === "engine-run" &&
    run.origin.repositoryRoot === policy.repositoryRoot &&
    run.origin.manifestDigest === policy.manifestDigest &&
    runCountsForAttempt(run.origin.scope, policy.attempt);
}

/**
 * Whether a run, read as an I6 red, ran over the code before the Task's
 * implementation: each implementation file at its attempt-baseline or
 * proof-baseline bytes. An `agent-command` graph binds no bytes; under an
 * `engine-run` graph a run with no Run Scope (an agent's own command) shows
 * none.
 */
export function redShowsPreImplementationBytes(
  policy: TestEvidencePolicy,
  run: TestRunFact,
  implementationFiles: readonly string[],
): boolean {
  if (policy.kind === "agent-command") return true;
  return run.origin.kind === "engine-run" && runShowsPreImplementationBytes(run.origin.scope, policy.attempt, implementationFiles);
}

/**
 * The implementation file an admitted run shows written since the code
 * before the Task's implementation (loom#397), or null. Only an `engine-run`
 * graph binds bytes, and only a run it admits (this graph's repository root
 * and manifest) is read, so bytes observed in another checkout witness
 * nothing here. An `agent-command` graph witnesses writes by its ledger
 * FileWrite facts alone.
 */
export function runShowsImplementationWrite(
  policy: TestEvidencePolicy,
  run: TestRunFact,
  implementationFiles: readonly string[],
): string | null {
  if (policy.kind === "agent-command" || run.origin.kind !== "engine-run" || !admitsTestRun(policy, run)) return null;
  return implementationFileShownWritten(run.origin.scope, policy.attempt, implementationFiles);
}
