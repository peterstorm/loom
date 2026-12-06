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
 * before its implementation (`redShowsPreImplementationBytes`). An agent's own
 * command carries no Run Scope, so an `agent-command` graph binds no bytes.
 *
 * Pure.
 */

import type { Evidence } from "../machine/types";
import { runCountsForAttempt, runShowsPreImplementationBytes, type AttemptBytes } from "./attempt-bytes";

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
    runCountsForAttempt(run.scope, policy.attempt);
}

/**
 * Whether an admitted run, read as an I6 red, ran over the code before the
 * Task's implementation: each implementation file at its attempt-baseline or
 * proof-baseline bytes. An `agent-command` graph binds no bytes.
 */
export function redShowsPreImplementationBytes(
  policy: TestEvidencePolicy,
  run: TestRunFact,
  implementationFiles: readonly string[],
): boolean {
  return policy.kind === "agent-command" || runShowsPreImplementationBytes(run.scope, policy.attempt, implementationFiles);
}
