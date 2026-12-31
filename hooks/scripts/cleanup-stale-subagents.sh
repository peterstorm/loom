#!/bin/bash
# Run the SessionStart stale-sweep when a TaskGraph may govern the session
# (session-graph.sh) OR the subagent tracking dir has any entries — stale
# bindings/ledgers from a session whose task graph was removed must still be swept, or they linger
# until the next graph-active session. Otherwise drain stdin and skip.
# Keep SUBAGENT_DIR default in sync with config.ts.
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
SUBAGENT_DIR="${LOOM_SUBAGENT_DIR:-/tmp/claude-subagents}"
if no_session_graph && [ -z "$(ls -A "${SUBAGENT_DIR}" 2>/dev/null)" ]; then
  cat > /dev/null
  exit 0
fi

# Failure policy: fail OPEN loudly (SessionStart must never block a session)
# — but a silent skip leaves stale bindings/ledgers unswept, so say so.
if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ] || ! command -v bun &>/dev/null; then
  cat > /dev/null 2>/dev/null || true
  echo "cleanup-stale-subagents: runtime unavailable — stale sweep skipped" >&2
  exit 0
fi

LOOM_SESSION_DIRECTORY="$(pwd -P)" exec bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" session-start cleanup-stale-subagents
