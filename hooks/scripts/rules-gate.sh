#!/bin/bash
# PreToolUse rules gate — Edit/Write/MultiEdit/Bash. Blocks code mutation until
# the Loom rules/skills are in context and adherence is stated (twin of the Pi
# loom-rules-gate extension). LOOM_GATE=off disables it.
#
# Failure policy: fail CLOSED (guard-verdict.sh).
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
if [ "${LOOM_GATE:-}" = "off" ] || [ "${LOOM_GATE:-}" = "0" ]; then
  cat > /dev/null
  exit 0
fi

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use rules-gate
exit 2
