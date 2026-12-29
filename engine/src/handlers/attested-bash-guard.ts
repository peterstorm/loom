/**
 * The Bash guard of an implementation attempt, shared by both harnesses. What
 * it holds depends on the attempt's write mode:
 *
 * - an attesting attempt may not write, move, delete or restore a file of its
 *   scope, as its Edit and Write may not (ADR-0127, loom#323, ADR-0085);
 * - an implementing attempt may not change its project's Git index, HEAD,
 *   refs or files with Git (ADR-0221, loom#590), except by the one restore
 *   call its brief prints. (An attesting attempt is not asked this: a Git
 *   command that may write its scope is already refused.)
 *
 * Each harness hands over what its edit guard already reads: the calling
 * implementation Agent's attempt (`CallerAttempt`; Claude Code from the
 * caller's attempt binding, Pi from the child's write grant). This shell
 * observes the rest: the attempt's code root, found from the TaskGraph the mode
 * was read from, the authority context the subagent authority guard judges
 * every command in, whose repository a directory is in, and whether the
 * command is a bare engine test run or Problem Report. The decisions are the
 * pure `attestedBashRefusal` and `decideSharedTreeGit`.
 *
 * Fail closed, as the edit guard does: a caller whose binding is pending or
 * refused and an attempt whose Task cannot be observed run no command. Where
 * the project root cannot be resolved, an attesting attempt runs none, and an
 * implementing one no Git command that writes.
 */

import { resolve } from "node:path";
import type { AttemptRootObservation } from "../attempt-workspace";
import {
  attestedBashRefusal,
  placeAttestedScope,
  unobservableWriteModeRefusal,
  type AttestedBashCommand,
  type TaskWriteMode,
} from "../core/attestation-writes";
import { unboundBindingRefusal, type CallerAttempt } from "../core/block-direct-edits";
import { issuedRestoreRoot } from "../core/i6-restore-scope";
import { decideSharedTreeGit, sharedTreeGitRefusal, type Repository } from "../core/shared-tree-git";
import type { SubagentAuthorityContext } from "../core/subagent-authority";
import { isEngineTestRunCommand, isProblemReportCommand } from "../machine/extract-evidence";
import { describeCause } from "../utils/describe-cause";

/**
 * What the shell observes, as ports a test replaces. The authority context
 * and the path spellings are the subagent authority hook's own
 * (`guard-subagent-authority.ts` builds the production ports), so both
 * passes judge a command in one observed world.
 */
export type AttestedBashPorts = Readonly<{
  /** The code root of the calling Task's attempt (ADR-0167), or why it cannot be resolved. */
  attemptRoot: (statePath: string, taskId: string) => AttemptRootObservation;
  /** The authority context the subagent authority guard judges a command in, at `cwd`. */
  authorityContext: (cwd: unknown) => SubagentAuthorityContext;
  /** Every spelling of an absolute path the shell might use. */
  spellings: (path: string) => readonly string[];
  /** Whether `scriptWord`, resolved against `cwd`, is this package's own CLI. */
  isEngineCli: (cwd: string, scriptWord: string) => boolean;
  /** Whether `directory` is in the repository of `tree`, both canonical. Throws when it cannot be read. */
  isInRepositoryOf: (tree: string, directory: string) => boolean;
}>;

/** An attempt whose write mode is `Kind`, by its Task. */
type AttemptIn<Kind extends TaskWriteMode["kind"]> = Readonly<{ taskId: string; mode: Extract<TaskWriteMode, { kind: Kind }> }>;

/**
 * The block for one Bash command of the calling implementation Agent, or
 * null when it may run. `undefined` is a caller that is no rostered
 * implementation Agent: this guard has no say over it.
 */
export function attestedBashBlock(
  command: string,
  cwd: unknown,
  attempt: CallerAttempt | undefined,
  ports: AttestedBashPorts,
): string | null {
  if (attempt === undefined) return null;
  if (attempt.kind === "unbound") return unboundBindingRefusal(attempt.binding, "Commands");
  const { taskId, mode } = attempt.caller;
  switch (mode.kind) {
    case "implementing":
      return implementingBashBlock(command, cwd, { taskId, mode }, ports);
    case "attesting":
      return attestingBashBlock(command, cwd, { taskId, mode }, ports);
    case "unobservable":
      return unobservableWriteModeRefusal(taskId, mode.reason, "the command");
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

function attestingBashBlock(command: string, cwd: unknown, { taskId, mode }: AttemptIn<"attesting">, ports: AttestedBashPorts): string | null {
  const root = ports.attemptRoot(mode.taskGraphPath, taskId);
  if (!root.ok) return unobservableWriteModeRefusal(taskId, `the project root of ${mode.taskGraphPath} cannot be resolved: ${root.reason}`, "the command");
  const scope = placeAttestedScope(mode.scope, root.root, ports.spellings);
  if (!scope.ok) return unobservableWriteModeRefusal(taskId, `the scope cannot be placed: ${scope.error}`, "the command");
  const callCwd = typeof cwd === "string" ? cwd : root.root;
  const isEngineCli = (word: string): boolean => ports.isEngineCli(callCwd, word);
  const parsed: AttestedBashCommand = isEngineTestRunCommand(command, isEngineCli) || isProblemReportCommand(command, isEngineCli)
    ? { kind: "engine-helper" }
    : { kind: "shell", text: command };
  return attestedBashRefusal(taskId, parsed, ports.authorityContext(cwd), scope.value);
}

function implementingBashBlock(command: string, cwd: unknown, { taskId, mode }: AttemptIn<"implementing">, ports: AttestedBashPorts): string | null {
  const context = ports.authorityContext(cwd);
  const { canonicalize } = context.filesystem;
  const root = (): AttemptRootObservation => ports.attemptRoot(mode.taskGraphPath, taskId);

  const restoreRoot = issuedRestoreRoot(command, mode.restorable);
  if (restoreRoot !== null) {
    const attemptRoot = root();
    // The call's paths are the attempt's own only when it runs from the attempt's own root.
    if (attemptRoot.ok && canonicalize(resolve(context.cwd ?? "/", restoreRoot)) === canonicalize(attemptRoot.root)) return null;
  }

  // A repository that cannot be observed may be the project's: the refusal says why it was not.
  const unobserved: string[] = [];
  const repositoryAt = (directory: string): Repository => {
    const attemptRoot = root();
    if (!attemptRoot.ok) {
      unobserved.push(`the project root of ${mode.taskGraphPath} cannot be resolved: ${attemptRoot.reason}`);
      return "unknown";
    }
    try {
      return ports.isInRepositoryOf(canonicalize(attemptRoot.root), canonicalize(directory)) ? "project" : "elsewhere";
    } catch (error) {
      unobserved.push(`the repository of ${directory} cannot be read: ${describeCause(error)}`);
      return "unknown";
    }
  };
  const write = decideSharedTreeGit(command, context, repositoryAt);
  if (write === null) return null;
  return [sharedTreeGitRefusal(taskId, write), ...new Set(unobserved.map((reason) => `(${reason}.)`))].join("\n");
}
