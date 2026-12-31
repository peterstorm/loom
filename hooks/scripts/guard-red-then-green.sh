#!/bin/bash
# PreToolUse red-then-green guard (ADR-0124): refuses the write that would
# break an implementation attempt's red-then-green order. Keep SUBAGENT_DIR
# default in sync with config.ts.
#
# Failure policy: fail OPEN. Stop is the authority for I6; this guard only
# moves its verdict earlier, so a runtime it cannot reach admits the call,
# saying why. It must never deadlock a path stop would accept. So it does not use
# guard-verdict.sh, and hooks.json sets no "onFailure" for it (ADR-0226).

SUBAGENT_DIR="${LOOM_SUBAGENT_DIR:-/tmp/claude-subagents}"

# Fast path: no machine binding anywhere → no attempt epoch to guard.
if ! ls "${SUBAGENT_DIR}"/*.machine &>/dev/null; then
  cat > /dev/null
  exit 0
fi

if [[ -z "${CLAUDE_PLUGIN_ROOT:-}" ]] || ! command -v bun &>/dev/null; then
  cat > /dev/null 2>/dev/null || true
  echo "guard-red-then-green: runtime unavailable — call admitted unjudged" >&2
  exit 0
fi

LOOM_SESSION_DIRECTORY="$(pwd -P)" exec bun --cwd=/ "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use guard-red-then-green
