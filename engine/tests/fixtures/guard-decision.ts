/**
 * The state-file guard as the vocabulary and coverage suites read it: one
 * verdict per command under a default install's guarded locations, and the path
 * those suites aim at. One definition, so a change to the guard's signature
 * lands here once rather than in every suite that asks the same question.
 * Also the known heredoc word both Bash guards' suites spell commands with.
 */
import { DEFAULT_SUBAGENT_DIR, guardedLocations } from "../../src/config";
import type { GuardedLocations } from "../../src/core/guarded-locations";
import { guardStateFileDecision } from "../../src/core/guard-state-file";

/** The protected task-graph state file, repository-relative. */
export const GUARDED = ".claude/state/active_task_graph.json";

/**
 * The guarded locations of a default install. The suite runs with
 * LOOM_SUBAGENT_DIR pointed at its own directory (`tests/setup/isolated-home.ts`),
 * so the subagent directory is pinned back to the default these suites spell
 * commands with.
 */
export const defaultGuardedLocations = (): GuardedLocations =>
  Object.freeze({ ...guardedLocations(), subagentDir: DEFAULT_SUBAGENT_DIR });

/** Does the guard block `command` under a default install's guarded locations? */
export const guardDecision = (command: string): "allow" | "block" =>
  guardStateFileDecision(command, defaultGuardedLocations()).kind === "block" ? "block" : "allow";

/** The text the guard blocks `command` with; empty when it allows it. */
export const guardMessage = (command: string): string => {
  const decision = guardStateFileDecision(command, defaultGuardedLocations());
  return decision.kind === "block" ? decision.message : "";
};

/** `text` as a known heredoc word: a quoted `cat` heredoc standing as a whole
 *  double-quoted word, the one substitution whose output the guards know. */
export const heredocWord = (text: string): string => `"$(cat <<'EOF'\n${text}\nEOF\n)"`;
