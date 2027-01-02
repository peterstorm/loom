/**
 * The stop checks' shared I/O primitives (G4 slices 1 and 2): the
 * runner lock of a tree, and the production and Pi report-only port sets that
 * `runStopChecks` (`stop-checks.ts`) runs the acceptance and affected checks
 * through. The block counters among those ports are `stop-block-counters.ts`.
 *
 * Claude Code turns a SubagentStop exit 2 into "keep going" and shows the
 * agent the stderr (probed 2026-10-14: the agent resumed, and the second stop
 * arrived with `stop_hook_active: true` and the same agent id). Nothing here
 * decides anything: the plan comes from `planStopChecks`, the counter rule
 * from `stopCheckBlockDecision`, and `runStopChecks` sequences them. Nothing
 * here is completion evidence; it never writes the TaskGraph.
 */

import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  affectedRunnerFiles,
  STOP_HOOK_BUDGET_MS,
  type AffectedPlan,
  type StopCheckRunnerLock,
  type StopChecksPorts,
} from "../../core/affected-stop-check-types";
import { directTestsForFiles, repositoryCandidateTests } from "../../core/direct-tests";
import { sha256Hex } from "../../core/digest";
import type { ImplementationAuthorityDigest } from "../../core/implementation-completion";
import { ownerLanguageOf } from "../../core/owner-verification/language";
import { frozenRedThenGreenEra } from "../../core/proof-obligations";
import { testFileClassOf } from "../../core/test-file-classification";
import { runnableRunners } from "../../core/toolchains";
import type { FrozenVerificationManifest } from "../../core/verification-manifest";
import type { OpenStopCheck, StopEnd } from "../../core/open-stop-checks";
import { projectOfAgentWorktree } from "../../core/engine-owned-paths";
import { subagentDir } from "../../config";
import { runCompletionCheck, type CompletionCheckRunnerResult } from "../../orchestration/completion-check-runner";
import { readRepositoryText } from "../../orchestration/mutation-run-steps";
import { worktreeVisibleLeafPaths } from "../../utils/git-leaves";
import { readRunBytesNoFollow } from "../../utils/no-follow-fs";
import { describePrefixProbeFailure, spellSuppliedOnBase } from "../../utils/repository-path";
import { failure } from "../../core/orchestration-contract/identity";
import type { AttemptRepositoryRoot } from "../../attempt-workspace";
import { observeAttemptRepositoryRoot } from "../../orchestration/attempt-code-root";
import { keepOpenStopChecks } from "../../orchestration/open-stop-checks-store";
import { observeJavaTestSupportReach } from "./java-test-tree";
import { FILE_BLOCK_COUNTERS, UNKEPT_BLOCK_COUNTERS } from "./stop-block-counters";

/** At most this many acceptance-check blocks per spawned agent; then that check fails open. */
export const ACCEPTANCE_STOP_CHECK_MAX_BLOCKS = 3;

/**
 * A runner lock older than the longest a stop can hold it, plus a margin,
 * belongs to a stop hook that died. Both runs happen under one lock, and the
 * harness kills the hook at its budget, so no live stop holds it longer.
 */
const RUNNER_LOCK_STALE_MS = STOP_HOOK_BUDGET_MS + 60_000;

/** The stop shell's ports: the CT-2 port over the attempt's code root (ADR-0167) and the completion runner's result, and where the stop leaves what it did not answer. */
export type StopCheckShellPorts = StopChecksPorts<AttemptRepositoryRoot, CompletionCheckRunnerResult> & Readonly<{
  /** Keep exactly these as the attempt's Open Stop Checks (ADR-0171), with how the stop ended (ADR-0216). Why they could not be kept, or null. Never throws. */
  keepOpen: (attempt: ImplementationAuthorityDigest, open: readonly OpenStopCheck[], end: StopEnd) => string | null;
  /**
   * Optional fast-fail direct tests (changed/declared tests + direct importers
   * of changed source files) to run via `fileRunnerOf` before the full affected
   * runner at stop (loom#620). Omitting it preserves the single-run contract.
   */
  directAffectedTests?: (
    root: AttemptRepositoryRoot,
    manifest: FrozenVerificationManifest,
    plan: Extract<AffectedPlan, { kind: "on" }>,
  ) => readonly string[];
}>;

/** Maximum fast-fail direct test files run in the affected stop check's pre-stage (loom#620). */
export const DIRECT_STOP_CHECK_TEST_CAP = 24;

