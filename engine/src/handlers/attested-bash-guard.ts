/**
 * The attesting Bash guard's shell (ADR-0127, loom#323), shared by both
 * harnesses: an attesting attempt's Bash command may not write, move, delete
 * or restore a file of its scope, as its Edit and Write may not (ADR-0085).
 *
 * Each harness hands over what its edit guard already reads: the calling
 * attempt's write mode (`CallerWriteMode`; Claude Code from the caller's
 * bound attempt, Pi from the child's write grant). This shell observes the
 * rest: the project root of the TaskGraph the mode was read from, which
 * places the scope, the authority context the subagent authority guard
 * judges every command in, and whether the command is the bare engine test
 * run. The decision is the pure `attestedBashRefusal`.
 *
 * Fail closed, as the edit guard does: an attempt whose Task cannot be
 * observed, or whose project root cannot be resolved, runs no command.
 */

import { join } from "node:path";
import { observeResolvedTaskGraphProjectBoundary } from "../config";
import { attestedBashRefusal, unobservableWriteModeRefusal } from "../core/attestation-writes";
import type { CallerWriteMode } from "../core/block-direct-edits";
import type { SubagentAuthorityContext } from "../core/subagent-authority";
import { isEngineTestRunCommand } from "../machine/extract-evidence";

/**
 * What the shell observes, as ports a test replaces. The authority context
 * and the path spellings are the subagent authority hook's own
 * (`guard-subagent-authority.ts` builds the production ports), so both
 * passes judge a command in one observed world.
 */
export type AttestedBashPorts = Readonly<{
  /** The project root of the TaskGraph at `statePath`, or why it cannot be resolved. */
  projectRoot: (statePath: string) => Readonly<{ ok: true; root: string }> | Readonly<{ ok: false; reason: string }>;
  /** The authority context the subagent authority guard judges a command in, at `cwd`. */
  authorityContext: (cwd: unknown) => SubagentAuthorityContext;
  /** Every spelling of an absolute path the shell might use. */
  spellings: (path: string) => readonly string[];
  /** Whether `scriptWord`, resolved against `cwd`, is this package's own CLI. */
  isEngineCli: (cwd: string, scriptWord: string) => boolean;
}>;

/** The project root of the TaskGraph at `statePath`, resolved once (ADR-0116), or why not. */
export const taskGraphProjectRoot: AttestedBashPorts["projectRoot"] = (statePath) => {
  const boundary = observeResolvedTaskGraphProjectBoundary(statePath);
  return boundary.ok ? { ok: true, root: boundary.value.root } : { ok: false, reason: boundary.error };
};

/** The block for one Bash command of the calling attempt, or null when it may run. */
export function attestedBashBlock(
  command: string,
  cwd: unknown,
  caller: CallerWriteMode | undefined,
  ports: AttestedBashPorts,
): string | null {
  if (caller === undefined) return null;
  const { taskId, mode } = caller;
  if (mode.kind === "implementing") return null;
  if (mode.kind === "unobservable") return unobservableWriteModeRefusal(taskId, mode.reason, "the command");
  const root = ports.projectRoot(mode.taskGraphPath);
  if (!root.ok) return unobservableWriteModeRefusal(taskId, `the project root of ${mode.taskGraphPath} cannot be resolved: ${root.reason}`, "the command");
  const scope = [...new Set(mode.scope.flatMap((path) => ports.spellings(join(root.root, path))))];
  const callCwd = typeof cwd === "string" ? cwd : root.root;
  const isEngineTestRun = isEngineTestRunCommand(command, (word) => ports.isEngineCli(callCwd, word));
  return attestedBashRefusal(taskId, command, ports.authorityContext(cwd), scope, isEngineTestRun);
}
