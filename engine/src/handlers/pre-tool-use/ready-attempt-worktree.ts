/**
 * PreToolUse handler: ready-attempt-worktree (ADR-0167), on the tools that
 * read files.
 *
 * The harness makes an attempt's worktree from a commit, and Loom then copies
 * the main tree's uncommitted work into it. An agent that read before that
 * would plan its change on old code, so its read waits for the same readiness
 * its writes and commands wait for (`claudeHookCallerAttempt`), and starts the
 * preparation when no other hook has. Fails closed, as those do: the refusal
 * says why, and one that can be retried says so. Every other caller passes.
 */
import { unboundBindingRefusal } from "../../core/block-direct-edits";
import { blockResult, type HookHandler } from "../../types";
import { claudeHookCallerAttempt } from "./block-direct-edits";
import { failClosedGuard } from "./pre-tool-use-input";

const handler: HookHandler = failClosedGuard("ready-attempt-worktree", (input) => {
  const attempt = claudeHookCallerAttempt(input);
  return attempt?.kind === "unbound" ? blockResult(unboundBindingRefusal(attempt.binding, "Reads")) : { kind: "allow" };
});

export default handler;
