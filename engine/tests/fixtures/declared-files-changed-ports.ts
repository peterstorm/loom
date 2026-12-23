import { attemptRootAt } from "./attempt-code-root";
import {
  buildTaskLocalByteObservation,
  NO_ENGINE_SKELETONS,
  parseNewTestEvidence,
  type NewTestEvidence,
} from "../../src/core/implementation-application";
import type { ExactImplementationSettlementPorts } from "../../src/handlers/helpers/exact-implementation-settlement";
import { NEW_TEST_EVIDENCE_NOT_WRITTEN } from "../../src/types";
import { fakeResolvedBase } from "./canonical-temp-dir";

/** Settlement ports of an attempt in `root` that only its observed bytes and its new tests tell apart: lint clean, installation done. */
export function settlementPortsOver(
  root: string,
  observeTaskLocal: ExactImplementationSettlementPorts["repository"]["observeTaskLocal"],
  newTests: NewTestEvidence = NEW_TEST_EVIDENCE_NOT_WRITTEN,
): ExactImplementationSettlementPorts {
  return {
    repository: { root: attemptRootAt(root), authoritativeStatePath: `${root}/.claude/state/active_task_graph.json`, observeTaskLocal },
    lint: () => ({ ok: true, value: { kind: "clean" } }),
    install: () => ({ ok: true, value: null }),
    newTests: { collect: () => ({ ok: true, value: newTests }) },
  };
}

/** The settlement root both I6 settlement suites observe; nothing is read from it. */
export const DECLARED_FILES_CHANGED_ROOT = fakeResolvedBase("/fixture");

const snapshots = (paths: readonly string[], changed: boolean) =>
  [...paths].sort().map((artifact) => ({
    artifact,
    snapshot: changed ? { kind: "sha256" as const, digest: "b".repeat(64) } : { kind: "missing" as const },
  }));

/**
 * Settlement ports for an attempt that changed every declared file in
 * `fileList` and nothing else, reporting new tests in them unless
 * `newTestsWritten` is false.
 */
export function declaredFilesChangedPorts(
  fileList: readonly string[],
  newTestsWritten = true,
): ExactImplementationSettlementPorts {
  return settlementPortsOver(DECLARED_FILES_CHANGED_ROOT, () => buildTaskLocalByteObservation({
    attemptBaseline: snapshots(fileList, false),
    currentAttemptScope: snapshots(fileList, true),
    proofBaseline: snapshots(fileList, false),
    currentProofScope: snapshots(fileList, true),
    parserModifiedPaths: [],
    priorAttributedPaths: [],
    repositoryChangedPaths: [...fileList],
    siblingOwnedPaths: [],
    engineSkeletons: NO_ENGINE_SKELETONS,
  }), parseNewTestEvidence(newTestsWritten, newTestsWritten ? `new tests in ${fileList.join(", ")}` : undefined));
}
