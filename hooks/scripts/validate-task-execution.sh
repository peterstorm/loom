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
. "${BASH_SOURCE[0]%/*}/session-graph.sh"
if no_session_graph; then
  input=$(cat)
  case "$input" in
    *LOOM_IMPLEMENTATION_BRIEF*|*LOOM_REVIEW_REQUEST*)
      exec bun ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts pre-tool-use validate-task-execution <<<"$input"
      ;;
    *arch-interviewer-agent*|*decompose-agent*|*security-hunter-agent*|*security-critic-agent*)
      exec bun ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts pre-tool-use state-answer-format <<<"$input"
      ;;
  esac
  exit 0
fi

exec bun ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts pre-tool-use validate-task-execution
