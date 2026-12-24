/**
 * SessionStart: have every Bash command of the session read
 * `hooks/scripts/confine-bash.sh` first (`orchestration/session-bash-environment.ts`).
 * It never blocks a session: what failed becomes an operator line.
 */
import { match } from "ts-pattern";
import { unconfinedNotice } from "../../orchestration/bash-confinement";
import { confineSessionShells } from "../../orchestration/session-bash-environment";
import { passthroughResult, type HookHandler } from "../../types";
import { startingSessionOf, type StartingSession } from "./cleanup-stale-subagents";

const faultOf = (session: StartingSession): string | null =>
  match(session)
    .with({ kind: "named" }, ({ sessionId }) => confineSessionShells({ sessionId, pluginRoot: process.env.CLAUDE_PLUGIN_ROOT }, process.env.CLAUDE_ENV_FILE))
    .with({ kind: "unusable" }, ({ cause }) => `Claude Code named no session: ${cause}`)
    .with({ kind: "absent" }, () => "Claude Code named no session: its input is empty")
    .exhaustive();

const handler: HookHandler = async (stdin) => {
  const fault = faultOf(startingSessionOf(stdin));
  return passthroughResult(fault === null ? undefined : unconfinedNotice(fault));
};

export default handler;
