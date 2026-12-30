#!/bin/bash
# PreToolUse Bash guard (ADR-0067 D6): a SUBAGENT may not change audit or
# orchestration authority — no `helper security-audit|orchestration` write
# operations, no writes onto a registered audit run's authority files.
#
# Claude Code sets `agent_id` on PreToolUse only for calls that originate in a
# subagent. A payload that cannot carry it is the parent's: skip the bun spawn.
# The engine re-parses the JSON properly; this is only a fast path, and any
# payload that merely MENTIONS "agent_id" (e.g. in the command text) still goes
# to the engine, which decides on the parsed field.
#
# Failure policy: when the payload may be a subagent's, fail CLOSED
# (guard-verdict.sh).
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
INPUT="$(cat)" || { echo "[loom] guard-subagent-authority could not read the call — blocking it" >&2; exit 2; }
case "$INPUT" in
  *'"agent_id"'*) ;;
  *) exit 0 ;;
esac

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use guard-subagent-authority < <(printf '%s' "$INPUT")
exit 2
