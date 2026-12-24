/**
 * Confines the Bash commands of a Pi subagent that works in its own worktree
 * (ADR-0167, "Containment"): bash reads the file BASH_ENV names before each
 * command, and that one starts the shell again inside the worktree's sandbox.
 */
import { join } from "node:path";
import { projectOfAgentWorktree } from "../engine/src/core/engine-owned-paths";

/** Set `env` up for a Pi process that runs in `directory`; every other process keeps the one it has. */
export function confinePiBash(env: NodeJS.ProcessEnv, packageRoot: string, directory: string): void {
  if (projectOfAgentWorktree(directory) === null) return;
  const script = join(packageRoot, "hooks", "scripts", "confine-bash.sh");
  if (env.BASH_ENV === script) return;
  if (env.BASH_ENV !== undefined) env.LOOM_OUTER_BASH_ENV = env.BASH_ENV;
  env.BASH_ENV = script;
}
