#!/bin/bash
# PreToolUse: Read, Grep, Glob, LSP (ADR-0167). An implementation agent with a
# worktree of its own reads it only once Loom has brought it to what the main
# tree holds: before that it is the last commit, without the uncommitted work.
#
# Every read in every session comes through here, so one that is no subagent's
# in a worktree Claude Code made (`.claude/worktrees/agent-*`) starts no
# process. The engine parses the payload properly; this only rules calls out.
#
# Failure policy: fail CLOSED when the runtime is unavailable, as the guards of
# the agent's writes do.
INPUT="$(cat)"
case "$INPUT" in
  *'"agent_id"'*) ;;
  *) exit 0 ;;
esac
case "$INPUT" in
  *.claude*worktrees*agent-*) ;;
  *) exit 0 ;;
esac

if [ -z "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  echo "[loom] ready-attempt-worktree cannot run (CLAUDE_PLUGIN_ROOT unset) — blocking the agent's read" >&2
  exit 2
fi
if ! command -v bun &>/dev/null; then
  echo "[loom] ready-attempt-worktree cannot run (bun not found) — blocking the agent's read" >&2
  exit 2
fi

printf '%s' "$INPUT" | exec bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use ready-attempt-worktree
