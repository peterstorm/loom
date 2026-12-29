/**
 * The Bash guard of an implementation attempt, shared by both harnesses.
 *
 * - An attesting attempt may not write, move, delete or restore a file of its
 *   scope, as its Edit and Write may not (ADR-0127, loom#323, ADR-0085).
 * - No attempt, attesting or implementing, may change its project's index,
 *   HEAD, branches, stash or files with Git (ADR-0221, loom#590). An
 *   implementing one may run the restore call its brief prints.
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
import { match, P } from "ts-pattern";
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
import type { RepositoryQuestion } from "../orchestration/attempt-code-root";
import { describeCause } from "../utils/describe-cause";

/**
 * What the shell observes, as ports a test replaces. The authority context
 * and the path spellings are the subagent authority hook's own
 * (`guard-subagent-authority.ts` builds the production ports), so both
 * passes judge a command in one observed world.
 */
export type AttemptBashPorts = Readonly<{
  /** The code root of the calling Task's attempt (ADR-0167), or why it cannot be resolved. */
  attemptRoot: (statePath: string, taskId: string) => AttemptRootObservation;
  /** The authority context the subagent authority guard judges a command in, at `cwd`. */
  authorityContext: (cwd: unknown) => SubagentAuthorityContext;
  /** Every spelling of an absolute path the shell might use. */
  spellings: (path: string) => readonly string[];
  /** Whether `scriptWord`, resolved against `cwd`, is this package's own CLI. */
  isEngineCli: (cwd: string, scriptWord: string) => boolean;
  /** Whether the directory is in the repository of the project's tree. Throws when it cannot be read. */
  isInRepositoryOf: (question: RepositoryQuestion) => boolean;
}>;

/** An attempt whose write mode is `Kind`, by its Task. */
type AttemptIn<Kind extends TaskWriteMode["kind"]> = Readonly<{ taskId: string; mode: Extract<TaskWriteMode, { kind: Kind }> }>;

/**
 * The block for one Bash command of the calling implementation Agent, or
 * null when it may run. `undefined` is a caller that is no rostered
 * implementation Agent: this guard has no say over it.
 */
export function attemptBashBlock(
  command: string,
  cwd: unknown,
  attempt: CallerAttempt | undefined,
  ports: AttemptBashPorts,
): string | null {
  if (attempt === undefined) return null;
  if (attempt.kind === "unbound") return unboundBindingRefusal(attempt.binding, "Commands");
  const { taskId, mode } = attempt.caller;
  switch (mode.kind) {
    case "implementing":
      return sharedTreeGitBlock(command, cwd, { taskId, mode }, ports);
    case "attesting":
      return attestedScopeBlock(command, cwd, { taskId, mode }, ports) ?? sharedTreeGitBlock(command, cwd, { taskId, mode }, ports);
    case "unobservable":
      return unobservableWriteModeRefusal(taskId, mode.reason, "the command");
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

/** The attesting attempt's own rule: its scope stays as it is. */
function attestedScopeBlock(command: string, cwd: unknown, { taskId, mode }: AttemptIn<"attesting">, ports: AttemptBashPorts): string | null {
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

/** The rule of every attempt: no Git write in its project, but for the restore call an implementing one's brief prints. */
function sharedTreeGitBlock(
  command: string,
  cwd: unknown,
  { taskId, mode }: AttemptIn<"implementing" | "attesting">,
  ports: AttemptBashPorts,
): string | null {
  const context = ports.authorityContext(cwd);
  const { canonicalize } = context.filesystem;
  const root = (): AttemptRootObservation => ports.attemptRoot(mode.taskGraphPath, taskId);

  const restore: RestoreCall = mode.kind === "implementing" ? restoreCall(command, mode.restorable, context, root) : { kind: "not-a-restore" };
  if (restore.kind === "issued") return null;

  const repositoryAt = (directory: string): Repository => {
    const attemptRoot = root();
    if (!attemptRoot.ok) return { kind: "unobserved", reason: `the project root of ${mode.taskGraphPath} cannot be resolved: ${attemptRoot.reason}` };
    try {
      return { kind: ports.isInRepositoryOf({ projectTree: canonicalize(attemptRoot.root), directory: canonicalize(directory) }) ? "project" : "elsewhere" };
    } catch (error) {
      return { kind: "unobserved", reason: `the repository of ${directory} cannot be read: ${describeCause(error)}` };
    }
  };
  const write = decideSharedTreeGit(command, context, repositoryAt);
  if (write === null) return null;
  const refusal = sharedTreeGitRefusal(taskId, write);
  return match(restore)
    // Where the attempt's root is not known, the Git rule's own refusal says why.
    .with({ kind: P.union("not-a-restore", "root-unresolved") }, () => refusal)
    .with({ kind: "misplaced" }, (misplaced) => `${refusal}\n${misplacedRestoreText(misplaced)}`)
    .exhaustive();
}

/** What a command is to the restore call the attempt's brief prints. */
type RestoreCall =
  /** That call, run from the attempt's own root. */
  | Readonly<{ kind: "issued" }>
  | Readonly<{ kind: "not-a-restore" }>
  /** A call of its shape, where the attempt's root cannot be resolved. */
  | Readonly<{ kind: "root-unresolved" }>
  /** A call of its shape that would not run from the attempt's own root. */
  | Readonly<{ kind: "misplaced"; runsFrom: string; attemptRoot: string }>;

/**
 * Whether `command` is the restore call a brief of this attempt prints, run
 * from the attempt's own root: only there are the paths it names the
 * attempt's own.
 */
function restoreCall(
  command: string,
  restorable: AttemptIn<"implementing">["mode"]["restorable"],
  { cwd, filesystem: { canonicalize } }: SubagentAuthorityContext,
  root: () => AttemptRootObservation,
): RestoreCall {
  const restoreRoot = issuedRestoreRoot(command, restorable);
  if (restoreRoot === null) return { kind: "not-a-restore" };
  const attemptRoot = root();
  if (!attemptRoot.ok) return { kind: "root-unresolved" };
  const runsFrom = resolve(cwd ?? "/", restoreRoot);
  return canonicalize(runsFrom) === canonicalize(attemptRoot.root) ? { kind: "issued" } : { kind: "misplaced", runsFrom, attemptRoot: attemptRoot.root };
}

const misplacedRestoreText = ({ runsFrom, attemptRoot }: Extract<RestoreCall, { kind: "misplaced" }>): string =>
  `This has the form of the restore call your brief prints, which you may run, but here it would restore in ${runsFrom}. ` +
  `Your attempt's root is ${attemptRoot}: run the call as printed, from there.`;
