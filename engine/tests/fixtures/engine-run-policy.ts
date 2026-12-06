/**
 * An engine-run admission policy for one implementing attempt, and the Run
 * Scope of a run over that attempt's code before its implementation
 * (ADR-0127). Tests that judge engine runs but not the bytes they ran over
 * build both here, so a red they record is bound the way `helper run-tests`
 * binds one: each implementation file at its attempt-baseline bytes (here,
 * not yet created). The Run Scope lives on the `engine-run` origin, so the
 * origin is built here too, in its domain form and its ledger wire form.
 */

import { parseRunScope, runScopeWire, type RunScope } from "../../src/core/run-scope";
import { attemptBytesOf } from "../../src/core/attempt-bytes";
import type { TestEvidencePolicy } from "../../src/core/test-evidence-policy";
import type { TestRunOrigin } from "../../src/machine/types";

const notYetCreated = (files: readonly string[]) =>
  files.map((artifact) => ({ artifact, snapshot: { kind: "missing" as const } }));

/** The engine-run policy of an implementing attempt whose `implementationFiles` did not exist when it began. */
export function engineRunPolicy(repositoryRoot: string, manifestDigest: string, implementationFiles: readonly string[] = []): TestEvidencePolicy {
  return Object.freeze({
    kind: "engine-run",
    repositoryRoot,
    manifestDigest,
    attempt: attemptBytesOf({ attempt_artifact_baseline: notYetCreated(implementationFiles) }),
  });
}

/** The Run Scope of a run over the attempt's code before its implementation: each of `implementationFiles` not yet created. */
export function preImplementationScope(implementationFiles: readonly string[]): RunScope {
  return parseRunScope({ kind: "steady", artifacts: notYetCreated(implementationFiles) });
}

/** The origin of an engine run bound to `repositoryRoot` and `manifestDigest`, over the code before `implementationFiles` existed. */
export function engineRunOrigin(repositoryRoot: string, manifestDigest: string, implementationFiles: readonly string[] = []): TestRunOrigin {
  return Object.freeze({ kind: "engine-run", repositoryRoot, manifestDigest, scope: preImplementationScope(implementationFiles) });
}

/** `engineRunOrigin` as a ledger line carries it. */
export function engineRunOriginWire(
  repositoryRoot: string,
  manifestDigest: string,
  scope: RunScope = preImplementationScope([]),
): Readonly<Record<string, unknown>> {
  return { kind: "engine-run", repositoryRoot, manifestDigest, scope: runScopeWire(scope) };
}
