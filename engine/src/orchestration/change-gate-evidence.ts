/**
 * The Change Gate's files (ADR-0162, ADR-0163): the bytes a run judges, the
 * receipt it leaves, and the lookup a remediation makes before it starts.
 *
 * Both sides compute the digest here, from the same listing, so a receipt
 * matches exactly when nothing changed since the gate ran.
 *
 * Every refusal is data. `observeChange` lets a Git fault throw to its caller.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { changeDigest, type ChangeGateMode, type ChangeGateReceipt } from "../core/change-gate";
import { parseChangeGateReceipt, type ReadChangeGateReceipt } from "../core/change-gate-receipt";
import { EXCEPTION_TRAILER, parseExceptionTrailers, type DeclaredExceptions, type GateException } from "../core/gate-exception";
import { failure, success, type DomainResult } from "../core/orchestration-contract/identity";
import { judgeRemediationGate, type RemediationGateEvidence } from "../core/remediation-gate";
import type { ObservedTaskFile, TaskRecordDigest } from "../core/task-record";
import { describeCause } from "../utils/describe-cause";
import { isAbsence, readFileOrAbsence } from "../utils/file-absence";
import { changedPaths, changedPathsSince } from "../utils/git";
import { runGit } from "../utils/git-execution-policy";
import type { CanonicalRepositoryRoot } from "../utils/workspace-digest";
import { observeDeclaredFiles, writeTaskRecordFile } from "./task-record-file";

type ObservedChange = Readonly<{ files: readonly ObservedTaskFile[]; digest: TaskRecordDigest }>;

/** Every path whose working-tree bytes differ from the base, untracked files included. */
export function observeChange(root: CanonicalRepositoryRoot, base: string): DomainResult<ObservedChange, string> {
  const paths = new Set([...changedPathsSince(root, base), ...changedPaths(root, "untracked")]);
  const observed = observeDeclaredFiles(root, [...paths].sort());
  return observed.ok ? success({ files: observed.value, digest: changeDigest(base, observed.value) }) : observed;
}

/** The commit whose trailers speak for the change, with what they declare. */
export type CommitExceptions = DeclaredExceptions & Readonly<{ commit: string }>;

/**
 * The exceptions the change's newest commit declares, merges aside, or null
 * when the change has no commit of its own or holds uncommitted edits. Only
 * the newest one speaks: an exception was given for the bytes it was
 * committed with, so a later commit ends it. Lets a Git fault throw.
 */
export function committedExceptions(root: CanonicalRepositoryRoot, base: string): CommitExceptions | null {
  const git = (args: readonly string[]): string => runGit([...args], { output: "text", cwd: root }).trim();
  const commit = git(["log", "--no-merges", "-1", "--format=%H", `${base}..HEAD`]);
  if (commit === "") return null;
  const uncommitted = observeChange(root, git(["rev-parse", "--verify", "HEAD^{commit}"]));
  if (!uncommitted.ok || uncommitted.value.files.length > 0) return null;
  const values = git(["log", "-1", `--format=%(trailers:key=${EXCEPTION_TRAILER},valueonly=true,unfold=true)`, commit]);
  return { commit, ...parseExceptionTrailers(values.split("\n").filter((value) => value.trim() !== "")) };
}

/** One file per run, never overwritten: two answers about the same bytes are themselves worth knowing. */
export function writeReceipt(receipt: ChangeGateReceipt, directory: string): DomainResult<string, string> {
  const name = `${receipt.digest}.${receipt.startedAt.replace(/[^0-9]/g, "")}.json`;
  return writeTaskRecordFile(join(directory, name), `${JSON.stringify(receipt, null, 2)}\n`, directory);
}

/** Every receipt kept for `digest`. One that cannot be read refuses the lookup: it may be the newest answer. */
function readReceipts(directory: string, digest: string): DomainResult<readonly ReadChangeGateReceipt[], string> {
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch (cause) {
    return isAbsence(cause) ? success([]) : failure(`the receipts in ${directory} cannot be listed: ${describeCause(cause)}`);
  }
  const receipts: ReadChangeGateReceipt[] = [];
  for (const name of names.filter((entry) => entry.startsWith(`${digest}.`) && entry.endsWith(".json"))) {
    const path = join(directory, name);
    const read = readFileOrAbsence(path);
    if (read.kind !== "bytes") return failure(`${path} cannot be read: ${read.kind === "refused" ? describeCause(read.cause) : "no file is there"}`);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch (cause) {
      return failure(`${path} is not JSON: ${describeCause(cause)}`);
    }
    const receipt = parseChangeGateReceipt(raw);
    if (!receipt.ok) return failure(`${path}: ${receipt.error}`);
    receipts.push(receipt.value);
  }
  return success(receipts);
}

/** What a remediation asks before it starts: the gate's answer over everything that differs from HEAD. */
export type ObserveRemediationGate = (
  root: CanonicalRepositoryRoot,
  mode: ChangeGateMode,
  exceptions: readonly GateException[],
) => DomainResult<RemediationGateEvidence, string>;

/** The production port, over the receipts in `directory`. Never throws. */
export const remediationGateOver = (directory: string): ObserveRemediationGate => (root, mode, exceptions) => {
  try {
    const head = runGit(["rev-parse", "--verify", "HEAD^{commit}"], { output: "text", cwd: root }).trim();
    const change = observeChange(root, head);
    if (!change.ok) return change;
    const { files, digest } = change.value;
    if (files.length === 0) return judgeRemediationGate({ change: { kind: "unchanged" }, mode, exceptions });
    const receipts = readReceipts(directory, digest);
    return receipts.ok
      ? judgeRemediationGate({ change: { kind: "changed", digest, receipts: receipts.value }, mode, exceptions })
      : receipts;
  } catch (cause) {
    return failure(`the change could not be observed: ${describeCause(cause)}`);
  }
};
