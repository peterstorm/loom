#!/bin/bash
# SessionStart: have every Bash command of the session source confine-bash.sh
# (ADR-0167, "Containment"). Claude Code sources the file CLAUDE_ENV_FILE names
# before each command, a subagent's included.
#
# Failure policy: fail OPEN loudly — SessionStart must never block a session,
# but an agent's Bash would then reach the main checkout. A successful hook's
# stderr reaches nobody, so the operator is told on stdout.
if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ] || ! command -v bun &>/dev/null; then
  cat > /dev/null 2>/dev/null || true
  echo '{"systemMessage":"loom: Bash commands of implementation agents are not confined: runtime unavailable (CLAUDE_PLUGIN_ROOT unset or bun not on PATH)"}'
  exit 0
fi

LOOM_SESSION_DIRECTORY="$(pwd -P)" exec bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" session-start confine-bash
