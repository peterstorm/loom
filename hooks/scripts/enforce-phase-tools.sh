#!/bin/bash
# PreToolUse guarded-skill-machine gate — deny-by-default tool gating for
# machine-bound subagent runs. Cheap no-op when no binding file exists.
#
# Failure policy: when a binding EXISTS the gate fails CLOSED (guard-verdict.sh).
# Keep in sync with config.ts SUBAGENT_DIR default.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"

SUBAGENT_DIR="${LOOM_SUBAGENT_DIR:-/tmp/claude-subagents}"

# An unreadable SUBAGENT_DIR is NOT "no bindings" — bindings may exist that
# we cannot see, so fail closed instead of silently degating every session.
if [[ -e "${SUBAGENT_DIR}" && ( ! -d "${SUBAGENT_DIR}" || ! -r "${SUBAGENT_DIR}" || ! -x "${SUBAGENT_DIR}" ) ]]; then
  cat > /dev/null 2>/dev/null || true
  echo "[loom machine] gate cannot read ${SUBAGENT_DIR} — blocking enforced tools" >&2
  exit 2
fi

# Fast path: no machine binding anywhere → allow without spawning bun. Asked of
# the shell: a killed `ls` would read as "no binding".
bindings=("${SUBAGENT_DIR}"/*.machine)
if [[ ! -e "${bindings[0]}" && ! -L "${bindings[0]}" ]]; then
  cat > /dev/null
  exit 0
fi

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use enforce-phase-tools
exit 2
