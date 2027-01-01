import type { CallHookCommand, EndHookCommand } from "../../pi/cli-child-bridge";

/**
 * A probe stands in for the child bridge: its judged agent has no socket to
 * ask, so every call is allowed and its end lets go. These are the probes' one
 * construction of the bridge commands; production code goes through
 * `childHookCommand` and `childEndCommand`.
 */
export const ALLOWING_HOOK_COMMAND = "true" as CallHookCommand;
export const ALLOWING_END_COMMAND = "true" as EndHookCommand;
