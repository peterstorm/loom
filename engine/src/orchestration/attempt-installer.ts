/**
 * Installs an implemented attempt's declared files into the main tree
 * (ADR-0167, "Installation"), over `scope-tree-store.ts`.
 *
 * Installing compares what the attempt started from, what it left and what the
 * main tree holds (`attempt-base.ts`, `core/attempt-installation.ts`), and
 * writes only when no path conflicts and no other file is in the way. Calling
 * it again after a crash finishes the installation.
 *
 * The caller holds the State File lock. That keeps two installations apart; it
 * does not stop a person editing the main tree between the comparison and the
 * write.
 */
import { decideAttemptInstallation, type InstallDecision } from "../core/attempt-installation";
import { nonEmpty, type DomainResult } from "../core/orchestration-contract";
import { attemptTrees, type AttemptBaseFailure, type AttemptInTrees } from "./attempt-base";
import { filesInTheWay, writeLeaves } from "./scope-tree-store";

/** Install the attempt, or name what conflicts and write nothing. The decision it acted on. */
export function installAttempt(installation: AttemptInTrees): DomainResult<InstallDecision, AttemptBaseFailure> {
  const { mainTree, declared } = installation;
  const trees = attemptTrees(installation);
  if (!trees.ok) return trees;
  const decision = decideAttemptInstallation(trees.value);
  if (decision.kind === "conflict" || decision.paths.length === 0) return { ok: true, value: decision };
  const inTheWay = filesInTheWay(mainTree, decision.paths, trees.value.attempt);
  if (!inTheWay.ok) return inTheWay;
  const conflicts = nonEmpty(inTheWay.value);
  if (conflicts !== null) return { ok: true, value: { kind: "conflict", paths: conflicts } };
  const written = writeLeaves(mainTree, { scope: declared, paths: decision.paths, tree: trees.value.attempt });
  return written.ok ? { ok: true, value: decision } : written;
}
