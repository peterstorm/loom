#!/bin/bash
# SessionStart: have every Bash command of the session source confine-bash.sh
# (ADR-0167, "Containment"). Claude Code sources the file CLAUDE_ENV_FILE names
# before each command, a subagent's included.
#
# Failure policy: fail OPEN loudly — SessionStart must never block a session,
# but an agent's Bash would then reach the main checkout, so say so.
cat > /dev/null 2>/dev/null || true
SCRIPT="${CLAUDE_PLUGIN_ROOT:-}/hooks/scripts/confine-bash.sh"
if [ -z "${CLAUDE_ENV_FILE:-}" ] || [ ! -r "$SCRIPT" ]; then
  echo "confine-bash-session: no session environment file or no $SCRIPT — Bash commands of implementation agents are not confined" >&2
  exit 0
fi
LINE=". '${SCRIPT//\'/\'\\\'\'}'"
grep -qxF -- "$LINE" "$CLAUDE_ENV_FILE" 2>/dev/null && exit 0
printf '%s\n' "$LINE" >> "$CLAUDE_ENV_FILE" ||
  echo "confine-bash-session: cannot write $CLAUDE_ENV_FILE — Bash commands of implementation agents are not confined" >&2
exit 0