const isTypescriptSource = (path: string): boolean => {
  const source = ownerLanguageOf(path);
  return source.kind === "supported" && source.language === "typescript";
};

/**
 * Production direct-test discovery for the affected stop check (loom#620):
 * when the attempt changed TypeScript/JavaScript implementation files, gather
 * the Task's changed/declared tests plus up to `DIRECT_STOP_CHECK_TEST_CAP`
 * direct importers of those files so hub-module breakages block in seconds
 * before the full `affectedRunner` runs. Returns empty when only tests changed
 * (where `plan.command` already runs only those tests). Never throws.
 */
export function observeDirectAffectedTests(
  root: AttemptRepositoryRoot,
  manifest: FrozenVerificationManifest,
  plan: Extract<AffectedPlan, { kind: "on" }>,
  listTree: (at: AttemptRepositoryRoot) => readonly string[] = (at) => worktreeVisibleLeafPaths(at, "."),
): readonly string[] {
  const era = frozenRedThenGreenEra(manifest);
  const runners = runnableRunners(manifest);
  if (era.kind === "not-owed" || runners === null) return [];
  const selected = affectedRunnerFiles(runners.affectedRunner.cwd, plan.selections);
  const ownTests = selected.filter((path) => testFileClassOf(path, era.testFiles) === "test");
  const changedSources = selected.filter((path) => testFileClassOf(path, era.testFiles) === "implementation" && isTypescriptSource(path));
  if (changedSources.length === 0) return [];
  let tree: readonly string[];
  try {
    tree = listTree(root);
  } catch (cause) {
    process.stderr.write(`loom(stop-checks): skipping direct-import discovery at ${root}: ${describe(cause)}\n`);
    return Object.freeze(ownTests.slice(0, DIRECT_STOP_CHECK_TEST_CAP));
  }
  const candidates = repositoryCandidateTests(tree, runners, era.testFiles, ownTests);
  const direct = directTestsForFiles(changedSources, candidates, (path) => readRepositoryText(root, path), DIRECT_STOP_CHECK_TEST_CAP);
  return Object.freeze([...new Set([...ownTests, ...direct.tests])].slice(0, DIRECT_STOP_CHECK_TEST_CAP));
}

const describe = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/**
 * One lock per tree, so stops in different trees never wait on
 * each other for it. Its file name predates the affected check and stays the same,
 * so an old hook and a new one never hold two different locks.
 */
function runnerLockPath(root: AttemptRepositoryRoot): string {
  return join(subagentDir(), `acceptance-stop-check.${sha256Hex(root).slice(0, 16)}.lock`);
}

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
};

/** Who holds the lock at `path`: a live stop, a dead or expired one (with the bytes it left), or nobody. */
type LockHolder =
  | Readonly<{ kind: "live"; reason: string }>
  | Readonly<{ kind: "stale"; bytes: string }>
  | Readonly<{ kind: "gone" }>;

function lockHolder(path: string): LockHolder {
  let bytes: string;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "gone" };
    throw error;
  }
  let holder: unknown;
  try {
    holder = JSON.parse(bytes);
  } catch {
    // A lock caught mid-write, or a foreign one: judged by its age alone.
    return Date.now() - statSync(path).mtimeMs < RUNNER_LOCK_STALE_MS
      ? { kind: "live", reason: `the runner lock ${path} is unreadable but recent` }
      : { kind: "stale", bytes };
  }
  const { pid, acquiredAt } = typeof holder === "object" && holder !== null ? holder as Record<string, unknown> : {};
  return typeof pid === "number" && typeof acquiredAt === "number" && processAlive(pid) && Date.now() - acquiredAt < RUNNER_LOCK_STALE_MS
    ? { kind: "live", reason: `another stop's stop checks (pid ${pid}) are running the stop-check runners` }
    : { kind: "stale", bytes };
}

/**
 * Reap the stale lock that held `stale`, as one compare-and-delete: claim
 * whatever is at `path` by an atomic rename, delete it only if it still holds
 * those bytes, and otherwise link it back, because another stop reaped the
 * stale lock and took a fresh one first. `retaken` means that happened. The
 * one race left needs a third stop to lock in the instant between the rename
 * and the link-back; the Wave Gate still judges every Task.
 */
export function reapStaleRunnerLock(path: string, stale: string): "reaped" | "retaken" {
  const claimed = `${path}.reap.${process.pid}.${randomUUID()}`;
  try {
    renameSync(path, claimed);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "reaped";
    throw error;
  }
  try {
    if (readFileSync(claimed, "utf8") === stale) return "reaped";
    try {
      linkSync(claimed, path);
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
    }
    return "retaken";
  } finally {
    rmSync(claimed, { force: true });
  }
}

