/**
 * SessionStart: have every Bash command of the session read
 * `hooks/scripts/confine-bash.sh` first (`orchestration/session-bash-environment.ts`).
 * It never blocks a session: what failed becomes an operator line.
 */
import { isRecord } from "../../core/plain-record";
import { unconfinedNotice } from "../../orchestration/bash-confinement";
import { confineSessionShells } from "../../orchestration/session-bash-environment";
import { passthroughResult, type HookHandler } from "../../types";

/** The session's id, or "", which names no session. */
function sessionIdOf(stdin: string): string {
  try {
    const raw: unknown = JSON.parse(stdin);
    return isRecord(raw) && typeof raw.session_id === "string" ? raw.session_id : "";
  } catch {
    return "";
  }
}

const handler: HookHandler = async (stdin) => {
  const fault = confineSessionShells({ sessionId: sessionIdOf(stdin), pluginRoot: process.env.CLAUDE_PLUGIN_ROOT }, process.env.CLAUDE_ENV_FILE);
  return passthroughResult(fault === null ? undefined : unconfinedNotice(fault));
};

export default handler;
