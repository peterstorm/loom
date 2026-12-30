#!/bin/bash
# PreToolUse: Read, Grep, Glob, LSP (ADR-0167). An implementation agent with a
# worktree of its own reads it only once Loom has brought it to what the main
# tree holds: before that it is the last commit, without the uncommitted work.
#
# Every read in every session comes through here, so one that is no subagent's
# in a worktree Claude Code made (`.claude/worktrees/agent-*`) starts no
# process. The engine parses the payload properly; this only rules calls out.
#
# Failure policy: fail CLOSED (guard-verdict.sh), as the guards of the agent's
# writes do.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
INPUT="$(cat)" || { echo "[loom] ready-attempt-worktree could not read the call — blocking it" >&2; exit 2; }
case "$INPUT" in
  *'"agent_id"'*) ;;
  *) exit 0 ;;
esac
case "$INPUT" in
  *.claude*worktrees*agent-*) ;;
  *) exit 0 ;;
esac

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use ready-attempt-worktree < <(printf '%s' "$INPUT")
exit 2
