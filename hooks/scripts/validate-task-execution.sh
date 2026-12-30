#!/bin/bash
# Skip if no TaskGraph can govern the session (session-graph.sh) — drain stdin to
# avoid pipe hang.
# There are two exceptions: a spawn marker, and a role whose answer format the
# spawn states (the second paragraph). An implementation brief marker cannot
# expand without a TaskGraph; a review request marker (loom#258) expands from
# its run, and a standalone review spawns it with no TaskGraph at all. Either
# way a spawn that went ahead unexpanded would hand the child the bare one-line
# marker instead of its text. This shim does not judge a marker: any payload
# that mentions one goes to the engine, whose marker parsers decide, expands
# it (rewriting the call) or blocks.
#
# A role whose prompt the parent writes, and whose answer the engine parses, is
# told its answer format there too (ADR-0214): a security audit spawns its
# hunters and critic with no TaskGraph. Such a payload goes to another route,
# which only adds text: no gate judges a spawn without a TaskGraph. The roles
# are the `spawned` ones of engine/src/core/answer-formats.ts; a test holds this
# list to them. The match only saves a process: the route reads the spawned
# agent itself, and leaves a call that merely mentions a role as it was.
#
# Where a graph may govern, the engine's route checks whether one does. When none
# does, it runs the gate only for a payload that mentions a marker, and otherwise
# `state-answer-format` (ADR-0220).
#
# Failure policy: the gate fails CLOSED (guard-verdict.sh). `state-answer-format`
# fails OPEN, since it refuses nothing: the spawn goes ahead, and a systemMessage
# says what it lacks. It ends with status 0 even then, because hooks.json has
# Claude Code refuse the call when this script fails.
. "${BASH_SOURCE[0]%/*}/guard-verdict.sh"
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
if no_session_graph; then
  input="$(cat)" || { echo "[loom] validate-task-execution could not read the call — blocking it" >&2; exit 2; }
  case "$input" in
    *LOOM_IMPLEMENTATION_BRIEF*|*LOOM_REVIEW_REQUEST*)
      guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use validate-task-execution < <(printf '%s' "$input")
      exit 2
      ;;
    *arch-interviewer-agent*|*decompose-agent*|*security-hunter-agent*|*security-critic-agent*)
      if answer="$(loom_run_within_limit bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use state-answer-format < <(printf '%s' "$input"))"; then
        [ -z "$answer" ] || printf '%s\n' "$answer"
      else
        echo '{"systemMessage":"Loom: state-answer-format failed, so this spawn goes ahead without the format of the answer Loom expects."}'
      fi
      ;;
  esac
  exit 0
fi

guard_verdict bun "${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts" pre-tool-use validate-task-execution
exit 2
