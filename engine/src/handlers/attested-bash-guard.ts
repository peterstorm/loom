/**
 * The attesting Bash guard's shell (ADR-0127, loom#323), shared by both
 * harnesses: an attesting attempt's Bash command may not write, move, delete
 * or restore a file of its scope, as its Edit and Write may not (ADR-0085).
 *
 * Each harness hands over what its edit guard already reads: the calling
 * implementation Agent's attempt (`CallerAttempt`; Claude Code from the
 * caller's attempt binding, Pi from the child's write grant). This shell
 * observes the rest: the project root of the TaskGraph the mode was read
 * from, which places the scope (`placeAttestedScope`), the authority context
 * the subagent authority guard judges every command in, and whether the
 * command is the bare engine test run. The decision is the pure
 * `attestedBashRefusal`.
 *
 * Fail closed, as the edit guard does: a caller whose binding is pending or
 * refused, an attempt whose Task cannot be observed, and one whose project
 * root cannot be resolved run no command.
 */

import { observeResolvedTaskGraphProjectBoundary } from "../config";
import {
  attestedBashRefusal,
  placeAttestedScope,
  unobservableWriteModeRefusal,
  type AttestedBashCommand,
} from "../core/attestation-writes";
import { unboundBindingRefusal, type CallerAttempt } from "../core/block-direct-edits";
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
  if (mode.kind === "implementing") return null;
  if (mode.kind === "unobservable") return unobservableWriteModeRefusal(taskId, mode.reason, "the command");
  const root = ports.projectRoot(mode.taskGraphPath);
  if (!root.ok) return unobservableWriteModeRefusal(taskId, `the project root of ${mode.taskGraphPath} cannot be resolved: ${root.reason}`, "the command");
  const scope = placeAttestedScope(mode.scope, root.root, ports.spellings);
  if (!scope.ok) return unobservableWriteModeRefusal(taskId, `the scope cannot be placed: ${scope.error}`, "the command");
  const callCwd = typeof cwd === "string" ? cwd : root.root;
  const parsed: AttestedBashCommand = isEngineTestRunCommand(command, (word) => ports.isEngineCli(callCwd, word))
    ? { kind: "engine-test-run" }
    : { kind: "shell", text: command };
  return attestedBashRefusal(taskId, parsed, ports.authorityContext(cwd), scope.value);
}