function acquireLockAt(path: string): StopCheckRunnerLock {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = JSON.stringify({ pid: process.pid, acquiredAt: Date.now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, token, { flag: "wx", mode: 0o600 });
      return {
        kind: "acquired",
        // Remove only our own lock: a reaped one may now belong to another stop.
        release: () => {
          try {
            if (readFileSync(path, "utf8") === token) rmSync(path, { force: true });
            return null;
          } catch (error) {
            return errnoCode(error) === "ENOENT" ? null : `the runner lock ${path} could not be released: ${describe(error)}`;
          }
        },
      };
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
      const holder = lockHolder(path);
      if (holder.kind === "live") return { kind: "held", reason: holder.reason };
      if (holder.kind === "stale" && reapStaleRunnerLock(path, holder.bytes) === "retaken") break;
    }
  }
  return { kind: "held", reason: `the runner lock ${path} was retaken while this stop reaped a stale one` };
}

/**
 * How many agents' worktrees may run their tests at once on this machine. The
 * lock of a tree keeps two runs out of one tree, but Tasks with a worktree
 * each (ADR-0167) would run their suites all together.
 */
const AGENT_WORKTREE_RUNNERS = 2;

/** One of the machine's places for a run in an agent's worktree, or why none is free. */
function acquireRunnerPlace(): StopCheckRunnerLock {
  for (let place = 0; place < AGENT_WORKTREE_RUNNERS; place++) {
    const lock = acquireLockAt(join(subagentDir(), `agent-worktree-runner.${place}.lock`));
    if (lock.kind === "acquired") return lock;
  }
  return { kind: "held", reason: `${AGENT_WORKTREE_RUNNERS} other worktrees are running their tests on this machine` };
}

/**
 * The tree's own lock and, in an agent's worktree, a place among the machine's;
 * both or neither. A tree the Tasks share needs no place, though it be a linked
 * worktree or a submodule: its one lock already keeps its runs apart.
 */
function acquireRunnerLock(root: AttemptRepositoryRoot): StopCheckRunnerLock {
  const tree = acquireLockAt(runnerLockPath(root));
  if (tree.kind === "held" || projectOfAgentWorktree(root) === null) return tree;
  let place: StopCheckRunnerLock;
  try {
    place = acquireRunnerPlace();
  } catch (error) {
    tree.release();
    throw error;
  }
  if (place.kind === "held") {
    const fault = tree.release();
    return fault === null ? place : { kind: "held", reason: `${place.reason}; ${fault}` };
  }
  return {
    kind: "acquired",
    release: () => [place.release(), tree.release()].filter((fault) => fault !== null).join("; ") || null,
  };
}

export const PRODUCTION_STOP_CHECK_PORTS: StopCheckShellPorts = Object.freeze({
  attemptRoot: observeAttemptRepositoryRoot,
  acquireRunner: acquireRunnerLock,
  runCheck: (check, root) => runCompletionCheck(check, root),
  readReport: (path: string) => Uint8Array.from(readRunBytesNoFollow(path)),
  blocks: FILE_BLOCK_COUNTERS,
  pathExists: (root, path) => existsSync(join(root, path)),
  // The root is canonical, so a resolved base: each write is spelled on it
  // over the physical prefixes, and nothing re-resolves it (ADR-0116).
  spellWrite: (root, path) => {
    const spelled = spellSuppliedOnBase(root, path);
    return spelled.ok ? spelled : failure({ reaches: spelled.error.reaches, reason: describePrefixProbeFailure(spelled.error) });
  },
  testSupportReach: observeJavaTestSupportReach,
  directAffectedTests: observeDirectAffectedTests,
  keepOpen: keepOpenStopChecks,
  now: () => Date.now(),
});

/**
 * The Pi parent settles a batch only after its subagents have ended, so it
 * cannot resume one: there the checks run report-only, whatever the child's
 * own checks said (ADR-0216). No counter is kept, because nothing is held.
 * What stays open is kept as on Claude Code.
 */
export const REPORT_ONLY_STOP_CHECK_PORTS: StopCheckShellPorts = Object.freeze({
  ...PRODUCTION_STOP_CHECK_PORTS,
  blocks: UNKEPT_BLOCK_COUNTERS,
});
