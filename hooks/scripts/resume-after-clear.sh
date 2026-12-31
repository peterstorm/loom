#!/bin/bash
# Stdout from this hook injects context into the conversation post-/clear.
# Sourced before `set -e`: a helper that does not load must not end the script, the engine runs then.
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
set -euo pipefail
if no_session_graph; then
  cat > /dev/null
  exit 0
fi

if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  echo "[loom] resume-after-clear: CLAUDE_PLUGIN_ROOT not set" >&2
  exit 1
fi

if ! command -v bun > /dev/null 2>&1; then
  echo "[loom] resume-after-clear: bun not found on PATH" >&2
  exit 1
fi

LOOM_SESSION_DIRECTORY="$(pwd -P)" exec bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" session-start resume-after-clear
